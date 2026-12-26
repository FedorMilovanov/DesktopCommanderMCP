#!/usr/bin/env node

/**
 * Regression tests for missed new_call recovery.
 *
 * Realtime Broadcast is a wake-up signal, not a durable queue. If a device
 * reconnects after missing a doorbell, it must discover still-live pending rows
 * for itself and route them through the same atomic claim path as a doorbell.
 */

import assert from 'node:assert';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { runIfMain } from './helpers/run-if-main.js';
import { matchesClaimRoute } from './helpers/remote-calls-table.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

const DEVICE_ID = 'device-1';
const OTHER_DEVICE_ID = 'device-2';

function makeClient(rows) {
  const calls = [];

  function matches(row, filters, gtFilters) {
    if (!matchesClaimRoute(row, filters)) return false;
    for (const [key, value] of Object.entries(filters)) {
      if (key === 'or' || key === 'metadata->>execute_via_mqtt') continue;
      if (row[key] !== value) return false;
    }
    for (const [key, value] of Object.entries(gtFilters)) {
      // Simulate PostgreSQL's special timestamptz literal 'now', using the
      // database's clock rather than potentially patched device Date.now().
      const serverValue = value === 'now' ? new Date(now).toISOString() : value;
      if (!(row[key] > serverValue)) return false;
    }
    return true;
  }

  function from(table) {
    assert.equal(table, 'mcp_remote_calls');
    let mode = 'select';
    let selectColumns = '*';
    let updatePayload = null;
    const filters = {};
    const gtFilters = {};
    let limitValue = null;

    const execute = async () => {
      calls.push({
        mode,
        selectColumns,
        updatePayload,
        filters: { ...filters },
        gtFilters: { ...gtFilters },
        limit: limitValue,
      });

      if (mode === 'update') {
        const row = rows.find((candidate) => matches(candidate, filters, gtFilters));
        if (!row) return { data: [], error: null };
        Object.assign(row, updatePayload);
        return {
          data: selectColumns === 'id' ? [{ id: row.id }] : [{ ...row }],
          error: null,
        };
      }

      let data = rows.filter((row) => matches(row, filters, gtFilters));
      data = data.sort((a, b) => a.created_at.localeCompare(b.created_at));
      if (limitValue !== null) data = data.slice(0, limitValue);
      if (selectColumns === 'id,device_id') {
        data = data.map(({ id, device_id }) => ({ id, device_id }));
      } else {
        data = data.map((row) => ({ ...row }));
      }
      return { data, error: null };
    };

    const builder = {
      select(columns = '*') {
        selectColumns = columns;
        return builder;
      },
      update(payload) {
        mode = 'update';
        updatePayload = payload;
        return builder;
      },
      eq(key, value) {
        filters[key] = value;
        return builder;
      },
      or(expression) {
        filters.or = expression;
        return builder;
      },
      gt(key, value) {
        gtFilters[key] = value;
        return builder;
      },
      order() {
        return builder;
      },
      limit(value) {
        limitValue = value;
        return builder;
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      },
    };
    return builder;
  }

  return { from, calls };
}

function makeRemoteChannel(rows) {
  const rc = new RemoteChannel();
  const client = makeClient(rows);
  const delivered = [];

  rc.client = client;
  rc._user = { id: 'user-1', email: 'tester@example.com' };
  rc.deviceId = DEVICE_ID;
  rc.deviceName = 'test-device';
  rc.channel = { state: 'joined' };
  rc.channelReady = true;
  rc.localExecutorProbe = () => true;
  rc.onToolCall = (payload) => delivered.push(payload);

  return { rc, client, delivered };
}

const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const baseRow = (id, overrides = {}) => ({
  id,
  user_id: 'user-1',
  device_id: DEVICE_ID,
  status: 'pending',
  tool_name: 'ping',
  tool_args: {},
  metadata: { execute_via_mqtt: false },
  created_at: iso(-5_000),
  timeout_at: iso(60_000),
  ...overrides,
});

let finished = false;
// A test whose awaited promise never settles must fail loudly, not exit 0 silently.
process.on('exit', (code) => {
  if (!finished && code === 0) {
    console.error('❌ pending-recovery test exited before completing');
    process.exit(1);
  }
});

