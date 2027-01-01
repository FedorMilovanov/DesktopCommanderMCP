#!/usr/bin/env node
// Exercise the real PostgREST builder with a local fetch. No hosted account, network or tool execution.
import { readSnapshot } from '../dist/remote-device/windows-journal.js';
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
            for (const entry of channel.pendingResultRetries?.values() ?? []) clearTimeout(entry.timer);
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
        return hooks.afterWrite?.() ?? new Response(null, { status: 204, headers: { 'Content-Range': '*/' + changed.length } });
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
        return channel.scheduleDelayedResultRetry(id, 'completed', { text: id }, null);
    }
    const entries = () => readSnapshot(fs.readFileSync(journal, 'utf8')).entries;
    return { start, add, queue, entries, journal, writes, hooks };
}

// Use --test-name-pattern=^delivery to run these same eight cases against another build.
for (const [scenario, expected] of Object.entries({
    ordinary: 'completed', lostAck: 'completed', transient502: 'completed', outageRestart: 'completed',
    alreadyTerminal: 'failed', wrongDevice: 'executing', tooLarge: 'failed', rejectedJSON: 'failed',
})) {
    test('delivery / ' + scenario, async t => {
        const f = fixture(t);
        const row = f.add('job', scenario === 'alreadyTerminal' ? 'failed' : 'executing');
        if (scenario === 'wrongDevice') row.device_id = 'other';
        const channel = f.start();
        const error = (status, code = '') => Response.json({ code, message: 'simulated failure' }, { status });
        let online = false;
        f.hooks.beforeWrite = (_id, payload) => {
            if (scenario === 'transient502' && f.writes.length === 1) return error(502);
            if (scenario === 'outageRestart' && !online) return error(502);
            if (scenario === 'tooLarge' && payload.status === 'completed') return error(413);
            if (scenario === 'rejectedJSON' && payload.status === 'completed') return error(400, '22P05');
        };
        f.hooks.afterWrite = () => {
            if (scenario === 'lostAck' && f.writes.length === 1) return error(502);
        };
        await channel.updateCallResult('job', 'completed', { text: 'sentinel' });
        if (scenario === 'outageRestart') {
            for (const entry of channel.pendingResultRetries?.values() ?? []) clearTimeout(entry.timer);
            online = true;
            await f.start().flushPendingResultRetries?.();
            await drain();
        }
        assert.equal(row.status, expected);
        assert.deepEqual(row.result, expected === 'completed' ? { text: 'sentinel' } : undefined);
        if (scenario === 'lostAck') assert.equal(f.writes.length, 1);
    });
}

test('one acknowledgement cannot erase another in-flight result across a crash', async t => {
    const f = fixture(t);
    const first = f.start();
    const hold = Promise.withResolvers();
    f.hooks.beforeWrite = id => id === 'slow' ? hold.promise : undefined;
    await f.queue(first, 'slow');
    await f.queue(first, 'fast');
    const batch = first.flushPendingResultRetries();
    await first.flushPendingResultRetries();
    await drain();
    await first.resultJournal.writing;
    assert.deepEqual(f.writes.map(w => w.id).sort(), ['fast', 'slow']);
    assert.deepEqual(f.entries().map(e => e.callId), ['slow']);
    const second = f.start();
    f.hooks.beforeWrite = undefined;
    await second.flushPendingResultRetries();
    assert.deepEqual(f.writes.map(w => w.id).sort(), ['fast', 'slow', 'slow']);
    assert.deepEqual(f.entries(), []);
    hold.resolve();
    await batch;
});

test('startup cannot fail a recoverable expired call while its result is in flight', async t => {
    const f = fixture(t);
    const row = f.add('computed');
    const orphan = f.add('orphan');
    await f.queue(f.start(), 'computed');
    const channel = f.start();
    const hold = Promise.withResolvers();
    f.hooks.beforeWrite = (_id, payload) => payload.status === 'completed' ? hold.promise : undefined;
    const batch = channel.flushPendingResultRetries();
    await channel.recoverStaleExecutingCalls();
    hold.resolve();
    await batch;
    assert.equal(orphan.status, 'failed');
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.result, { text: 'computed' });
    assert.equal(f.writes.filter(w => w.id === 'computed').length, 1);
});

test('a new failure before the first reconnect does not truncate previous work', async t => {
    const f = fixture(t);
    await f.queue(f.start(), 'prior');
    const channel = f.start();
    await f.queue(channel, 'new');
    assert.deepEqual(f.entries().map(e => e.callId).sort(), ['new', 'prior']);
    await channel.flushPendingResultRetries();
    assert.deepEqual(f.writes.map(w => w.id).sort(), ['new', 'prior']);
});

test('an exhausted retry budget stays exhausted after restart', async t => {
    const f = fixture(t);
    const channel = f.start();
    channel.resultWriteRetryDelaysMs = [60_000];
    f.hooks.beforeWrite = () => Response.json({ message: 'lost' }, { status: 502 });
    await f.queue(channel, 'outage');
    await channel.flushPendingResultRetries();
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.entries(), []);
    await f.start().flushPendingResultRetries();
    assert.equal(f.writes.length, 2);
});

