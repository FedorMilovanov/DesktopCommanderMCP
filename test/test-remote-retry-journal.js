#!/usr/bin/env node
// Exercise the real PostgREST builder with a local fetch. No hosted account, network or tool execution.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-recovery-'));
    const journal = path.join(dir, 'pending-result-retries.json');
    const channels = [];
    const writes = [];
    const rows = new Map();
    const hooks = {};
    let dispatches = 0;
    t.after(() => {
        for (const channel of channels) {
            for (const entry of channel.pendingResultRetries.values()) clearTimeout(entry.timer);
        }
        fs.rmSync(dir, { recursive: true, force: true });
        assert.equal(dispatches, 0, 'result recovery must never dispatch a tool');
    });

    async function fetch(url, init) {
        const query = new URL(url).searchParams;
        const matching = [...rows.values()].filter(row =>
            ['id', 'device_id', 'status'].every(key => !query.has(key) || query.get(key) === 'eq.' + row[key]));
        if (init.method === 'GET') return Response.json(matching);
        const payload = JSON.parse(init.body);
        const id = query.get('id').slice(3);
        writes.push({ id, query, payload, signal: init.signal });
        const response = await hooks.beforeWrite?.(id, payload, init.signal);
        if (response) return response;
        const changed = matching.filter(row => query.get('status') === null || query.get('status') === 'eq.' + row.status);
        for (const row of changed) Object.assign(row, payload);
        return new Response(null, { status: 204, headers: { 'Content-Range': '*/' + changed.length } });
    }

    function start(deviceId = 'device', userId = 'owner') {
        const channel = new RemoteChannel({ serverUrl: 'https://example.test' }, journal);
        Object.assign(channel, {
            deviceId, _user: { id: userId }, channelReady: true, channel: { state: 'joined' },
            onToolCall() { dispatches++; },
            client: createClient('https://example.test', 'fixture', {
                global: { fetch }, auth: { persistSession: false, autoRefreshToken: false },
            }),
        });
        channels.push(channel);
        return channel;
    }
    function add(id, status = 'executing') {
        rows.set(id, { id, status, device_id: 'device', timeout_at: new Date(0).toISOString() });
        return rows.get(id);
    }
    function queue(channel, id) {
        if (!rows.has(id)) add(id);
        channel.scheduleDelayedResultRetry(id, 'completed', { text: id }, null);
    }
    const entries = () => JSON.parse(fs.readFileSync(journal, 'utf8')).entries;
    return { start, add, queue, entries, journal, writes, hooks };
}

test('even the first PATCH preserves a terminal row and stays on this device', async t => {
    const f = fixture(t);
    const channel = f.start();
    const row = f.add('late', 'failed');
    const other = f.add('foreign');
    other.device_id = 'other';
    await channel.updateCallResult('late', 'completed', { data: 1 });
    await channel.updateCallResult('foreign', 'completed', { data: 2 });
    assert.equal(row.status, 'failed');
    assert.equal(other.status, 'executing');
    for (const { query } of f.writes) {
        assert.equal(query.get('status'), 'eq.executing');
        assert.equal(query.get('device_id'), 'eq.device');
    }
});

test('one acknowledgement cannot erase another in-flight result across a crash', async t => {
    const f = fixture(t);
    const first = f.start();
    const hold = Promise.withResolvers();
    f.hooks.beforeWrite = id => id === 'slow' ? hold.promise : undefined;
    f.queue(first, 'slow');
    f.queue(first, 'fast');
    first.flushPendingResultRetries();
    first.flushPendingResultRetries();
    await drain();
    assert.deepEqual(f.writes.map(w => w.id).sort(), ['fast', 'slow']);
    assert.deepEqual(f.entries().map(e => e.callId), ['slow']);
    const second = f.start();
    f.hooks.beforeWrite = undefined;
    second.flushPendingResultRetries();
    await drain();
    assert.deepEqual(f.writes.map(w => w.id).sort(), ['fast', 'slow', 'slow']);
    assert.deepEqual(f.entries(), []);
    hold.resolve();
    await drain();
});

test('startup cannot fail a recoverable expired call while its result is in flight', async t => {
    const f = fixture(t);
    const row = f.add('computed');
    const orphan = f.add('orphan');
    f.queue(f.start(), 'computed');
    const channel = f.start();
    const hold = Promise.withResolvers();
    f.hooks.beforeWrite = (_id, payload) => payload.status === 'completed' ? hold.promise : undefined;
    channel.flushPendingResultRetries();
    await channel.recoverStaleExecutingCalls();
    hold.resolve();
    await drain();
    assert.equal(orphan.status, 'failed');
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.result, { text: 'computed' });
    assert.equal(f.writes.filter(w => w.id === 'computed').length, 1);
});

test('a new failure before the first reconnect does not truncate previous work', async t => {
    const f = fixture(t);
    f.queue(f.start(), 'prior');
    const channel = f.start();
    f.queue(channel, 'new');
    assert.deepEqual(f.entries().map(e => e.callId).sort(), ['new', 'prior']);
    channel.flushPendingResultRetries();
    await drain();
    assert.deepEqual(f.writes.map(w => w.id).sort(), ['new', 'prior']);
});

test('an exhausted retry budget stays exhausted after restart', async t => {
    const f = fixture(t);
    const channel = f.start();
    channel.resultWriteRetryDelaysMs = [60_000];
    f.hooks.beforeWrite = () => Response.json({ message: 'lost' }, { status: 502 });
    f.queue(channel, 'outage');
    channel.flushPendingResultRetries();
    await drain();
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.entries(), []);
    f.start().flushPendingResultRetries();
    await drain();
    assert.equal(f.writes.length, 2);
});

test('a former owner cannot replace the new owner’s journal after a slow PATCH', async t => {
    const f = fixture(t);
    const channel = f.start();
    const hold = Promise.withResolvers();
    f.queue(channel, 'old');
    f.hooks.beforeWrite = () => hold.promise;
    channel.flushPendingResultRetries();
    await drain();
    channel.setOwnershipGuard(async () => false);
    fs.writeFileSync(f.journal, 'new owner snapshot');
    hold.resolve();
    await drain();
    assert.equal(fs.readFileSync(f.journal, 'utf8'), 'new owner snapshot');
});

test('restored payloads never leave through a different user or device', async t => {
    const f = fixture(t);
    f.queue(f.start(), 'private');
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.journal).mode & 0o077, 0);
    f.start('different').flushPendingResultRetries();
    f.start('device', 'different').flushPendingResultRetries();
    await drain();
    assert.equal(f.writes.length, 0);
});

test('a malformed entry cannot relax the executing predicate or create a new command', async t => {
    const f = fixture(t);
    const row = f.add('done', 'completed');
    fs.writeFileSync(f.journal, JSON.stringify({ version: 1, entries: [
        { callId: 'done', status: 'pending', expectedStatus: 'completed', step: 0 },
        { callId: 'done', status: 'failed', expectedStatus: 'completed', step: 0 },
    ] }));
    f.start().flushPendingResultRetries();
    await drain();
    assert.equal(f.writes.length, 0);
    assert.equal(row.status, 'completed');
});

test('a legacy v1 completed result can still be recovered', async t => {
    const f = fixture(t);
    const row = f.add('old');
    fs.writeFileSync(f.journal, JSON.stringify({ version: 1, entries: [
        { callId: 'old', status: 'completed', result: { ok: true }, step: 0 },
    ] }));
    f.start().flushPendingResultRetries();
    await drain();
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.result, { ok: true });
    assert.deepEqual(f.entries(), []);
});
