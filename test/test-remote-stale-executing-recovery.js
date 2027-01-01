#!/usr/bin/env node

/**
 * Regression tests for startup recovery of expired `executing` remote calls.
 *
 * A device that claimed a call and died before writing its result leaves the row
 * `executing`. Once the hosted `timeout_at` deadline passes, the caller can no
 * longer receive a result, so the restarted device must terminalize the row.
 * The write is a compare-and-set on `status = 'executing'`, so it can never
 * overwrite a result another writer committed first, and it never re-executes
 * the tool.
 */

import assert from 'node:assert';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { runIfMain } from './helpers/run-if-main.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

const DEVICE_ID = 'device-1';
const OTHER_DEVICE_ID = 'device-2';

function makeClient(rows, hooks = {}) {
  const calls = [];
  const now = Date.now();

  function matches(row, filters, ltFilters) {
    for (const [key, value] of Object.entries(filters)) {
      if (row[key] !== value) return false;
    }
    for (const [key, value] of Object.entries(ltFilters)) {
      // PostgreSQL's special timestamptz literal 'now' uses the database clock.
      const serverValue = value === 'now' ? new Date(now).toISOString() : value;
      if (!(row[key] < serverValue)) return false;
    }
    return true;
  }

  function from(table) {
    assert.equal(table, 'mcp_remote_calls');
    let mode = 'select';
    let selectColumns = '*';
    let updatePayload = null;
    let updateOptions = null;
    const filters = {};
    const ltFilters = {};
    let limitValue = null;

    const execute = async () => {
      calls.push({
        mode,
        selectColumns,
        updatePayload,
        updateOptions,
        filters: { ...filters },
        ltFilters: { ...ltFilters },
        limit: limitValue,
      });

      if (mode === 'update') {
        if (hooks.beforeUpdate) hooks.beforeUpdate(updatePayload, filters);
        const matching = rows.filter((row) => matches(row, filters, ltFilters));
        for (const row of matching) Object.assign(row, updatePayload);
        return { data: matching.map((row) => ({ ...row })), error: null, count: matching.length, status: 204 };
      }

      let data = rows.filter((row) => matches(row, filters, ltFilters));
      data = data.sort((a, b) => a.created_at.localeCompare(b.created_at));
      if (limitValue !== null) data = data.slice(0, limitValue);
      data = data.map((row) => ({ ...row }));
      return { data, error: null };
    };

    const builder = {
      select(columns = '*') { selectColumns = columns; return builder; },
      update(payload, options) { mode = 'update'; updatePayload = payload; updateOptions = options; return builder; },
      eq(key, value) { filters[key] = value; return builder; },
      lt(key, value) { ltFilters[key] = value; return builder; },
      order() { return builder; },
      limit(value) { limitValue = value; return builder; },
      abortSignal(signal) { assert.ok(signal instanceof AbortSignal); return builder; },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    return builder;
  }

  return { from, calls };
}

function makeRemoteChannel(rows, hooks) {
  const rc = new RemoteChannel();
  const client = makeClient(rows, hooks);
  rc.client = client;
  rc._user = { id: 'user-1', email: 'tester@example.com' };
  rc.deviceId = DEVICE_ID;
  rc.deviceName = 'test-device';
  rc.channel = { state: 'joined' };
  rc.channelReady = true;
  rc.localExecutorProbe = () => true;
  rc.onToolCall = () => {};
  return { rc, client };
}

const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const executingRow = (id, overrides = {}) => ({
  id,
  user_id: 'user-1',
  device_id: DEVICE_ID,
  status: 'executing',
  tool_name: 'start_process',
  tool_args: { command: 'echo hi' },
  metadata: { execute_via_mqtt: false },
  created_at: iso(-10_000),
  timeout_at: iso(-1_000),
  ...overrides,
});

async function runTests() {
  {
    // The scan is scoped to this device, to `executing`, and to rows whose own
    // deadline has passed. Live and other-device rows are left alone.
    const rows = [
      executingRow('stale-1'),
      executingRow('stale-2', { created_at: iso(-20_000) }),
      executingRow('still-live', { timeout_at: iso(60_000) }),
      executingRow('other-device', { device_id: OTHER_DEVICE_ID }),
      { ...executingRow('completed'), status: 'completed' },
    ];
    const { rc, client } = makeRemoteChannel(rows);

    await rc.recoverStaleExecutingCalls();

    const scan = client.calls.find((call) => call.mode === 'select');
    assert.equal(scan.filters.device_id, DEVICE_ID, 'scan must be scoped to this device');
    assert.equal(scan.filters.status, 'executing', 'scan must only look at executing rows');
    assert.equal(scan.ltFilters.timeout_at, 'now', 'scan must use PostgreSQL time');
    assert.equal(scan.limit, 100, 'scan must be bounded');

    const updates = client.calls.filter((call) => call.mode === 'update');
    assert.deepEqual(updates.map((call) => call.filters.id), ['stale-2', 'stale-1'],
      'expired executing rows are recovered in creation order (oldest first)');
    for (const update of updates) {
      assert.equal(update.filters.status, 'executing', 'the recovery write must be a compare-and-set');
      assert.equal(update.updateOptions?.count, 'exact', 'the recovery write must request an exact count');
      assert.equal(update.updatePayload.status, 'failed');
      assert.equal(typeof update.updatePayload.error_message, 'string');
      assert.equal(update.updatePayload.error_message.includes('restarted'), true,
        'the message must say the device restarted without claiming the tool never ran');
      assert.equal('result' in update.updatePayload, false, 'the recovery write must not invent a result');
    }
    assert.equal(rows.find((row) => row.id === 'stale-1').status, 'failed');
    assert.equal(rows.find((row) => row.id === 'stale-2').status, 'failed');
    assert.equal(rows.find((row) => row.id === 'still-live').status, 'executing',
      'a call still inside its own deadline is in-flight work, not stale');
    assert.equal(rows.find((row) => row.id === 'other-device').status, 'executing',
      'another device\'s call must not be touched');
    assert.equal(rows.find((row) => row.id === 'completed').status, 'completed');
  }

  {
    // A late writer terminalized the row between the scan and the compare-and-set.
    // The CAS must match nothing and the committed result must survive.
    const rows = [executingRow('raced')];
    const { rc } = makeRemoteChannel(rows, {
      beforeUpdate: () => { rows[0].status = 'completed'; },
    });

    await rc.recoverStaleExecutingCalls();

    assert.equal(rows[0].status, 'completed', 'the compare-and-set must not overwrite a terminal row');
  }

  {
    // A scan failure is contained: startup continues and the telemetry path is
    // the only thing that observes it.
    const rc = new RemoteChannel();
    rc.deviceId = DEVICE_ID;
    rc.channel = { state: 'joined' };
    rc.channelReady = true;
    rc.localExecutorProbe = () => true;
    const query = {
      select() { return this; }, eq() { return this; }, lt() { return this; },
      order() { return this; }, limit() { return this; },
      abortSignal() { return Promise.reject(new Error('scan failed')); },
    };
    rc.client = { from: () => query };

    await rc.recoverStaleExecutingCalls();
  }

  {
    // Not reachable / not ready: the recovery must not run at all.
    const rows = [executingRow('stale')];
    const { rc, client } = makeRemoteChannel(rows);
    rc.localExecutorProbe = () => false;
    await rc.recoverStaleExecutingCalls();
    assert.equal(client.calls.length, 0, 'recovery must not run while the executor is not ready');
    assert.equal(rows[0].status, 'executing');
  }

  console.log('✅ Remote stale executing recovery tests passed');
}

runIfMain(import.meta.url, runTests);