test('a former owner cannot replace the new owner’s journal after a slow PATCH', async t => {
    const f = fixture(t);
    const channel = f.start();
    const hold = Promise.withResolvers();
    await f.queue(channel, 'old');
    f.hooks.beforeWrite = () => hold.promise;
    const batch = channel.flushPendingResultRetries();
    await drain();
    channel.setOwnershipGuard(async () => false);
    fs.writeFileSync(f.journal, 'new owner snapshot');
    hold.resolve();
    await batch;
    assert.equal(fs.readFileSync(f.journal, 'utf8'), 'new owner snapshot');
});

test('restored payloads never leave through a different user or device', async t => {
    const f = fixture(t);
    await f.queue(f.start(), 'private');
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.journal).mode & 0o077, 0);
    await f.start('different').flushPendingResultRetries();
    await f.start('device', 'different').flushPendingResultRetries();
    assert.equal(f.writes.length, 0);
});

test('a malformed entry cannot relax the executing predicate or create a new command', async t => {
    const f = fixture(t);
    const row = f.add('done', 'completed');
    fs.writeFileSync(f.journal, JSON.stringify({ version: 1, entries: [
        { callId: 'done', status: 'pending', expectedStatus: 'completed', step: 0 },
        { callId: 'done', status: 'failed', expectedStatus: 'completed', step: 0 },
    ] }));
    await f.start().flushPendingResultRetries();
    assert.equal(f.writes.length, 0);
    assert.equal(row.status, 'completed');
});

test('a legacy v1 completed result can still be recovered', async t => {
    const f = fixture(t);
    const row = f.add('old');
    fs.writeFileSync(f.journal, JSON.stringify({ version: 1, entries: [
        { callId: 'old', status: 'completed', result: { ok: true }, step: 0 },
    ] }));
    await f.start().flushPendingResultRetries();
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.result, { ok: true });
    assert.deepEqual(f.entries(), []);
});

test('a stalled request reaches the retry schedule when its signal aborts', async t => {
    const f = fixture(t);
    const channel = f.start();
    const row = f.add('stalled');
    const interrupted = new AbortController();
    channel.resultRequestSignal = () => interrupted.signal;
    f.hooks.beforeWrite = async (_id, _payload, signal) => {
        interrupted.abort();
        signal.throwIfAborted();
    };
    await channel.updateCallResult('stalled', 'completed', { text: 'ready' });
    assert.ok(f.writes.length > 0 && f.writes.length <= 2);
    assert.ok(f.writes[0].signal?.aborted);
    assert.equal(f.entries()[0].callId, row.id);
    f.hooks.beforeWrite = undefined;
    await f.start().flushPendingResultRetries();
    assert.equal(row.status, 'completed');
});

test('immediate retry rechecks ownership after the first response is lost', async t => {
    const f = fixture(t);
    const channel = f.start();
    f.add('moved');
    let owner = true;
    channel.setOwnershipGuard(async () => owner);
    f.hooks.beforeWrite = () => {
        owner = false;
        return Response.json({ message: 'unavailable' }, { status: 502 });
    };
    await assert.rejects(channel.updateCallResult('moved', 'completed', { ok: true }),
        { code: 'REMOTE_DEVICE_OWNERSHIP_LOST' });
    assert.equal(f.writes.length, 1);
});

test('an oversized response rejected during delayed delivery never gets requeued', async t => {
    const f = fixture(t);
    const channel = f.start();
    channel.resultWriteRetryDelaysMs = [60_000];
    await f.queue(channel, 'large');
    f.hooks.beforeWrite = (_id, payload) => Response.json({ message: 'lost' },
        { status: payload.status === 'completed' ? 413 : 502 });
    await channel.flushPendingResultRetries();
    assert.deepEqual(f.writes.map(w => w.payload.status), ['completed', 'failed', 'failed']);
    assert.deepEqual(f.entries(), []);
    assert.equal(channel.pendingResultRetries.size, 0);
});

test('a v1 entry from a different device is verified without sending its payload', async t => {
    const f = fixture(t);
    f.add('legacy');
    fs.writeFileSync(f.journal, JSON.stringify({ version: 1, entries: [
        { callId: 'legacy', status: 'completed', result: { private: true }, step: 0 },
    ] }));
    await f.start('different').flushPendingResultRetries();
    assert.equal(f.writes.length, 0);
});

