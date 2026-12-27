#!/usr/bin/env node

/**
 * One remote connector per config profile. The lock is independent of package
 * installation path; a loser must not start a second local MCP or write the
 * shared device row offline. Uses real child processes for the production path.
 */
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { MCPDevice } from '../dist/remote-device/device.js';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { acquireDeviceInstance, getDeviceInstanceLockPath } from '../dist/remote-device/device-instance.js';
import { STARTED, deviceConfigPath, runRemote, startDevice, stopHard, tail, waitFor, writeDeviceConfig } from './helpers/remote-device.js';
import { startRemoteStandIn } from './helpers/remote-stand-in.js';
import { createTempDir, createTestEnv } from './helpers/test-env.js';
import { runIfMain } from './helpers/run-if-main.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
  } finally { clearTimeout(timer); }
}
const configIn = (root) => path.join(root, 'device.json');
const ownerPath = (root) => path.join(getDeviceInstanceLockPath(configIn(root)), 'owner.json');

async function withTemp(fn) {
  const root = createTempDir('dc-instance-test-');
  try { await fn(root); }
  finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

function listeners() {
  return Object.fromEntries(['SIGINT', 'SIGTERM'].map((signal) => [signal, new Set(process.listeners(signal))]));
}

function restoreListeners(before) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    for (const listener of process.listeners(signal)) if (!before[signal].has(listener)) process.removeListener(signal, listener);
  }
}

function fakeDevice(configPath) {
  const before = listeners();
  const device = new MCPDevice();
  device.configPath = configPath;
  const calls = { initialize: 0, tools: 0, offline: 0, unsubscribe: 0, desktopShutdown: 0 };
  device.desktop = {
    ready: true,
    initialize: async () => { calls.initialize++; },
    onDisconnect() {},
    callClientTool: async () => { calls.tools++; return { content: [] }; },
    shutdown: async () => { calls.desktopShutdown++; },
  };
  device.remoteChannel = {
    setOwnershipGuard() {},
    stopHeartbeat() {},
    unsubscribe: async () => { calls.unsubscribe++; },
    setOffline: async () => { calls.offline++; },
  };
  return { device, calls, cleanup: () => restoreListeners(before) };
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
    return true;
  } catch (error) {
    console.error(`❌ ${name}\n   ${error.stack ?? error.message}`);
    return false;
  }
}