async function runTests() {
  {
    const rows = [
      baseRow('mqtt', { metadata: { execute_via_mqtt: true } }),
      baseRow('broadcast'),
      baseRow('missing-route', { metadata: {} }),
    ];
    const { rc, delivered } = makeRemoteChannel(rows);
    await rc.recoverPendingCalls();
    assert.deepEqual(delivered.map(payload => payload.new.id), ['mqtt', 'broadcast', 'missing-route'],
      'recovery claims eligible calls regardless of transport metadata');
    assert(rows.every(row => row.status === 'executing'));
    rc.mqttReady = true;
    await rc.recoverPendingCalls();
    assert.equal(delivered.length, 3, 'MQTT readiness does not cause already claimed calls to be delivered again');
  }
  {
    const rows = [
      baseRow('live-old', { created_at: iso(-10_000) }),
      baseRow('live-new', { created_at: iso(-1_000) }),
      baseRow('expired', { timeout_at: iso(-1_000) }),
      baseRow('other-device', { device_id: OTHER_DEVICE_ID }),
      baseRow('completed', { status: 'completed' }),
    ];
    const { rc, delivered, client } = makeRemoteChannel(rows);

    await rc.recoverPendingCalls();
    assert.equal(client.calls[0].gtFilters.timeout_at, 'now',
      'recovery scan must filter using PostgreSQL time');

    assert.deepEqual(
      delivered.map((payload) => payload.new.id),
      ['live-old', 'live-new'],
      'only live pending calls for this device should be recovered in creation order',
    );
    assert(delivered.every((payload) => payload.claimed === true), 'recovered rows must be atomically claimed before dispatch');
    assert.equal(rows.find((row) => row.id === 'expired').status, 'pending', 'expired call must not be claimed');
    assert.equal(rows.find((row) => row.id === 'other-device').status, 'pending', 'another device call must not be claimed');
  }

  {
    const rows = [baseRow('expires-before-claim', { metadata: {}, timeout_at: iso(-1) })];
    const { rc, delivered } = makeRemoteChannel(rows);

    await rc.onDoorbell({ call_id: 'expires-before-claim', device_id: DEVICE_ID });

    assert.equal(delivered.length, 0, 'the atomic claim must reject an already-expired call');
    assert.equal(rows[0].status, 'pending');
  }

  // Device time can be far ahead or behind PostgreSQL time. The claim must
  // remain based on the same database-time filter in both cases.
  for (const clockSkewMs of [10 * 60_000, -20 * 60_000]) {
    const rows = [
      baseRow('still-live', { timeout_at: iso(60_000) }),
      baseRow('already-expired', { timeout_at: iso(-60_000) }),
    ];
    const { rc, delivered, client } = makeRemoteChannel(rows);
    const realNow = Date.now;
    try {
      Date.now = () => now + clockSkewMs;
      await rc.onDoorbell({ call_id: 'still-live', device_id: DEVICE_ID });
      await rc.onDoorbell({ call_id: 'already-expired', device_id: DEVICE_ID });
    } finally {
      Date.now = realNow;
    }

    assert.deepEqual(delivered.map((payload) => payload.new.id), ['still-live'],
      'only the unexpired row can be claimed, regardless of client clock skew');
    assert.equal(rows[0].status, 'executing');
    assert.equal(rows[1].status, 'pending');
    const claims = client.calls.filter((call) => call.mode === 'update');
    assert(claims.every((call) => call.gtFilters.timeout_at === 'now'),
      'each atomic claim must use the literal PostgreSQL timestamp now');
  }

  {
    const rc = new RemoteChannel();
    let recoveryCalls = 0;

    rc.client = {};
    rc.deviceId = DEVICE_ID;
    rc.deviceName = 'test-device';
    rc.channel = { state: 'joined' };
    rc.localExecutorProbe = () => true;
    rc.queueStatusWrite = async () => true;
    rc.recoverPendingCalls = async () => { recoveryCalls++; };

    await rc.markChannelReady();

    assert.equal(recoveryCalls, 1, 'a join that becomes ready must trigger one pending-call recovery scan');
  }

  // Periodic sweep: a doorbell missed during a socket gap is recovered while
  // the channel stays joined, without waiting for another reconnect.
  {
    const rows = [baseRow('missed-while-gap')];
    const { rc, delivered, client } = makeRemoteChannel(rows);
    await rc.sweepPendingCalls();
    assert.deepEqual(delivered.map((payload) => payload.new.id), ['missed-while-gap'],
      'periodic sweep must claim a live pending call without a reconnect');
    assert.equal(rows[0].status, 'executing');

    await rc.sweepPendingCalls();
    assert.equal(delivered.length, 1, 'a second sweep must not deliver an already claimed call');
    assert.equal(client.calls.filter((call) => call.mode === 'update').length, 1,
      'the already-claimed call must not be claimed twice');
  }

  {
    const rows = [baseRow('not-ready')];
    const { rc, delivered, client } = makeRemoteChannel(rows);
    rc.channelReady = false;
    await rc.sweepPendingCalls();
    assert.equal(delivered.length, 0, 'sweep must not run while the channel is not ready');
    assert.equal(client.calls.length, 0, 'sweep must not query while the channel is not ready');
    assert.equal(rows[0].status, 'pending');
  }

  {
    const rows = [baseRow('overlap')];
    const { rc, client } = makeRemoteChannel(rows);
    await Promise.all([rc.sweepPendingCalls(), rc.sweepPendingCalls(), rc.sweepPendingCalls()]);
    assert.equal(client.calls.filter((call) => call.mode === 'select').length, 1,
      'overlapping sweep ticks must collapse into one scan');
    assert.equal(rc.pendingSweepInFlight, false, 'the in-flight flag must clear after a scan');
  }

  {
    const rc = new RemoteChannel();
    rc.client = {};
    rc.deviceId = DEVICE_ID;
    rc.startPendingSweep();
    const timer = rc.pendingSweepInterval;
    assert(timer, 'sweep timer must start with the heartbeat');
    rc.startPendingSweep();
    assert.equal(rc.pendingSweepInterval, timer, 'starting the sweep twice must not create a second timer');
    rc.stopPendingSweep();
    assert.equal(rc.pendingSweepInterval, null, 'stopping the sweep must clear the timer');
  }

  // Each stop condition must suppress the sweep, not only the channel gate.
  {
    const rows = [baseRow('gated')];
    const { rc, delivered, client } = makeRemoteChannel(rows);
    const cases = [
      ['shuttingDown', () => { rc.shuttingDown = true; }],
      ['sessionLost', () => { rc.sessionLost = true; }],
      ['handlingSignedOut', () => { rc.handlingSignedOut = true; }],
      ['executor not alive', () => { rc.localExecutorProbe = () => false; }],
    ];
    for (const [label, apply] of cases) {
      rc.shuttingDown = false; rc.sessionLost = false; rc.handlingSignedOut = false;
      rc.localExecutorProbe = () => true;
      apply();
      await rc.sweepPendingCalls();
      assert.equal(client.calls.length, 0, `sweep must not query when ${label}`);
    }
    assert.equal(delivered.length, 0);
    assert.equal(rows[0].status, 'pending');
  }

  // stopHeartbeat is the shutdown path: it must clear the sweep timer too.
  {
    const rc = new RemoteChannel();
    rc.client = {};
    rc.deviceId = DEVICE_ID;
    rc.startPendingSweep();
    assert(rc.pendingSweepInterval, 'precondition: sweep timer running');
    rc.stopHeartbeat();
    assert.equal(rc.pendingSweepInterval, null, 'stopHeartbeat must clear the sweep timer');
  }

  // A hung scan must release the slot so later sweeps still run.
  {
    const rows = [baseRow('after-hang')];
    const { rc, delivered } = makeRemoteChannel(rows);
    const hangChain = new Proxy({}, {
      get: (_t, prop) => (prop === 'then' ? () => {} : () => hangChain),
    });
    rc.client = { from: () => hangChain };
    rc.pendingSweepDeadlineMs = 30;
    const started = Date.now();
    await rc.sweepPendingCalls();
    assert(Date.now() - started < 2000, 'sweep must return at its deadline');
    assert.equal(rc.pendingSweepInFlight, false, 'the slot must be released after a hung scan');

    rc.client = makeClient(rows);
    await rc.sweepPendingCalls();
    assert.deepEqual(delivered.map((payload) => payload.new.id), ['after-hang'],
      'a sweep after a hung scan must still recover pending calls');
  }

  // A sweep racing a doorbell for the same row must deliver it once.
  {
    const rows = [baseRow('raced', { metadata: {} })];
    const { rc, delivered } = makeRemoteChannel(rows);
    await Promise.all([
      rc.sweepPendingCalls(),
      rc.onDoorbell({ call_id: 'raced', device_id: DEVICE_ID }),
    ]);
    assert.equal(delivered.length, 1, 'a call claimed by a racing doorbell must not be delivered twice');
    assert.equal(rows[0].status, 'executing');
  }

  finished = true;
  console.log('✅ Remote pending-call recovery tests passed');
}

runIfMain(import.meta.url, runTests);
