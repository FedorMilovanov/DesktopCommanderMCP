#!/usr/bin/env node
// Run against a temporary device profile only. The real local MCP reads loopback files.
// Usage: node test/soak-remote.mjs <new-report.json> [--smoke]
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFileAtomic } from '../dist/utils/atomic-write.js';
import { readHealth } from '../dist/remote-device/recovery-health.js';
import { createTestEnv } from './helpers/test-env.js';
import { startRemoteStandIn } from './helpers/remote-stand-in.js';
import { deviceConfigPath, writeDeviceConfig, startDevice, stopHard, waitFor } from './helpers/remote-device.js';

const [target, option, ...extra] = process.argv.slice(2);
if (!target?.endsWith('.json') || extra.length || (option && option !== '--smoke')) {
    throw new Error('Provide a fresh report path ending in .json and optionally --smoke');
}
const report = path.resolve(target);
const smoke = option === '--smoke';
const duration = smoke ? 0 : 24 * 3600000;
const start = performance.now();
const stats = {
    mode: smoke ? 'smoke' : '24h-loopback', started: new Date().toISOString(), status: 'running',
    pid: process.pid, elapsedMs: 0, batches: 0, verified: 0, reads: 0, commits: 0,
    outages: 0, worstBatchMs: 0, maxGapMs: 0, heartbeats: 0,
};
fs.writeFileSync(report, JSON.stringify(stats), { flag: 'wx', mode: 0o600 });
async function checkpoint() {
    stats.elapsedMs = Math.floor(performance.now() - start);
    stats.updated = new Date().toISOString();
    await writeFileAtomic(report, JSON.stringify(stats) + '\n', { mode: 0o600 });
}
const isolated = createTestEnv();
const files = createServer((request, response) => {
    stats.reads++;
    response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    response.end('loopback ' + request.url);
});
let device, service;
function check(condition, reason) {
    if (!condition) throw new Error(reason);
}

async function batch() {
    const started = performance.now();
    const prefix = 'batch-' + stats.batches + '-';
    const inject = stats.batches % 60 === 0;
    let refused = 0;
    service.calls.length = 0;
    service.requests.length = 0;
    for (let i = 0; i < 4; i++) {
        const id = prefix + i;
        service.calls.push({
            id, user_id: service.userId, device_id: service.deviceId, status: 'pending', tool_name: 'read_file',
            tool_args: { path: 'http://127.0.0.1:' + files.address().port + '/' + id + '.txt', isUrl: true },
            metadata: {}, created_at: new Date().toISOString(), timeout_at: new Date(Date.now() + 180000).toISOString(),
        });
    }
    service.resultFault = call => {
        if (inject && call.id === prefix + '0' && refused < 2) { refused++; return 'reject'; }
        stats.commits++;
    };
    check(await waitFor(device, () => service.calls.every(c => c.status === 'completed'), 120000), 'delivery timeout');
    check(!device.exited, 'launcher stopped');
    for (const call of service.calls) {
        check(call.result?.content?.some(item => item.text?.includes('loopback /' + call.id + '.txt')), 'wrong result');
    }
    if (inject) { check(refused === 2, 'fault missing'); stats.outages++; }
    stats.verified += 4;
    check(stats.reads === stats.verified && stats.commits === stats.verified, 'duplicate or missing operation');
    stats.batches++;
    stats.heartbeats = service.heartbeatsAnswered;
    stats.worstBatchMs = Math.max(stats.worstBatchMs, Math.ceil(performance.now() - started));
    device.output = device.output.slice(-2048);
    await checkpoint();
}

try {
    service = await startRemoteStandIn({ hostedSupabase: true, channel: true });
    files.listen(0, '127.0.0.1');
    await once(files, 'listening');
    writeDeviceConfig(isolated.home, {
        deviceId: service.deviceId, session: service.login(),
        authContext: { serverOrigin: service.url, supabaseUrl: service.supabaseUrl },
    });
    device = startDevice({ ...isolated.env, MCP_SERVER_URL: service.url, UV_THREADPOOL_SIZE: '16' },
        ['--supervise', '--disable-no-sleep']);
    const first = performance.now();
    let last = first;
    do {
        const began = performance.now();
        const gap = Math.ceil(began - last);
        stats.maxGapMs = Math.max(stats.maxGapMs, gap);
        check(gap < 180000, 'observation gap');
        last = began;
        await batch();
        if (performance.now() - first >= duration) break;
        await sleep(Math.max(0, Math.min(60000 - (performance.now() - began), first + duration - performance.now())));
    } while (true);
    // Wait for a new snapshot after the last result, not a stale ready indication.
    for (let i = 0; i < 35; i++) {
        const state = await readHealth(deviceConfigPath(isolated.home));
        if (state.state === 'ready' && state.confirmed >= stats.verified && state.active === 0) {
            stats.confirmed = state.confirmed;
            break;
        }
        await sleep(1000);
    }
    check(stats.confirmed === stats.verified && service.deviceFlowRequests === 0, 'health or session check failed');
    check(smoke || (stats.batches >= 1400 && performance.now() - first >= duration), 'insufficient coverage');
    stats.status = 'passed';
} catch (error) {
    stats.status = 'failed';
    stats.reason = String(error.message).split('\n')[0].slice(0, 100);
    process.exitCode = 1;
} finally {
    await checkpoint();
    if (device && !device.exited) await stopHard(device);
    files.closeAllConnections();
    files.close();
    if (service) await service.close();
    isolated.cleanup();
    console.log(JSON.stringify(stats));
}
