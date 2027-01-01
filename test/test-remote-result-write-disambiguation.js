#!/usr/bin/env node

/**
 * Regression tests for disambiguating a result write whose acknowledgement was
 * lost.
 *
 * A transport failure or a 5xx leaves the device unable to tell whether its
 * PATCH committed. The call row's own status settles it: a row already in the
 * intended status means the result was saved after all, a row in the other
 * terminal status means another writer won, and a row still `executing` means
 * the write never landed and one compare-and-set retry is safe. The retry must
 * never overwrite a terminal row.
 */

import { readSnapshot } from '../dist/remote-device/windows-journal.js';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { runIfMain } from './helpers/run-if-main.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

const DEVICE_ID = 'device-1';

/**
 * A client whose `mcp_remote_calls` rows live in `state`. `onUpdate` decides
 * what each PATCH returns (or throws); it is given the 1-based attempt number.
 * Every call is recorded so a test can assert exactly what was sent.
 */
function makeClient({ rows = [], onUpdate, staleSelects = 0 } = {}) {
  // The rows are the source of truth and are shared with the caller, so a
  // handler that simulates the server committing can mutate them directly.
  // `staleSelects` makes the first N status read-backs observe the pre-commit
  // `executing` status even after the row changed underneath, simulating a
  // read that raced the commit it is trying to observe.
  const state = new Map(rows.map((row) => [row.id, row]));
  const calls = [];

  function from(table) {
    assert.equal(table, 'mcp_remote_calls');
    let mode = null;
    let selectColumns = null;
    let payload = null;
    let options = null;
    const filters = {};

    const builder = {
      select(columns) { mode = 'select'; selectColumns = columns; return builder; },
      update(values, updateOptions) { mode = 'update'; payload = values; options = updateOptions; return builder; },
      eq(key, value) { filters[key] = value; return builder; },
      abortSignal(signal) { assert.ok(signal instanceof AbortSignal); return builder; },
      then(resolve, reject) {
        if (mode === 'update') {
          const attempt = calls.filter((call) => call.mode === 'update').length + 1;
          calls.push({ mode, selectColumns, payload: { ...payload }, options, filters: { ...filters }, attempt });
          const row = state.get(filters.id);
          let result;
          try {
            result = onUpdate(payload, filters, attempt);
          } catch (error) {
            return Promise.reject(error).then(resolve, reject);
          }
          if (result && result.count === 1 && row) Object.assign(row, payload);
          return Promise.resolve(result).then(resolve, reject);
        }
        calls.push({ mode, selectColumns, filters: { ...filters } });
        const row = state.get(filters.id);
        if (staleSelects > 0) {
          staleSelects--;
          return Promise.resolve({ data: row ? [{ status: 'executing' }] : [], error: null }).then(resolve, reject);
        }
        return Promise.resolve({ data: row ? [{ status: row.status }] : [], error: null }).then(resolve, reject);
      },
    };
    return builder;
  }

  return { from, calls, state };
}

function makeRemoteChannel(client, journalPath) {
  const rc = new RemoteChannel(undefined, journalPath);
  rc.client = client;
  rc._user = { id: 'user-1', email: 'tester@example.com' };
  rc.deviceId = DEVICE_ID;
  rc.deviceName = 'test-device';
  rc.channel = { state: 'joined' };
  rc.channelReady = true;
  rc.localExecutorProbe = () => true;
  rc.onToolCall = () => {};
  return rc;
}

const completedRow = (id, overrides = {}) => ({
  id,
  user_id: 'user-1',
  device_id: DEVICE_ID,
  status: 'executing',
  tool_name: 'read_file',
  metadata: {},
  created_at: new Date(Date.now() - 10_000).toISOString(),
  timeout_at: new Date(Date.now() + 60_000).toISOString(),
  ...overrides,
});