async function runTests() {
  const results = [];

  results.push(await test('one lease per canonical profile; release permits a new owner', () => withTemp(async (root) => {
    const first = await acquireDeviceInstance(configIn(root), { watchIntervalMs: 0 });
    assert.equal(first.status, 'acquired');
    assert.equal(await first.lease.isOwner(), true);
    const second = await acquireDeviceInstance(path.join(root, '.', 'device.json'), { watchIntervalMs: 0 });
    assert.equal(second.status, 'busy');
    assert.equal(second.ownerPid, process.pid);
    assert.equal(second.reason, 'running');
    await first.lease.release();
    const third = await acquireDeviceInstance(configIn(root), { watchIntervalMs: 0 });
    assert.equal(third.status, 'acquired');
    await third.lease.release();
  })));

  results.push(await test('dead owner is quarantined and an old lease cannot delete the replacement', () => withTemp(async (root) => {
    const first = await acquireDeviceInstance(configIn(root), { watchIntervalMs: 0 });
    const oldRecord = JSON.parse(await fs.readFile(ownerPath(root), 'utf8'));
    const second = await acquireDeviceInstance(configIn(root), { pidAlive: () => false, watchIntervalMs: 0 });
    assert.equal(second.status, 'acquired');
    assert.equal(await first.lease.isOwner(), false);
    const current = JSON.parse(await fs.readFile(ownerPath(root), 'utf8'));
    assert.notEqual(current.token, oldRecord.token);
    await first.lease.release();
    assert.equal(await second.lease.isOwner(), true, 'old lease release deleted the replacement');
    const quarantines = (await fs.readdir(root)).filter((name) => name.startsWith('runtime-instance.stale-'));
    assert.equal(quarantines.length, 1);
    await second.lease.release();
  })));

  results.push(await test('PID reuse is recovered only when the OS start time positively differs', () => withTemp(async (root) => {
    const lock = getDeviceInstanceLockPath(configIn(root));
    await fs.mkdir(lock, { recursive: true });
    const now = new Date().getTime();
    const owner = { version: 1, token: 'a'.repeat(32), pid: 2_000_000_000, startedAt: now - 120_000, hostname: os.hostname() };
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify(owner));
    const unknown = await acquireDeviceInstance(configIn(root), { now: () => now, pidAlive: () => true, processStartedAt: async () => null, watchIntervalMs: 0 });
    assert.equal(unknown.status, 'busy');
    const reused = await acquireDeviceInstance(configIn(root), { now: () => now, pidAlive: () => true, processStartedAt: async () => owner.startedAt + 10_000, watchIntervalMs: 0 });
    assert.equal(reused.status, 'acquired');
    await reused.lease.release();
  })));

  results.push(await test('unpublished owner metadata is fail-closed until its grace expires', () => withTemp(async (root) => {
    const lock = getDeviceInstanceLockPath(configIn(root));
    await fs.mkdir(lock, { recursive: true });
    const now = new Date().getTime();
    const recent = await acquireDeviceInstance(configIn(root), { now: () => now, unpublishedGraceMs: 5_000, watchIntervalMs: 0 });
    assert.equal(recent.status, 'busy');
    assert.equal(recent.reason, 'initializing');
    const old = new Date(now - 10_000);
    await fs.utimes(lock, old, old);
    const recovered = await acquireDeviceInstance(configIn(root), { now: () => now, unpublishedGraceMs: 5_000, watchIntervalMs: 0 });
    assert.equal(recovered.status, 'acquired');
    await recovered.lease.release();
  })));

  results.push(await test('ownership watch fences a replaced lock without deleting it', () => withTemp(async (root) => {
    let lost = 0;
    const first = await acquireDeviceInstance(configIn(root), { watchIntervalMs: 20, onLost: () => { lost++; } });
    const replacement = { version: 1, token: 'b'.repeat(32), pid: process.pid, startedAt: new Date().getTime(), hostname: os.hostname() };
    await fs.writeFile(ownerPath(root), JSON.stringify(replacement));
    for (let attempt = 0; attempt < 30 && lost === 0; attempt++) await sleep(10);
    assert.equal(lost, 1);
    assert.equal(await first.lease.isOwner(), false);
    await first.lease.release();
    assert.equal(JSON.parse(await fs.readFile(ownerPath(root), 'utf8')).token, replacement.token);
  })));

  results.push(await test('MCPDevice refuses a duplicate before local MCP and never writes offline', () => withTemp(async (root) => {
    const holder = await acquireDeviceInstance(configIn(root), { watchIntervalMs: 0 });
    const { device, calls, cleanup } = fakeDevice(configIn(root));
    try {
      assert.equal(await device.start(), false);
      assert.equal(calls.initialize, 0);
      await device.shutdown();
      assert.equal(calls.offline, 0);
    } finally {
      cleanup();
      await holder.lease.release();
    }
  })));

  results.push(await test('a lost MCPDevice lease stops dispatch and skips shared offline cleanup', () => withTemp(async (root) => {
    const { device, calls, cleanup } = fakeDevice(configIn(root));
    let released = 0;
    let notifications = 0;
    device.onOwnershipLost = () => { notifications++; };
    device.instanceLease = { pid: process.pid, isOwner: async () => false, release: async () => { released++; } };
    device.deviceId = 'shared-device';
    try {
      await device.handleNewToolCall({ claimed: true, new: { id: 'call', device_id: 'shared-device', tool_name: 'start_process', tool_args: {} } });
      await device.handleInstanceLoss();
      assert.equal(calls.tools, 0);
      assert.equal(calls.offline, 0);
      assert.equal(calls.unsubscribe, 1);
      assert.equal(calls.desktopShutdown, 1);
      assert.equal(released, 1);
      assert.equal(notifications, 1);
    } finally { cleanup(); }
  })));

  results.push(await test('RemoteChannel fences registration, pending recovery, claims, heartbeat, and offline writes when ownership is false', async () => {
    const channel = new RemoteChannel();
    let accesses = 0;
    channel.client = { from() { accesses++; throw new Error('unexpected database access'); }, auth: { getSession() { accesses++; throw new Error('unexpected auth access'); } } };
    channel.deviceId = 'shared-device';
    channel.setOwnershipGuard(async () => false);
    await channel.registerDevice({}, 'shared-device', 'host', () => {});
    await channel.recoverPendingCalls();
    await channel.onDoorbell({ call_id: 'call', device_id: 'shared-device' }, 'recovery');
    await channel.updateHeartbeat();
    assert.equal(await channel.setOnlineStatus('shared-device', 'online'), false);
    await channel.setOffline('shared-device');
    assert.equal(accesses, 0);
  }));

  results.push(await test('pending recovery stops before dispatch if ownership is lost during its database query', async () => {
    const channel = new RemoteChannel();
    let checks = 0;
    let queries = 0;
    let dispatches = 0;
    const query = {
      select() { return this; }, eq() { return this; }, gt() { return this; }, order() { return this; },
      async limit() { return { data: [{ id: 'call', device_id: 'shared-device' }], error: null }; },
    };
    channel.client = { from() { queries++; return query; } };
    channel.deviceId = 'shared-device';
    channel.setOwnershipGuard(async () => ++checks === 1);
    channel.onDoorbell = async () => { dispatches++; };
    await channel.recoverPendingCalls('test');
    assert.equal(queries, 1);
    assert.equal(checks, 2);
    assert.equal(dispatches, 0);
  }));

  results.push(await test('RemoteChannel fences result writes and retry re-entry when ownership is false', async () => {
    const channel = new RemoteChannel();
    let accesses = 0;
    channel.client = { from() { accesses++; throw new Error('unexpected database access'); } };
    channel.setOwnershipGuard(async () => false);
    await assert.rejects(channel.updateCallResult('call', 'completed', { content: [] }), { code: 'REMOTE_DEVICE_OWNERSHIP_LOST' });
    await assert.rejects(channel.updateCallResult('call', 'completed', { content: [] }), { code: 'REMOTE_DEVICE_OWNERSHIP_LOST' });
    assert.equal(accesses, 0);
  }));

  results.push(await test('reconnect recovery fences scheduled result retries when present and never touches the database after ownership loss', async () => {
    const channel = new RemoteChannel();
    let owner = true;
    let accesses = 0;
    let attempts = 0;
    let retryError;
    channel.client = { from() { accesses++; throw new Error('unexpected database access'); } };
    channel.deviceId = 'shared-device';
    channel.setOwnershipGuard(async () => owner);
    const original = channel.updateCallResult.bind(channel);
    channel.updateCallResult = async (...args) => {
      attempts++;
      try { return await original(...args); } catch (error) { retryError = error; throw error; }
    };
    // RC #9 supplies these methods; standalone #11 still tests the reconnect
    // guard, while a combined checkout exercises the actual retry entrypoint.
    const hasScheduledRetries = typeof channel.scheduleDelayedResultRetry === 'function' && typeof channel.flushPendingResultRetries === 'function';
    if (hasScheduledRetries) {
      channel.resultWriteRetryDelaysMs = [60_000, 120_000, 180_000];
      channel.scheduleDelayedResultRetry('call', 'completed', { content: [] }, null);
      assert.equal(channel.pendingResultRetries.has('call'), true);
    }
    owner = false;
    const recover = channel.recoverPendingCalls.bind(channel);
    let recoveryPromise;
    channel.recoverPendingCalls = (...args) => { recoveryPromise = recover(...args); return recoveryPromise; };
    if (typeof channel.recoverAfterMqttChange === 'function') {
      channel.recoverAfterMqttChange('after MQTT connected');
      await recoveryPromise;
    } else {
      await channel.recoverPendingCalls('after reconnect');
    }
    if (hasScheduledRetries) {
      await within((async () => { while (!retryError) await sleep(1); })(), 1_000, 'reconnect did not re-enter updateCallResult');
      assert.equal(attempts, 1);
      assert.equal(retryError.code, 'REMOTE_DEVICE_OWNERSHIP_LOST');
      assert.equal(channel.pendingResultRetries.has('call'), false);
    } else {
      assert.equal(attempts, 0);
      await assert.rejects(channel.updateCallResult('call', 'completed', { content: [] }), { code: 'REMOTE_DEVICE_OWNERSHIP_LOST' });
    }
    // #10's periodic path shares recovery; it must not query or claim for a
    // stale owner either. Standalone #11 has no sweep method.
    if (typeof channel.sweepPendingCalls === 'function') {
      channel.channelReady = true;
      await channel.sweepPendingCalls();
      assert.equal(channel.pendingSweepInFlight, false);
    }
    assert.equal(accesses, 0);
  }));

  results.push(await test('a delayed result retry cannot write after ownership loss before its timer fires', async () => {
    const channel = new RemoteChannel();
    let owner = true;
    let accesses = 0;
    let attempts = 0;
    let retryError;
    channel.client = { from() { accesses++; throw new Error('unexpected database access'); } };
    channel.setOwnershipGuard(async () => owner);
    const original = channel.updateCallResult.bind(channel);
    channel.updateCallResult = async (...args) => {
      attempts++;
      try { return await original(...args); } catch (error) { retryError = error; throw error; }
    };
    if (typeof channel.scheduleDelayedResultRetry === 'function') {
      channel.resultWriteRetryDelaysMs = [25, 100, 200];
      channel.scheduleDelayedResultRetry('call', 'completed', { content: [] }, null);
      assert.equal(channel.pendingResultRetries.has('call'), true);
      owner = false;
      await within((async () => { while (!retryError) await sleep(1); })(), 1_000, 'timer did not re-enter updateCallResult');
      assert.equal(attempts, 1);
      assert.equal(retryError.code, 'REMOTE_DEVICE_OWNERSHIP_LOST');
      assert.equal(channel.pendingResultRetries.has('call'), false);
    } else {
      owner = false;
      await assert.rejects(channel.updateCallResult('call', 'completed', { content: [] }), { code: 'REMOTE_DEVICE_OWNERSHIP_LOST' });
    }
    assert.equal(accesses, 0);
  }));

  results.push(await test('a periodic sweep cannot write a queued retry after ownership loss', async () => {
    const channel = new RemoteChannel();
    let owner = true;
    let accesses = 0;
    let attempts = 0;
    let flushes = 0;
    let retryError;
    channel.client = { from() { accesses++; throw new Error('unexpected database access'); } };
    channel.deviceId = 'shared-device';
    channel.channelReady = true;
    channel.setOwnershipGuard(async () => owner);
    const original = channel.updateCallResult.bind(channel);
    channel.updateCallResult = async (...args) => {
      attempts++;
      try { return await original(...args); } catch (error) { retryError = error; throw error; }
    };
    const hasSweep = typeof channel.sweepPendingCalls === 'function';
    const hasRetry = typeof channel.scheduleDelayedResultRetry === 'function' && typeof channel.flushPendingResultRetries === 'function';
    if (hasRetry) {
      const flush = channel.flushPendingResultRetries.bind(channel);
      channel.flushPendingResultRetries = () => { flushes++; return flush(); };
      channel.resultWriteRetryDelaysMs = [60_000, 120_000, 180_000];
      channel.scheduleDelayedResultRetry('call', 'completed', { content: [] }, null);
      assert.equal(channel.pendingResultRetries.has('call'), true);
    }
    owner = false;
    if (hasSweep) await channel.sweepPendingCalls();
    else await channel.recoverPendingCalls('after periodic sweep');
    if (hasRetry) {
      try {
        assert.equal(flushes, 0, 'a periodic sweep must not flush even for a stale owner');
        assert.equal(attempts, 0);
        assert.equal(retryError, undefined);
        assert.equal(channel.pendingResultRetries.has('call'), true);
        assert.equal(channel.pendingResultRetries.get('call').step, 0, 'the retry schedule must remain unchanged');
      } finally {
        const entry = channel.pendingResultRetries.get?.('call');
        if (entry?.timer) clearTimeout(entry.timer);
        channel.pendingResultRetries.delete('call');
      }
    } else {
      assert.equal(attempts, 0);
      await assert.rejects(channel.updateCallResult('call', 'completed', { content: [] }), { code: 'REMOTE_DEVICE_OWNERSHIP_LOST' });
    }
    if (hasSweep) assert.equal(channel.pendingSweepInFlight, false);
    assert.equal(accesses, 0);
  }));

  results.push(await test('ownership loss while an abortable periodic sweep awaits its query prevents dispatch', async () => {
    const channel = new RemoteChannel();
    let owner = true;
    let queries = 0;
    let dispatches = 0;
    let resolveQuery;
    let queryStarted;
    let scanSignal;
    const started = new Promise((resolve) => { queryStarted = resolve; });
    const result = new Promise((resolve) => { resolveQuery = resolve; });
    const query = {
      select() { return this; }, eq() { return this; }, gt() { return this; }, order() { return this; }, limit() { return this; },
      abortSignal(signal) { scanSignal = signal; return this; },
      then(resolve, reject) { queryStarted(); return result.then(resolve, reject); },
    };
    channel.client = { from() { queries++; return query; } };
    channel.deviceId = 'shared-device';
    channel.channelReady = true;
    channel.setOwnershipGuard(async () => owner);
    channel.onDoorbell = async () => { dispatches++; };
    const hasSweep = typeof channel.sweepPendingCalls === 'function';
    const scan = hasSweep ? channel.sweepPendingCalls() : channel.recoverPendingCalls('test');
    await within(started, 1_000, 'pending query did not start');
    owner = false;
    resolveQuery({ data: [{ id: 'call', device_id: 'shared-device' }], error: null });
    await scan;
    assert.equal(queries, 1);
    assert.equal(dispatches, 0);
    if (hasSweep) {
      assert.equal(scanSignal instanceof AbortSignal, true);
      assert.equal(channel.pendingSweepInFlight, false);
    }
  }));

  results.push(await test('SIGNED_OUT remains re-entrant safe while ownership lookup is pending', async () => {
    const channel = new RemoteChannel();
    let checks = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    channel.setOwnershipGuard(async () => { checks++; await gate; return false; });
    const first = channel.handleSignedOut();
    const second = channel.handleSignedOut();
    await second;
    assert.equal(checks, 1);
    release();
    await first;
    assert.equal(checks, 1);
  }));

  results.push(await test('two real device processes: duplicate exits; hard-crash owner is recovered', async () => {
    const standIn = await startRemoteStandIn({ hostedSupabase: true, channel: true });
    const testEnv = createTestEnv();
    const env = { ...testEnv.env, MCP_SERVER_URL: standIn.url };
    const devices = [];
    try {
      writeDeviceConfig(testEnv.home, {
        deviceId: standIn.deviceId,
        session: standIn.login(),
        authContext: { serverOrigin: standIn.url, supabaseUrl: standIn.supabaseUrl ?? standIn.url },
      });
      const first = startDevice(env); devices.push(first);
      assert.equal(await waitFor(first, () => /Device ready \(device/.test(first.output) && STARTED.test(first.output), 60_000), true, tail(first.output));
      const infoBefore = standIn.requests.filter((request) => request.url === '/api/mcp-info').length;
      const second = startDevice(env); devices.push(second);
      await within(second.closed, 10_000, 'duplicate did not exit');
      assert.equal(second.code, 1, tail(second.output));
      assert.match(second.output, new RegExp(`owns this profile \\(PID ${first.child.pid}\\)`));
      assert.doesNotMatch(second.output, /Connecting to Local Desktop Commander MCP|Marking device offline/);
      assert.equal(standIn.requests.filter((request) => request.url === '/api/mcp-info').length, infoBefore, 'duplicate contacted the backend');
      assert.equal(first.exited, false, 'duplicate terminated the owner');

      const cli = await runRemote(env, [], { timeoutMs: 15_000 });
      assert.equal(cli.code, 1, tail(cli.output));
      assert.match(cli.output, /Another Desktop Commander remote instance owns this profile/);
      assert.equal(standIn.requests.filter((request) => request.url === '/api/mcp-info').length, infoBefore, 'duplicate CLI contacted the backend');

      await stopHard(first);
      assert.equal(await fs.stat(getDeviceInstanceLockPath(deviceConfigPath(testEnv.home))).then(() => true, () => false), true, 'hard crash unexpectedly removed the lock');
      const third = startDevice(env); devices.push(third);
      assert.equal(await waitFor(third, () => /Device ready \(device/.test(third.output) && STARTED.test(third.output), 60_000), true, tail(third.output));
      assert.match(third.output, STARTED);
      assert.match(third.output, /Session restored/);
      assert.equal(standIn.deviceFlowRequests, 0);
    } finally {
      for (const device of devices) await stopHard(device);
      await standIn.close();
      testEnv.cleanup();
    }
  }));

  console.log(`\n${results.every(Boolean) ? '✅' : '❌'} remote device single-instance: ${results.filter(Boolean).length}/${results.length} passed`);
  return results.every(Boolean);
}

runIfMain(import.meta.url, runTests);
