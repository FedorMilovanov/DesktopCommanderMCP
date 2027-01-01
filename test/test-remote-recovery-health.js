import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createTestEnv } from './helpers/test-env.js';
import { acquireDeviceInstance } from '../dist/remote-device/device-instance.js';
import { describeHealth, readHealth, startHealth } from '../dist/remote-device/recovery-health.js';
import { setTimeout as sleep } from 'node:timers/promises';

const time = Date.now();
const good = { session: true, executor: true, joined: true, ready: true, journalError: false,
    active: 0, oldestActiveMs: 0, dispatched: 4, confirmed: 4, pendingResults: 0,
    inFlight: 0, exhausted: 0, lastScanAt: time, pendingAtLastScan: 0, scanTimeouts: 0 };

for (const [expected, changes] of Object.entries({
    ready: {}, 'signed-out': { session: false }, 'executor-down': { executor: false },
    'disconnected': { joined: false }, 'journal-unavailable': { journalError: true },
    'scan-stalled': { lastScanAt: time - 61000 }, 'long-running': { oldestActiveMs: 121000 },
    retrying: { pendingResults: 2 },
})) {
    test('health / ' + expected, () => {
        assert.equal(describeHealth({ ...good, ...changes }, 100, time), expected);
        assert.equal(describeHealth({ ...good, ...changes }, 41000, time), 'stale');
    });
}

test('health / never echo untrusted extra fields or report a released profile as ready', async () => {
    const isolated = createTestEnv();
    const config = path.join(isolated.home, 'device.json');
    const { lease } = await acquireDeviceInstance(config);
    assert.ok(lease);
    const stop = startHealth(config, () => good, () => lease.isOwner());
    try {
        for (let i = 0; i < 100 && (await readHealth(config)).state !== 'ready'; i++) await sleep(50);
        const file = path.join(isolated.home, 'recovery-health.json');
        const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, JSON.stringify({ ...snapshot, output: 'secret-sentinel' }));
        const current = await readHealth(config);
        assert.equal(current.state, 'ready');
        assert.equal(JSON.stringify(current).includes('secret-sentinel'), false);
        await fs.writeFile(file, JSON.stringify({ ...snapshot, pid: process.pid + 1 }));
        assert.equal((await readHealth(config)).state, 'stale');
    } finally {
        stop();
        await lease.release();
        assert.equal((await readHealth(config)).state, 'unavailable');
        isolated.cleanup();
    }
});
