import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { renameWithRetry } from '../utils/rename.js';

const execFileAsync = promisify(execFile);
const LOCK_NAME = 'runtime-instance.lock';
const QUARANTINE_PREFIX = 'runtime-instance.stale-';
const OWNER_FILE = 'owner.json';
const UNPUBLISHED_GRACE_MS = 5_000;
const WATCH_INTERVAL_MS = 30_000;
const QUARANTINE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROCESS_START_TOLERANCE_MS = 3_000;
const PROCESS_START_CHECK_AGE_MS = 60_000;

interface OwnerRecord {
    version: 1;
    token: string;
    pid: number;
    startedAt: number;
    hostname: string;
}

interface OwnerSnapshot {
    kind: 'missing' | 'invalid' | 'valid';
    record?: OwnerRecord;
    ageMs: number;
    key: string;
}

export interface DeviceInstanceLease {
    readonly pid: number;
    /** The token is private to the filesystem protocol; never log it. */
    isOwner(): Promise<boolean>;
    release(): Promise<void>;
}

export type DeviceInstanceAcquisition =
    | { status: 'acquired'; lease: DeviceInstanceLease }
    | { status: 'busy'; ownerPid?: number; reason: 'running' | 'initializing' | 'unknown' };

interface AcquireOptions {
    now?: () => number;
    pidAlive?: (pid: number) => boolean;
    processStartedAt?: (pid: number) => Promise<number | null>;
    watchIntervalMs?: number;
    unpublishedGraceMs?: number;
    onLost?: () => void;
}

/** The profile directory is the scope: device.json is shared by all backends in it. */
export function getDeviceInstanceLockPath(configPath: string): string {
    return path.join(path.dirname(path.resolve(configPath)), LOCK_NAME);
}

function wallNow(): number {
    // remote-channel.ts can correct Date.now() for Supabase clock skew. The
    // filesystem and OS process start times use the local wall clock instead.
    return new Date().getTime();
}

function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: any) {
        if (error?.code === 'ESRCH') return false;
        // EPERM and unexpected errors mean we cannot prove it is dead. Fail closed.
        return true;
    }
}

