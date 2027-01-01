#!/usr/bin/env node
// Local, per-user release selector. This file is installed outside both release
// directories, so a failed update cannot replace the last known working build.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';

function atomic(file, data) {
    const temp = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify(data) + '\n');
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
}

function directory(root, slot) {
    if (!/^stage-rc[0-9]{2,8}$/.test(slot)) throw Error('Invalid release slot');
    const folder = path.join(root, slot);
    if (fs.lstatSync(folder).isSymbolicLink()) throw Error('Linked release directory');
    return folder;
}

export function fingerprint(folder) {
    const hash = createHash('sha256');
    const visit = name => {
        const file = path.join(folder, name);
        const stat = fs.lstatSync(file);
        if (stat.isDirectory()) {
            for (const leaf of fs.readdirSync(file).sort()) visit(name + '/' + leaf);
        } else if (stat.isFile()) {
            hash.update(JSON.stringify([name, stat.size])).update(fs.readFileSync(file));
        } else throw Error('Unexpected release entry');
    };
    for (const file of ['package.json', 'package-lock.json', 'dist']) visit(file);
    return hash.digest('hex');
}

function verify(root, selection) {
    const folder = directory(root, selection.slot);
    if (fingerprint(folder) !== selection.digest) throw Error('Release integrity check failed');
    return folder;
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const official = { slot: 'official' };
const statePath = root => path.join(root, 'activation.json');
const stagedPath = root => path.join(root, 'prepared.json');

export function stage(root, slot, revision) {
    const cwd = directory(root, slot);
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    if (!/^[0-9a-f]{40}$/.test(revision) || git('rev-parse', 'HEAD') !== revision ||
        git('status', '--porcelain', '--untracked-files=no')) throw Error('Expected clean pinned checkout');
    for (const name of ['index', 'remote-device/supervisor', 'remote-device/recovery-health', 'remote-device/windows-journal']) {
        if (!fs.statSync(path.join(cwd, 'dist', name + '.js')).isFile()) throw Error('Build incomplete');
    }
    const candidate = { slot, revision, digest: fingerprint(cwd) };
    atomic(stagedPath(root), candidate);
    return candidate;
}

export function activate(root, revision) {
    const candidate = read(stagedPath(root));
    if (candidate.revision !== revision) throw Error('Prepared revision changed');
    verify(root, candidate);
    const old = fs.existsSync(statePath(root)) ? read(statePath(root)) : { active: official };
    if (old.active.slot === candidate.slot) {
        if (old.active.digest !== candidate.digest) throw Error('Updates require a fresh directory');
        return old;
    }
    const next = { active: candidate, previous: old.probation ? old.previous ?? official : old.active, probation: true };
    atomic(statePath(root), next);
    return next;
}

export function rollback(root, state, reason) {
    const next = { active: state.previous ?? official, previous: official,
        probation: false, rollback: { reason, when: new Date().toISOString(), from: state.active.slot } };
    atomic(statePath(root), next);
    return next;
}

export function profileBusy(config) {
    const lock = path.join(path.dirname(config), 'runtime-instance.lock');
    try {
        const owner = read(path.join(lock, 'owner.json'));
        if (owner.hostname !== os.hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 1) return true;
        process.kill(owner.pid, 0);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return fs.existsSync(lock);
        return error.code !== 'ESRCH';
    }
}

async function runFork(folder, config, accepted) {
    const moduleUrl = name => pathToFileURL(path.join(folder, 'dist', 'remote-device', name + '.js')).href;
    const { superviseRemote } = await import(moduleUrl('supervisor'));
    const { readHealth } = await import(moduleUrl('recovery-health'));
    let checks = 0, lastSample = -1, expired = false, stable = false;
    const began = performance.now();
    let reading = false;
    const timer = setInterval(async () => {
        if (reading || stable || expired) return;
        reading = true;
        try {
            const status = await readHealth(config);
            if (status.state === 'ready' && status.lastScanAt !== lastSample) {
                lastSample = status.lastScanAt;
                checks++;
            } else if (status.state !== 'ready') checks = 0;
            if (checks >= 2) {
                accepted();
                stable = true;
            } else if (performance.now() - began > 180000 &&
                status.active === 0 && status.pendingResults === 0 && status.inFlight === 0 &&
                status.state !== 'stale' && status.state !== 'journal-unavailable') {
                // Only request shutdown of our own supervised worker. Never kill a
                // process found by its name or PID in the profile.
                expired = true;
                process.emit('SIGTERM');
            }
        } catch { console.warn('Could not record release health'); }
        finally { reading = false; }
    }, 5000);
    try {
        const code = await superviseRemote([]);
        return expired ? 1 : code;
    } finally { stable = true; clearInterval(timer); }
}

async function runOfficial(file) {
    const child = spawn(process.execPath, [file, 'remote'], { stdio: 'inherit', cwd: path.dirname(file) });
    const [code] = await once(child, 'exit');
    return code ?? 1;
}

// No retry on an intentional shutdown or a live profile lease. Only one
// rollback per invocation. A failed fallback must not become a launch loop.
export async function launch(root, config, officialFile, run = runFork, fallback = runOfficial) {
    let state;
    try { state = read(statePath(root)); }
    catch { state = { active: official }; }
    if (profileBusy(config)) return 75;
    if (!state?.active?.slot || state.active.slot === 'official') return fallback(officialFile);
    const accept = () => {
        const current = read(statePath(root));
        if (current.active.digest !== state.active.digest) return;
        atomic(statePath(root), { ...current, probation: false, verified: new Date().toISOString() });
    };
    let code = 1;
    try { code = await run(verify(root, state.active), config, accept); }
    catch { console.warn('Release could not start'); }
    if (code === 0 || code === 75 || profileBusy(config)) return code;
    if (read(statePath(root))?.active?.digest !== state.active.digest) return 1;
    const restored = rollback(root, state, 'startup-or-runtime-failure');
    console.warn('Restoring previous Desktop Commander release');
    if (restored.active.slot === 'official') return fallback(officialFile);
    let folder;
    try { folder = verify(root, restored.active); }
    catch {
        rollback(root, restored, 'invalid-previous-release');
        return fallback(officialFile);
    }
    return run(folder, config, () => {});
}

async function main() {
    if (process.platform !== 'win32') throw Error('This installed launcher is for Windows');
    const local = process.env.LOCALAPPDATA;
    const root = path.join(local, 'DesktopCommanderFork');
    const config = path.join(os.homedir(), '.desktop-commander-device', 'device.json');
    const file = path.join(local, 'RemoteDesktopCommander', 'clean-install', 'node_modules',
        '@wonderwhy-er', 'desktop-commander', 'dist', 'index.js');
    const [command, arg, revision] = process.argv.slice(2);
    if (command === 'prepare' || command === 'activate') {
        if (!fs.statSync(file).isFile()) throw Error('Missing official installation');
    }
    if (command === 'prepare') return console.log(JSON.stringify(stage(root, arg, revision)));
    if (command === 'activate') return console.log(JSON.stringify(activate(root, arg)));
    if (command === 'rollback') return console.log(JSON.stringify(rollback(root, read(statePath(root)), 'manual')));
    if (command !== 'run') throw Error('Expected prepare, activate, rollback or run');
    process.env.UV_THREADPOOL_SIZE ||= '16';
    process.exitCode = await launch(root, config, file);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(() => { console.error('Desktop Commander release launcher failed'); process.exitCode = 1; });
}