test('overlapping reconnects share a bounded batch and preserve later retry steps', async t => {
    const f = fixture(t);
    const channel = f.start();
    const hold = Promise.withResolvers();
    const names = Array.from({ length: 19 }, (_, i) => 'call-' + i);
    await Promise.all(names.map(id => f.queue(channel, id)));
    assert.equal(f.entries().length, names.length);
    f.hooks.beforeWrite = id => id === 'call-13'
        ? Response.json({ message: 'unavailable' }, { status: 502 }) : hold.promise;
    const batch = channel.flushPendingResultRetries();
    await channel.flushPendingResultRetries();
    await drain();
    assert.equal(f.writes.length, 4);
    hold.resolve();
    await batch;
    assert.equal(f.writes.length, names.length + 1);
    assert.deepEqual(f.entries().map(e => [e.callId, e.step]), [['call-13', 1]]);
    f.hooks.beforeWrite = undefined;
    await channel.flushPendingResultRetries();
    assert.deepEqual(f.entries(), []);
});

test('transient sign-out resumes the same user’s queued results after session recovery', async t => {
    const f = fixture(t);
    const channel = f.start();
    const row = f.add('paused');
    await f.queue(channel, 'paused');
    const renewed = Promise.withResolvers();
    const recovery = renew(channel, renewed);
    await channel.firePendingResultRetry(row.id);
    assert.equal(f.writes.length, 0);
    renewed.resolve({ data: { session: { access_token: 'fixture', user: { id: 'owner' } } }, error: null });
    await recovery;
    await drain();
    await channel.resultJournal.writing;
    assert.equal(row.status, 'completed');
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.entries(), []);
});

function renew(channel, renewed) {
    channel.lastKnownSession = { access_token: 'fixture', refresh_token: 'fixture' };
    channel.client.auth.setSession = async () => ({ error: null });
    channel.client.auth.refreshSession = () => renewed.promise;
    return channel.handleSignedOut();
}

test('a tool finishing while the account is being renewed can return its result', async t => {
    const f = fixture(t);
    const channel = f.start();
    const row = f.add('completed-during-refresh');
    const renewed = Promise.withResolvers();
    const refreshing = renew(channel, renewed);
    const outcome = await channel.updateCallResult(row.id, 'completed', { text: row.id });
    assert.equal(outcome, 'unknown');
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.entries().map(e => e.callId), [row.id]);
    renewed.resolve({ data: { session: { access_token: 'fixture' }, user: { id: 'owner' } }, error: null });
    await refreshing;
    await drain();
    await channel.resultJournal.writing;
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.result, { text: row.id });
    assert.deepEqual(f.entries(), []);
});

test('a retry interrupted by a session rotation can finish under the same account', async t => {
    const f = fixture(t);
    const channel = f.start();
    const row = f.add('rotated');
    await f.queue(channel, row.id);
    const held = Promise.withResolvers();
    f.hooks.beforeWrite = () => held.promise;
    const batch = channel.flushPendingResultRetries();
    await drain();
    const renewed = Promise.withResolvers();
    renewed.resolve({ data: { session: { access_token: 'fixture', user: { id: 'owner' } } }, error: null });
    await renew(channel, renewed);
    assert.equal(f.writes.length, 1, 'no double dispatch while the old request is in flight');
    held.resolve(Response.json({ message: 'unavailable' }, { status: 502 }));
    await batch;
    assert.equal(f.entries()[0].step, 1);
    f.hooks.beforeWrite = undefined;
    await channel.flushPendingResultRetries();
    assert.equal(row.status, 'completed');
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.entries(), []);
});

test('a different account returned during renewal stops delivery and keeps the original queue', async t => {
    const f = fixture(t);
    const channel = f.start();
    channel.setOffline = async () => {};
    const row = f.add('owner-only');
    await f.queue(channel, row.id);
    const renewed = Promise.withResolvers();
    renewed.resolve({ data: { session: { access_token: 'fixture', user: { id: 'different' } } }, error: null });
    await renew(channel, renewed);
    await channel.flushPendingResultRetries();
    assert.equal(channel.sessionLost, true);
    assert.equal(f.writes.length, 0);
    assert.equal(row.status, 'executing');
    assert.deepEqual(f.entries().map(e => e.callId), [row.id]);
});

test('journal at rest protects Windows results and fails closed on damaged ciphertext', async t => {
    const f = fixture(t);
    const channel = f.start();
    await channel.scheduleDelayedResultRetry('one', 'completed', { text: 'private-sentinel' }, null);
    const raw = fs.readFileSync(f.journal, 'utf8');
    assert.equal(readSnapshot(raw).entries[0].result.text, 'private-sentinel');
    const data = JSON.parse(raw);
    if (process.platform === 'win32') {
        assert.equal(data.version, 3);
        assert.equal(raw.includes('private-sentinel'), false);
        assert.equal(raw.includes('owner'), false);
        data.tag = Buffer.alloc(16).toString('base64');
    } else {
        assert.equal(data.version, 2);
        data.version = 3;
    }
    const damaged = JSON.stringify(data);
    fs.writeFileSync(f.journal, damaged);
    assert.throws(() => readSnapshot(damaged));
    const recovered = f.start();
    await f.queue(recovered, 'other');
    assert.equal(fs.readFileSync(f.journal, 'utf8'), damaged);
    assert.equal(f.writes.length, 0);
});