async function runTests() {
  {
    // The acknowledgement was lost after the write committed: the row is
    // already `completed`, so the device must report success and must not PATCH
    // again (a second write could not be trusted to carry the same result).
    const rows = [completedRow('lost-ack')];
    const client = makeClient({
      rows,
      onUpdate: (payload) => {
        // The server committed before its reply was lost.
        rows[0].status = payload.status;
        rows[0].result = payload.result;
        throw new TypeError('fetch failed');
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('lost-ack', 'completed', { ok: true }), 'confirmed');
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 1, 'a committed write must not be PATCHed again');
    assert.deepEqual(rows[0].result, { ok: true });
  }

  {
    // The write never landed and the row is still `executing`: one retry, and it
    // must be a compare-and-set so a terminal row cannot be overwritten.
    const rows = [completedRow('never-landed')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt === 1) throw new TypeError('fetch failed');
        assert.equal(filters.status, 'executing', 'the retry must be conditional on the observed status');
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('never-landed', 'completed', { ok: true }), 'confirmed');
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 2, 'exactly one retry');
    assert.equal(updates[0].filters.status, 'executing', 'the first write must also protect a terminal row');
    assert.equal(updates[0].filters.device_id, DEVICE_ID);
    assert.equal(updates[1].filters.status, 'executing');
    assert.deepEqual(updates[1].payload.result, { ok: true }, 'the retry carries the same result');
  }

  {
    // A row terminalized by another writer between the failure and the read
    // back: the outcome is `not_applied` and nothing is retried.
    const rows = [completedRow('other-writer', { status: 'failed' })];
    const client = makeClient({
      rows,
      onUpdate: () => { throw new TypeError('fetch failed'); },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('other-writer', 'completed', { ok: true }), 'not_applied');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 1);
  }

  {
    // A dead transport: the retry also fails, so the outcome stays `unknown`
    // and only two PATCHes are ever sent.
    const rows = [completedRow('dead-network')];
    const client = makeClient({
      rows,
      onUpdate: () => { throw new TypeError('fetch failed'); },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('dead-network', 'completed', { ok: true }), 'unknown');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 2);
  }

  {
    // A 5xx is ambiguous too: the row still `executing` means one retry.
    const rows = [completedRow('server-error')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt === 1) return { error: { message: 'bad gateway' }, count: null, status: 502 };
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('server-error', 'completed', { ok: true }), 'confirmed');
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 2);
    assert.equal(updates[1].filters.status, 'executing');
  }

  {
    // A 5xx whose write actually committed: the row is `completed`, so the
    // device reports success instead of a false "uncertain".
    const rows = [completedRow('server-error-committed')];
    const client = makeClient({
      rows,
      onUpdate: (payload) => {
        rows[0].status = payload.status;
        rows[0].result = payload.result;
        return { error: { message: 'bad gateway' }, count: null, status: 502 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('server-error-committed', 'completed', { ok: true }), 'confirmed');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 1);
  }

  {
    // The row cannot be read back: nothing is inferred and nothing is retried,
    // which is the behaviour a client without read access still gets.
    const rc = new RemoteChannel();
    rc.client = {
      from: () => ({
        update: () => ({ eq: () => { throw new TypeError('fetch failed'); } }),
      }),
    };
    rc._user = { id: 'user-1' };
    rc.deviceId = DEVICE_ID;
    rc.channel = { state: 'joined' };
    rc.channelReady = true;
    rc.localExecutorProbe = () => true;

    assert.equal(await rc.updateCallResult('unreadable', 'completed', { ok: true }), 'unknown');
  }

  {
    // The retry's compare-and-set is what protects a row that becomes terminal
    // between the read back and the retry: it matches nothing and the committed
    // result survives.
    const rows = [completedRow('raced-retry')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt === 1) throw new TypeError('fetch failed');
        rows[0].status = 'failed'; // the backend sweep won the race
        return { error: null, count: 0, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('raced-retry', 'completed', { ok: true }), 'not_applied');
    assert.equal(rows[0].status, 'failed', 'the terminal row must survive the retry');
  }

  {
    // The first attempt committed but its acknowledgement was lost, and the
    // read-back raced the commit: it still saw `executing`, so the (correct)
    // compare-and-set retry matched nothing. The row itself settles it — it is
    // already `completed` with the intended result, so the outcome is
    // `confirmed`, not a false `not_applied`.
    const rows = [completedRow('stale-read-retry')];
    const client = makeClient({
      rows,
      staleSelects: 1,
      onUpdate: (payload, filters, attempt) => {
        if (attempt === 1) {
          // The server committed before its reply was lost.
          rows[0].status = payload.status;
          rows[0].result = payload.result;
          throw new TypeError('fetch failed');
        }
        assert.equal(filters.status, 'executing', 'the retry must be conditional on the observed status');
        return { error: null, count: 0, status: 204 }; // CAS matched nothing: already terminal
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('stale-read-retry', 'completed', { ok: true }), 'confirmed');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 2);
    assert.equal(rows[0].status, 'completed');
    assert.deepEqual(rows[0].result, { ok: true }, 'the committed result must survive');
  }

  {
    // A successful PATCH whose row-count header is missing: with no error and
    // no count the outcome is normally `unconfirmed`, but the row read-back
    // shows the intended status committed, so it is `confirmed`.
    const rows = [completedRow('count-missing-committed')];
    const client = makeClient({
      rows,
      onUpdate: (payload) => {
        rows[0].status = payload.status;
        rows[0].result = payload.result;
        return { error: null, count: null, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('count-missing-committed', 'completed', { ok: true }), 'confirmed');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 1);
  }

  {
    // The same missing count, but the row is still `executing`: nothing landed
    // and nothing can prove otherwise, so the outcome stays `unconfirmed`.
    const rows = [completedRow('count-missing-unlanded')];
    const client = makeClient({
      rows,
      onUpdate: () => ({ error: null, count: null, status: 204 }),
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('count-missing-unlanded', 'completed', { ok: true }), 'unconfirmed');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 1);
    assert.equal(rows[0].status, 'executing');
  }

  {
    // A deterministic 413 rejection: the text-only `failed` fallback must be a
    // compare-and-set on `executing` too. An unconditional fallback PATCH could
    // overwrite a terminal row another writer committed after the rejection.
    const rows = [completedRow('too-large-fallback-cas')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt === 1) return { error: { message: 'payload too large' }, count: null, status: 413 };
        assert.equal(filters.status, 'executing', 'the fallback must be conditional on the row still executing');
        assert.equal('result' in payload, false, 'the fallback must not resend the rejected result');
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('too-large-fallback-cas', 'completed', { huge: 'x'.repeat(100) }), 'rejection_reported');
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 2);
    assert.equal(updates[1].payload.status, 'failed');
    assert.equal(rows[0].status, 'failed');
  }

  {
    // The fallback's compare-and-set loses its race: the backend terminalized
    // the row after the 413. The fallback must report `not_applied` and the
    // terminal row (here `completed` with its own result) must survive.
    const rows = [completedRow('too-large-fallback-raced')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt === 1) return { error: { message: 'payload too large' }, count: null, status: 413 };
        rows[0].status = 'completed';
        rows[0].result = { from: 'backend' };
        return { error: null, count: 0, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);

    assert.equal(await rc.updateCallResult('too-large-fallback-raced', 'completed', { huge: 'x'.repeat(100) }), 'not_applied');
    assert.equal(rows[0].status, 'completed', 'the terminal row must survive the fallback');
    assert.deepEqual(rows[0].result, { from: 'backend' });
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  {
    // A network partition longer than the immediate retry window: both attempts
    // fail, the outcome is `unknown`, and the row stays `executing`. One
    // delayed compare-and-set retry then rescues the already-computed result
    // once the transport is back, instead of leaving the caller to time out.
    const rows = [completedRow('delayed-retry-rescues')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt <= 2) throw new TypeError('fetch failed');
        assert.equal(filters.status, 'executing', 'the delayed retry must be a compare-and-set');
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);
    rc.resultWriteRetryDelaysMs = [25, 40];

    assert.equal(await rc.updateCallResult('delayed-retry-rescues', 'completed', { ok: true }), 'unknown');
    assert.equal(rows[0].status, 'executing', 'the result is not saved yet when the caller is answered');
    await sleep(250);
    assert.equal(rows[0].status, 'completed', 'the delayed retry must land the result');
    assert.deepEqual(rows[0].result, { ok: true });
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 3, 'initial attempt, immediate retry, one delayed retry');
    assert.deepEqual(updates[2].payload.result, { ok: true }, 'the delayed retry carries the same result');
  }

  {
    // A permanently dead transport: every delayed retry also fails and none
    // reschedules itself — the series stays bounded at eight PATCHes
    // (initial + immediate retry, then three delayed attempts each with
    // their own immediate retry).
    const rows = [completedRow('delayed-retry-bounded')];
    const client = makeClient({
      rows,
      onUpdate: () => { throw new TypeError('fetch failed'); },
    });
    const rc = makeRemoteChannel(client);
    rc.resultWriteRetryDelaysMs = [25, 40, 60];

    assert.equal(await rc.updateCallResult('delayed-retry-bounded', 'completed', { ok: true }), 'unknown');
    await sleep(900);
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 8,
      'initial + immediate retry + three delayed attempts with their immediate retries');
    await sleep(300);
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 8,
      'no delayed retry may ever reschedule itself');
    assert.equal(rows[0].status, 'executing');
  }

  {
    // Shutdown between scheduling and firing: the delayed retry must not write.
    // The process is going away; the backend reconciliation owns the row.
    const rows = [completedRow('delayed-retry-shutdown')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt <= 2) throw new TypeError('fetch failed');
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);
    rc.resultWriteRetryDelaysMs = [25, 40];

    assert.equal(await rc.updateCallResult('delayed-retry-shutdown', 'completed', { ok: true }), 'unknown');
    rc.shuttingDown = true;
    await sleep(250);
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 2,
      'no write may fire after shutdown');
    assert.equal(rows[0].status, 'executing');
  }

  {
    // The transport returns only after the first delayed retry: the second
    // delayed retry (minutes later in production) rescues the result that a
    // single 30 s retry would have lost to the backend sweep.
    const rows = [completedRow('delayed-retry-second-rescues')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt <= 4) throw new TypeError('fetch failed');
        assert.equal(filters.status, 'executing', 'the second delayed retry must be a compare-and-set');
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);
    rc.resultWriteRetryDelaysMs = [25, 40];

    assert.equal(await rc.updateCallResult('delayed-retry-second-rescues', 'completed', { ok: true }), 'unknown');
    await sleep(600);
    assert.equal(rows[0].status, 'completed', 'the second delayed retry must land the result');
    assert.deepEqual(rows[0].result, { ok: true });
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 5, 'initial pair + first delayed pair + second delayed attempt');
  }

  {
    // Reconnect before the delayed retry's timer fires: recovery flushes the
    // pending retry immediately instead of letting the caller wait out the
    // remaining delay (in production, minutes). The flush is a compare-and-set
    // carrying the identical payload, exactly like the timed fire.
    const rows = [completedRow('delayed-retry-flush')];
    const client = makeClient({
      rows,
      onUpdate: (payload, filters, attempt) => {
        if (attempt <= 2) throw new TypeError('fetch failed');
        assert.equal(filters.status, 'executing', 'the flushed retry must be a compare-and-set');
        return { error: null, count: 1, status: 204 };
      },
    });
    const rc = makeRemoteChannel(client);
    rc.resultWriteRetryDelaysMs = [60_000, 240_000, 900_000];

    assert.equal(await rc.updateCallResult('delayed-retry-flush', 'completed', { ok: true }), 'unknown');
    assert.equal(rows[0].status, 'executing');
    rc.flushPendingResultRetries();
    await sleep(150);
    assert.equal(rows[0].status, 'completed', 'the flush must land the result without waiting for the timer');
    assert.deepEqual(rows[0].result, { ok: true });
    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.equal(updates.length, 3, 'initial pair + one flushed retry');
    assert.equal(rc.pendingResultRetries.size, 0, 'the flushed entry is consumed');
  }

  {
    // Process restart between scheduling and firing: the computed result
    // must survive in the on-disk journal and be restored by the new
    // instance — a lost ACK must never turn into a lost result just because
    // the device process exited (crash, reboot, update) inside the retry
    // window. Restoring must never re-execute the tool.
    const journalPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-journal-')), 'pending.json');
    const rows = [completedRow('restart-rescue')];
    const deadClient = makeClient({ rows, onUpdate: () => { throw new TypeError('fetch failed'); } });
    const before = makeRemoteChannel(deadClient, journalPath);
    before.resultWriteRetryDelaysMs = [60_000, 240_000, 900_000];

    assert.equal(await before.updateCallResult('restart-rescue', 'completed', { ok: true }), 'unknown');
    const journaled = readSnapshot(fs.readFileSync(journalPath, 'utf8'));
    assert.equal(journaled.entries.length, 1, 'the pending retry must be journaled when scheduled');
    assert.equal(journaled.entries[0].callId, 'restart-rescue');
    assert.deepEqual(journaled.entries[0].result, { ok: true });
    // Process death: timers and memory die with the process.
    for (const entry of before.pendingResultRetries.values()) clearTimeout(entry.timer);

    const liveClient = makeClient({
      rows,
      onUpdate: (payload, filters) => {
        assert.equal(filters.status, 'executing', 'the restored write must be a compare-and-set');
        return { error: null, count: 1, status: 204 };
      },
    });
    const after = makeRemoteChannel(liveClient, journalPath);
    let executions = 0;
    after.onToolCall = () => { executions++; };
    await after.flushPendingResultRetries(); // startup: restore + flush
    await sleep(200);
    assert.equal(rows[0].status, 'completed', 'the restored retry must land the computed result after restart');
    assert.deepEqual(rows[0].result, { ok: true });
    assert.equal(executions, 0, 'restoring a result must never re-execute the tool');
    assert.equal(readSnapshot(fs.readFileSync(journalPath, 'utf8')).entries.length, 0,
      'a landed result must leave the journal');
  }

  {
    // Corrupt journal at startup: log and move on — never crash, never block
    // the channel, and ordinary writes keep working.
    const journalPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-journal-')), 'pending.json');
    fs.writeFileSync(journalPath, 'not json{');
    const rows = [completedRow('corrupt-journal')];
    const client = makeClient({ rows, onUpdate: () => ({ error: null, count: 1, status: 204 }) });
    const rc = makeRemoteChannel(client, journalPath);
    rc.flushPendingResultRetries();
    assert.equal(await rc.updateCallResult('corrupt-journal', 'completed', { ok: true }), 'confirmed');
    assert.equal(rows[0].status, 'completed');
  }

  {
    // Ownership lost: a non-owner instance must not write restored entries,
    // and the entries must stay journaled for the real owner.
    const journalPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-journal-')), 'pending.json');
    const rows = [completedRow('fenced-restore')];
    const deadClient = makeClient({ rows, onUpdate: () => { throw new TypeError('fetch failed'); } });
    const before = makeRemoteChannel(deadClient, journalPath);
    before.resultWriteRetryDelaysMs = [60_000, 240_000, 900_000];
    assert.equal(await before.updateCallResult('fenced-restore', 'completed', { ok: true }), 'unknown');
    for (const entry of before.pendingResultRetries.values()) clearTimeout(entry.timer);

    const liveClient = makeClient({ rows, onUpdate: () => ({ error: null, count: 1, status: 204 }) });
    const after = makeRemoteChannel(liveClient, journalPath);
    after.ownershipGuard = async () => false;
    after.flushPendingResultRetries();
    await sleep(200);
    assert.equal(liveClient.calls.filter((call) => call.mode === 'update').length, 0,
      'a non-owner must not PATCH restored results');
    assert.equal(rows[0].status, 'executing');
    assert.equal(readSnapshot(fs.readFileSync(journalPath, 'utf8')).entries.length, 1,
      'fenced entries must stay journaled for the real owner');
  }

  console.log('✅ Remote result-write disambiguation tests passed');
}

runIfMain(import.meta.url, runTests);
