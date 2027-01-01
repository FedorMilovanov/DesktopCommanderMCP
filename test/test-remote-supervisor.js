#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getDeviceInstanceLockPath } from '../dist/remote-device/device-instance.js';
import { nextRestart, PROFILE_LOST_EXIT } from '../dist/remote-device/supervisor.js';
import { deviceConfigPath, runRemote, startDevice, stopHard, tail, waitFor, writeDeviceConfig } from './helpers/remote-device.js';
import { startRemoteStandIn } from './helpers/remote-stand-in.js';
import { createTestEnv } from './helpers/test-env.js';
import { runIfMain } from './helpers/run-if-main.js';

function restartPolicy() {
    assert.equal(nextRestart(undefined, 0, 1, null), undefined);
    for (const code of [0, PROFILE_LOST_EXIT]) assert.equal(nextRestart(100, 0, code, null), undefined);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(nextRestart(100, 0, null, signal), undefined);
    assert.deepEqual([0, 1, 2, 3].map(i => nextRestart(100, i, 1, null)?.delay), [2000, 8000, 30000, undefined]);
    assert.deepEqual(nextRestart(600000, 3, null, 'SIGKILL'), { delay: 2000, attempt: 1 });
}

async function start(env, home) {
    const device = startDevice(env, ['--supervise', '--disable-no-sleep']);
    try {
        const ready = /Supervising connector PID (\d+)/;
        assert.ok(await waitFor(device, () => ready.test(device.output), 60_000), tail(device.output));
        const pid = Number(ready.exec(device.output)[1]);
        // Only this test's own worker in its fresh temporary home.
        const owner = path.join(getDeviceInstanceLockPath(deviceConfigPath(home)), 'owner.json');
        assert.equal(JSON.parse(fs.readFileSync(owner, 'utf8')).pid, pid);
        assert.ok(pid > 1 && pid !== process.pid && pid !== device.child.pid);
        return { device, pid };
    } catch (error) {
        await stopHard(device);
        throw error;
    }
}

export default async function runTests() {
    restartPolicy();
    const service = await startRemoteStandIn({ hostedSupabase: true, channel: true });
    const isolated = createTestEnv();
    const env = { ...isolated.env, MCP_SERVER_URL: service.url, UV_THREADPOOL_SIZE: '16' };
    let active;
    try {
        writeDeviceConfig(isolated.home, {
            deviceId: service.deviceId, session: service.login(),
            authContext: { serverOrigin: service.url, supabaseUrl: service.supabaseUrl },
        });
        const invalid = await runRemote(env, ['--supervise', '--logout'], { timeoutMs: 20000 });
        assert.equal(invalid.code, 1, invalid.output);
        assert.equal(service.revocations.length, 0);
        active = await start(env, isolated.home);
        const duplicate = await runRemote(env, ['--supervise'], { timeoutMs: 30000 });
        assert.equal(duplicate.code, 1, duplicate.output);
        assert.match(duplicate.output, /owns this profile/);
        assert.doesNotMatch(duplicate.output, /Restart 1\/3/);

        // Hard-kill the verified test worker. Its replacement processes a normal
        // shutdown request from the local stand-in. The parent must exit too.
        process.kill(active.pid, 'SIGKILL');
        service.calls.push({
            id: 'stop-replacement', user_id: service.userId, device_id: service.deviceId,
            status: 'pending', tool_name: 'shutdown', tool_args: {}, metadata: {},
            created_at: new Date().toISOString(), timeout_at: new Date(Date.now() + 120000).toISOString(),
        });
        const { device } = active;
        assert.ok(await waitFor(device, () => device.exited, 60000), tail(device.output));
        assert.equal(device.code, 0, tail(device.output));
        assert.equal(service.calls[0].status, 'completed');
        assert.equal((device.output.match(/Supervising connector PID/g) ?? []).length, 2);
        assert.equal((device.output.match(/Restart \d\/3/g) ?? []).length, 1);
        assert.equal(service.deviceFlowRequests, 0);
        console.log('PASS one supervised restart, duplicate refused, normal shutdown stops the launcher');

        // Windows process.kill cannot deliver console Ctrl+C. The exit policy above runs on all hosts.
        if (process.platform !== 'win32') {
            active = await start(env, isolated.home);
            process.kill(active.pid, 'SIGKILL');
            const parent = active.device;
            assert.ok(await waitFor(parent, () => /Restart 1\/3/.test(parent.output), 30000), tail(parent.output));
            parent.child.kill('SIGINT');
            assert.ok(await waitFor(parent, () => parent.exited, 10000), tail(parent.output));
            assert.equal(parent.code, 0, tail(parent.output));
            assert.equal((parent.output.match(/Supervising connector PID/g) ?? []).length, 1);
            console.log('PASS Ctrl+C during backoff cancels the next launch');

            active = await start(env, isolated.home);
            const running = active.device;
            running.child.kill('SIGTERM');
            assert.ok(await waitFor(running, () => running.exited, 20000), tail(running.output));
            assert.equal(running.code, 0, tail(running.output));
            assert.doesNotMatch(running.output, /Restart 1\/3/);
            assert.equal(fs.existsSync(getDeviceInstanceLockPath(deviceConfigPath(isolated.home))), false);
            console.log('PASS stopping the parent releases the supervised profile');
        }
    } finally {
        if (active && !active.device.exited) await stopHard(active.device);
        await service.close();
        isolated.cleanup();
    }
}

runIfMain(import.meta.url, runTests);
