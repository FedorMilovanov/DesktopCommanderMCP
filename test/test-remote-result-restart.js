#!/usr/bin/env node
// Real connector, local MCP, and HTTP reads. Only the hosted service and input files are stand-ins.
import { readSnapshot } from '../dist/remote-device/windows-journal.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { deviceConfigPath, startDevice, stopHard, tail, waitFor, writeDeviceConfig } from './helpers/remote-device.js';
import { startRemoteStandIn } from './helpers/remote-stand-in.js';
import { createTestEnv } from './helpers/test-env.js';
import { runIfMain } from './helpers/run-if-main.js';

export default async function runTests() {
    const service = await startRemoteStandIn({ hostedSupabase: true, channel: true });
    const isolated = createTestEnv();
    const env = { ...isolated.env, MCP_SERVER_URL: service.url };
    const journal = path.join(path.dirname(deviceConfigPath(isolated.home)), 'pending-result-retries.json');
    const ids = ['quick', 'done', 'lost-ack', 'stalled'];
    const reads = [];
    const commits = [];
    const files = http.createServer((request, response) => {
        reads.push(request.url);
        response.writeHead(200, { 'Content-Type': 'text/plain' });
        response.end('fixture ' + request.url);
    });
    let device;
    const pending = () => {
        if (!fs.existsSync(journal)) return [];
        return readSnapshot(fs.readFileSync(journal, 'utf8')).entries.map(entry => entry.callId).sort();
    };
    async function runUntil(predicate) {
        device = startDevice(env);
        assert.ok(await waitFor(device, predicate, 60_000), tail(device.output));
        await stopHard(device);
        device = undefined;
    }
    try {
        await new Promise(resolve => files.listen(0, '127.0.0.1', resolve));
        writeDeviceConfig(isolated.home, {
            deviceId: service.deviceId,
            session: service.login(),
            authContext: { serverOrigin: service.url, supabaseUrl: service.supabaseUrl },
        });
        for (const id of ids) {
            service.calls.push({
                id, user_id: service.userId, device_id: service.deviceId, status: 'pending', tool_name: 'read_file',
                tool_args: { path: 'http://127.0.0.1:' + files.address().port + '/' + id + '.txt', isUrl: true },
                metadata: {}, created_at: new Date().toISOString(), timeout_at: new Date(Date.now() + 300_000).toISOString(),
            });
        }

        // All four tools complete, but their results cannot be posted.
        service.resultFault = () => 'reject';
        await runUntil(() => pending().length === ids.length);
        assert.ok(service.calls.every(call => call.status === 'executing'));

        // Two responses arrive, one gets committed without its ACK and one never lands.
        // Kill the process with both unresolved writes still on the wire.
        const attempted = new Set();
        service.resultFault = call => {
            attempted.add(call.id);
            if (call.id === 'stalled') return 'stall';
            commits.push(call.id);
            if (call.id === 'lost-ack') return 'lose-ack';
        };
        await runUntil(() => attempted.size === ids.length && pending().join() === 'lost-ack,stalled');
        assert.equal(service.calls.find(call => call.id === 'lost-ack').status, 'completed');
        assert.equal(service.calls.find(call => call.id === 'stalled').status, 'executing');

        // The next process may only fill in the missing result, without repeating a read.
        service.resultFault = call => { commits.push(call.id); };
        await runUntil(() => service.calls.every(call => call.status === 'completed') && pending().length === 0);
        assert.ok(fs.existsSync(journal));
        assert.deepEqual(reads.sort(), ids.map(id => '/' + id + '.txt').sort());
        assert.deepEqual(commits.sort(), [...ids].sort());
        for (const call of service.calls) {
            assert.ok(call.result.content.some(item => item.text?.includes('fixture /' + call.id + '.txt')));
        }
        assert.equal(service.deviceFlowRequests, 0);
        console.log('PASS 4 reads, 2 hard stops, 4 distinct results, no duplicate execution or commit');
    } finally {
        if (device) await stopHard(device);
        files.closeAllConnections();
        files.close();
        await service.close();
        isolated.cleanup();
    }
}

runIfMain(import.meta.url, runTests);
