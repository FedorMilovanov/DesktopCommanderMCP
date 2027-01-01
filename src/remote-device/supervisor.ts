import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

// This mode is explicit and foreground only. The child still owns the profile,
// the session and all tool execution. IPC carries only a startup acknowledgement.
export const PROFILE_LOST_EXIT = 75;
const RESTART_DELAYS = [2_000, 8_000, 30_000];
const STABLE_MS = 10 * 60_000;

export function nextRestart(startedMs: number | undefined, previous: number,
    code: number | null, signal: NodeJS.Signals | null): { delay: number; attempt: number } | undefined {
    if (startedMs === undefined || code === 0 || code === PROFILE_LOST_EXIT
        || signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP') return;
    const index = startedMs >= STABLE_MS ? 0 : previous;
    if (index >= RESTART_DELAYS.length) return;
    return { delay: RESTART_DELAYS[index], attempt: index + 1 };
}

/** A child that did not finish startup must never trigger a sign-in or lock contention loop. */
export async function superviseRemote(args: string[]): Promise<number> {
    const stop = new AbortController();
    let worker: ChildProcess | undefined;
    let force: NodeJS.Timeout | undefined;
    const shutdown = () => {
        if (stop.signal.aborted) return;
        stop.abort();
        const active = worker;
        if (!active || active.exitCode !== null || active.signalCode !== null) return;
        if (active.connected) active.disconnect();
        // The device normally gets five seconds for its graceful shutdown.
        force = setTimeout(() => active.kill('SIGKILL'), 8_000);
        force.unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGHUP', shutdown);
    let attempts = 0;
    try {
        while (!stop.signal.aborted) {
            let started: number | undefined;
            worker = fork(fileURLToPath(new URL('../index.js', import.meta.url)),
                ['remote', '--supervised-worker', ...args], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
            worker.on('message', message => {
                if (message !== 'remote-started' || started !== undefined) return;
                started = performance.now();
                console.log(`[Remote] Supervising connector PID ${worker?.pid}. Press Ctrl+C to stop.`);
            });
            const [code, signal] = await once(worker, 'exit') as [number | null, NodeJS.Signals | null];
            worker = undefined;
            if (stop.signal.aborted) return 0;
            const elapsed = started === undefined ? undefined : performance.now() - started;
            const next = nextRestart(elapsed, attempts, code, signal);
            if (!next) return code === 0 ? 0 : 1;
            attempts = next.attempt;
            console.warn(`[Remote] Connector exited unexpectedly. Restart ${attempts}/${RESTART_DELAYS.length} in ${next.delay / 1000}s. Press Ctrl+C to stop.`);
            await sleep(next.delay, undefined, { signal: stop.signal });
        }
        return 0;
    } catch (error) {
        if (stop.signal.aborted) return 0;
        throw error;
    } finally {
        clearTimeout(force);
        process.off('SIGHUP', shutdown);
        process.off('SIGTERM', shutdown);
        process.off('SIGINT', shutdown);
    }
}

/** A stopped foreground launcher must not leave the remote connector behind. */
export function watchSupervisor(): boolean {
    let stopping = false;
    const markStopping = () => { stopping = true; };
    process.once('SIGINT', markStopping);
    process.once('SIGTERM', markStopping);
    process.once('disconnect', () => {
        if (!stopping) process.emit('SIGTERM');
    });
    return process.connected;
}