/** Optional PID-reuse protection. An unavailable OS probe never authorizes takeover. */
async function processStartedAt(pid: number): Promise<number | null> {
    try {
        if (process.platform === 'win32') {
            const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`;
            for (const executable of ['powershell.exe', 'pwsh.exe']) {
                try {
                    const result = await execFileAsync(executable, ['-NoProfile', '-NonInteractive', '-Command', command], {
                        windowsHide: true, timeout: 3_000,
                    });
                    const value = Date.parse(result.stdout.trim());
                    if (Number.isFinite(value)) return value;
                } catch { /* try the other Windows shell */ }
            }
            return null;
        }
        const result = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], {
            timeout: 3_000, env: { ...process.env, LC_ALL: 'C' },
        });
        const value = Date.parse(result.stdout.trim());
        return Number.isFinite(value) ? value : null;
    } catch {
        return null;
    }
}

function isOwnerRecord(value: unknown): value is OwnerRecord {
    if (!value || typeof value !== 'object') return false;
    const record = value as Partial<OwnerRecord>;
    return record.version === 1 && typeof record.token === 'string' && record.token.length >= 16
        && Number.isSafeInteger(record.pid) && record.pid! > 0
        && Number.isFinite(record.startedAt) && typeof record.hostname === 'string';
}

async function readOwner(lockPath: string, now: () => number): Promise<OwnerSnapshot> {
    let directory;
    try {
        directory = await fs.stat(lockPath);
    } catch (error: any) {
        if (error?.code === 'ENOENT') return { kind: 'missing', ageMs: 0, key: '' };
        throw error;
    }
    const ageMs = Math.max(0, now() - directory.mtimeMs);
    const birth = Number.isFinite(directory.birthtimeMs) ? directory.birthtimeMs : directory.mtimeMs;
    const key = `invalid-${directory.ino ?? 0}-${Math.round(birth)}`;
    let raw: string;
    try {
        raw = await fs.readFile(path.join(lockPath, OWNER_FILE), 'utf8');
    } catch (error: any) {
        if (error?.code === 'ENOENT') return { kind: 'missing', ageMs, key };
        throw error;
    }
    try {
        const record = JSON.parse(raw);
        return isOwnerRecord(record) ? { kind: 'valid', record, ageMs, key: record.token } : { kind: 'invalid', ageMs, key };
    } catch {
        return { kind: 'invalid', ageMs, key };
    }
}

async function removeEmptyDirectory(directory: string): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            await fs.rmdir(directory);
            return true;
        } catch (error: any) {
            if (error?.code === 'ENOENT') return true;
            if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') return false;
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 4) throw error;
            await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        }
    }
    return false;
}

async function cleanupQuarantines(parent: string, now: () => number): Promise<void> {
    try {
        const entries = await fs.readdir(parent, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || !entry.name.startsWith(QUARANTINE_PREFIX)) continue;
            const candidate = path.join(parent, entry.name);
            try {
                const stat = await fs.stat(candidate);
                if (now() - stat.mtimeMs > QUARANTINE_MAX_AGE_MS) await fs.rm(candidate, { recursive: true, force: true });
            } catch { /* best effort, never affects the active lock */ }
        }
    } catch { /* best effort */ }
}

/** Move a dead owner's lock aside. The destination is nonempty, so a delayed
 * contender cannot rename a newer lock over it (POSIX rename would otherwise
 * replace an empty destination directory). */
async function quarantine(lockPath: string, snapshot: OwnerSnapshot, now: () => number): Promise<boolean> {
    const current = await readOwner(lockPath, now);
    if (current.kind !== snapshot.kind || current.key !== snapshot.key) return false;
    if (current.kind === 'missing') {
        // A process may have published after the read; retry rather than delete it.
        return removeEmptyDirectory(lockPath);
    }
    const destination = path.join(path.dirname(lockPath), `${QUARANTINE_PREFIX}${snapshot.key}`);
    try {
        const timestamp = new Date(now());
        // Set it before rename so concurrent cleanup never sees an old owner
        // directory as an expired quarantine during the rename/utimes window.
        await fs.utimes(lockPath, timestamp, timestamp).catch(() => {});
        await renameWithRetry(lockPath, destination);
        return true;
    } catch (error: any) {
        if (error?.code === 'ENOENT' || error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') return false;
        if (error?.code === 'EPERM' || error?.code === 'EACCES') {
            try { if ((await fs.stat(destination)).isDirectory()) return false; } catch { /* destination absent */ }
        }
        throw error;
    }
}

async function canReap(owner: OwnerRecord, options: AcquireOptions, now: () => number): Promise<boolean> {
    // A profile on a network share may be visible on another host. Never guess
    // that a PID on that host is dead from this machine's process table.
    if (owner.hostname !== os.hostname()) return false;
    if (!(options.pidAlive ?? pidAlive)(owner.pid)) return true;
    if (owner.pid === process.pid || now() - owner.startedAt < PROCESS_START_CHECK_AGE_MS) return false;
    const start = await (options.processStartedAt ?? processStartedAt)(owner.pid);
    // A PID can be reused. Only a positively different OS start time proves it
    // belongs to another process; an unavailable probe is fail-closed.
    return start !== null && Math.abs(start - owner.startedAt) > PROCESS_START_TOLERANCE_MS;
}

/** A single remote connector per canonical config profile, not per installation path. */
export async function acquireDeviceInstance(configPath: string, options: AcquireOptions = {}): Promise<DeviceInstanceAcquisition> {
    const now = options.now ?? wallNow;
    const parent = path.dirname(path.resolve(configPath));
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const canonicalParent = await fs.realpath(parent);
    const lockPath = path.join(canonicalParent, LOCK_NAME);
    const graceMs = options.unpublishedGraceMs ?? UNPUBLISHED_GRACE_MS;
    await cleanupQuarantines(canonicalParent, now);

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            await fs.mkdir(lockPath, { mode: 0o700 });
        } catch (error: any) {
            if (error?.code !== 'EEXIST') throw error;
            const snapshot = await readOwner(lockPath, now);
            if (snapshot.kind === 'valid') {
                if (await canReap(snapshot.record!, options, now)) {
                    await quarantine(lockPath, snapshot, now);
                    continue;
                }
                return { status: 'busy', ownerPid: snapshot.record!.pid, reason: 'running' };
            }
            if (snapshot.ageMs >= graceMs) {
                await quarantine(lockPath, snapshot, now);
                continue;
            }
            return { status: 'busy', reason: snapshot.kind === 'missing' ? 'initializing' : 'unknown' };
        }

        const record: OwnerRecord = {
            version: 1,
            token: randomUUID(),
            pid: process.pid,
            startedAt: now() - Math.round(process.uptime() * 1000),
            hostname: os.hostname(),
        };
        try {
            // One small exclusive write. Readers treat empty/invalid metadata as
            // initializing for a bounded grace period, never as a free lock.
            const handle = await fs.open(path.join(lockPath, OWNER_FILE), 'wx', 0o600);
            try {
                await handle.writeFile(JSON.stringify(record), 'utf8');
                await handle.sync();
            } finally {
                await handle.close();
            }
        } catch (error) {
            try {
                const snapshot = await readOwner(lockPath, now);
                if (snapshot.kind === 'missing' || snapshot.kind === 'invalid' || snapshot.record?.token === record.token) {
                    await fs.rm(path.join(lockPath, OWNER_FILE), { force: true });
                    await removeEmptyDirectory(lockPath);
                }
            } catch { /* never remove a different owner */ }
            throw error;
        }

        let active = true;
        let lost = false;
        let timer: NodeJS.Timeout | undefined;
        const markLost = () => {
            if (lost || !active) return;
            lost = true;
            if (timer) clearInterval(timer);
            options.onLost?.();
        };
        const isOwner = async (): Promise<boolean> => {
            if (!active || lost) return false;
            try {
                const snapshot = await readOwner(lockPath, now);
                if (snapshot.kind === 'valid' && snapshot.record?.token === record.token) return true;
                markLost();
                return false;
            } catch {
                markLost();
                return false;
            }
        };
        const interval = options.watchIntervalMs ?? WATCH_INTERVAL_MS;
        if (interval > 0) {
            timer = setInterval(() => { void isOwner(); }, interval);
            timer.unref();
        }
        return {
            status: 'acquired',
            lease: {
                pid: record.pid,
                isOwner,
                release: async () => {
                    if (!active) return;
                    active = false;
                    if (timer) clearInterval(timer);
                    const snapshot = await readOwner(lockPath, now);
                    if (snapshot.kind !== 'valid' || snapshot.record?.token !== record.token) return;
                    try {
                        await fs.unlink(path.join(lockPath, OWNER_FILE));
                        await removeEmptyDirectory(lockPath);
                    } catch (error: any) {
                        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') throw error;
                    }
                },
            },
        };
    }
    return { status: 'busy', reason: 'initializing' };
}
