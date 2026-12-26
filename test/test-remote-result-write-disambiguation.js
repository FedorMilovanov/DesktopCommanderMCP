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

import assert from 'node:assert';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { runIfMain } from './helpers/run-if-main.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

const DEVICE_ID = 'device-1';

/**
 * A client whose `mcp_remote_calls` rows live in `state`. `onUpdate` decides
 * what each PATCH returns (or throws); it is given the 1-based attempt number.
 * Every call is recorded so a test can assert exactly what was sent.
 */
function makeClient({ rows = [], onUpdate } = {}) {
  // The rows are the source of truth and are shared with the caller, so a
  // handler that simulates the server committing can mutate them directly.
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
        return Promise.resolve({ data: row ? [{ status: row.status }] : [], error: null }).then(resolve, reject);
      },
    };
    return builder;
  }

  return { from, calls, state };
}

function makeRemoteChannel(client) {
  const rc = new RemoteChannel();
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
    assert.equal(updates[0].filters.status, undefined, 'the first attempt is the ordinary write');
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

  console.log('✅ Remote result-write disambiguation tests passed');
}

runIfMain(import.meta.url, runTests);
