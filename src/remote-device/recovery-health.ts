import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../utils/atomic-write.js';
import { getDeviceInstanceLockPath } from './device-instance.js';

export const HEALTH_INTERVAL = 10_000;
const maxAge = HEALTH_INTERVAL * 4;
const now = () => new Date().getTime(); // Never apply remote clock skew to local file ages.
export type HealthSample = {
    joined: boolean; executor: boolean; session: boolean; ready: boolean;
    active: number; oldestActiveMs: number; dispatched: number; confirmed: number;
    pendingResults: number; inFlight: number; exhausted: number; journalError: boolean;
    lastScanAt: number; pendingAtLastScan: number; scanTimeouts: number;
};

export function describeHealth(sample: HealthSample, age: number, time = now()) {
    if (age < -5000 || age > maxAge) return 'stale';
    if (!sample.session) return 'signed-out';
    if (!sample.executor) return 'executor-down';
    if (!sample.joined || !sample.ready) return 'disconnected';
    if (sample.journalError) return 'journal-unavailable';
    if (time - sample.lastScanAt > 60000) return 'scan-stalled';
    if (sample.oldestActiveMs > 120000) return 'long-running';
    if (sample.pendingResults) return 'retrying';
    return 'ready';
}

const fileFor = (config: string) => path.join(path.dirname(config), 'recovery-health.json');

/** One small, atomic, local snapshot. No call IDs, paths, command arguments, output or account information. */
export function startHealth(config: string, snapshot: () => HealthSample, owns: () => Promise<boolean>) {
    let writing = false;
    let stopped = false;
    let warned = false;
    const publish = async () => {
        if (stopped || writing) return;
        writing = true;
        try {
            const data = { version: 1, pid: process.pid, at: now(), uptime: Math.floor(process.uptime()), ...snapshot() };
            await writeFileAtomic(fileFor(config), JSON.stringify(data), {
                mode: 0o600,
                beforeCommit: async () => {
                    if (stopped || !(await owns())) throw new Error('No active lease');
                },
            });
            warned = false;
        } catch {
            if (!warned && !stopped) console.warn('[Remote] Health snapshot unavailable');
            warned = true;
        } finally { writing = false; }
    };
    void publish();
    const timer = setInterval(publish, HEALTH_INTERVAL);
    timer.unref();
    return () => { stopped = true; clearInterval(timer); };
}

export async function readHealth(config: string) {
    try {
        const owner = JSON.parse(await fs.readFile(path.join(getDeviceInstanceLockPath(config), 'owner.json'), 'utf8'));
        const data = JSON.parse(await fs.readFile(fileFor(config), 'utf8'));
        if (data.version !== 1 || !Number.isSafeInteger(data.pid) || data.pid <= 1 || data.pid !== owner.pid
            || !Number.isFinite(data.at) || data.at < owner.startedAt) return { state: 'stale' };
        process.kill(data.pid, 0);
        const ageMs = now() - data.at;
        // Allowlist numeric data. Never print an arbitrary local file as diagnostics.
        const stats: Record<string, number> = {};
        for (const key of ['pid', 'uptime', 'active', 'oldestActiveMs', 'dispatched', 'confirmed', 'pendingResults',
            'inFlight', 'exhausted', 'lastScanAt', 'pendingAtLastScan', 'scanTimeouts']) {
            if (!Number.isFinite(data[key]) || data[key] < 0) return { state: 'invalid' };
            stats[key] = data[key];
        }
        for (const key of ['joined', 'ready', 'executor', 'session', 'journalError']) {
            if (typeof data[key] !== 'boolean') return { state: 'invalid' };
        }
        return { state: describeHealth(data, ageMs), ageMs, ...stats };
    } catch { return { state: 'unavailable' }; }
}
