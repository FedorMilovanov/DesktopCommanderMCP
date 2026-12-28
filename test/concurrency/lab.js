#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { serverTransport } from '../helpers/mcp-server.js';
import { closeClient } from '../helpers/close-client.js';
import { LEVELS, ResourceMonitor, resourcePreloadPath, round, sleep, stats, summarize } from './lab-metrics.js';
import { DEVICE, USER, deferred, makeTable } from './lab-mock.js';

// The parent exercises RemoteChannel/MCPDevice directly; disable their telemetry
// before loading product modules, not only in the child stdio environment.
process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
process.env.DC_FLAG_URL = 'http://127.0.0.1:9/';
const { RemoteChannel } = await import('../../dist/remote-device/remote-channel.js');
const { MCPDevice } = await import('../../dist/remote-device/device.js');
const { DesktopCommanderIntegration } = await import('../../dist/remote-device/desktop-commander-integration.js');

const fixture = fileURLToPath(new URL('./lab-fixture.js', import.meta.url));
const modes = ['stdio', 'remote'];
const scenarios = ['read', 'diagnostics', 'mixed', 'recovery', 'process', 'faults', 'fairness', 'all'];

function shellCommand(args) {
  const quoted = args.map(arg => `"${String(arg).replace(/"/g, '""')}"`).join(' ');
  return process.platform === 'win32' ? `"${quoted}"` : quoted;
}
function command(mode, ...args) { return shellCommand([process.execPath, fixture, mode, ...args]); }
function text(result) { return result?.content?.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') ?? ''; }
function resultError(result) { return result?.isError ? `tool:${text(result).slice(0, 130)}` : null; }
function request(kind, file) {
  if (kind === 'diagnostics') return { name: 'list_sessions', arguments: {} };
  return { name: 'read_file', arguments: { path: file, length: 1 } };
}
function phase(record, key) { if (!Number.isFinite(record[key])) record[key] = performance.now(); }
function withDeadline(promise, ms = 15_000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`lab deadline ${ms}ms`)), ms); })]).finally(() => clearTimeout(timer));
}
function waitUntil(fn, timeout = 8_000) {
  const deadline = performance.now() + timeout;
  return new Promise((resolve, reject) => {
    const tick = () => { if (fn()) resolve(); else if (performance.now() >= deadline) reject(new Error('lab condition timed out')); else setTimeout(tick, 15); };
    tick();
  });
}
function row(id, kind, file, now = Date.now()) {
  return { id, user_id: USER, device_id: DEVICE, status: 'pending', tool_name: request(kind, file).name, tool_args: request(kind, file).arguments, metadata: {}, created_at: new Date(now).toISOString(), timeout_at: new Date(now + 60_000).toISOString() };
}

async function connect(home, file) {
  const resource = path.join(home, 'mcp-resources.json');
  const env = { ...process.env, HOME: home, USERPROFILE: home, DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1', DC_FLAG_URL: 'http://127.0.0.1:9/', DC_REMOTE_DEVICE: 'true', DC_LAB_RESOURCE_FILE: resource };
  const transport = serverTransport({ env, nodeArgs: ['--import', resourcePreloadPath()] });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
  const client = new Client({ name: 'desktop-commander-client', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: 30_000 });
    await client.callTool({ name: 'list_sessions', arguments: {} }, undefined, { timeout: 10_000 });
    if (file) await client.callTool(request('read', file), undefined, { timeout: 10_000 });
    const integration = new DesktopCommanderIntegration();
    integration.mcpClient = client; integration.isReady = true;
    const monitor = new ResourceMonitor({ pid: () => transport.pid, file: resource });
    monitor.start();
    return { client, integration, transport, monitor };
  } catch (error) {
    await closeClient(client);
    if (stderr.trim() && error instanceof Error) error.message += `\nMCP stderr: ${stderr.trim()}`;
    throw error;
  }
}

function channelFor(table, records, integration, { fault, recordEvent = () => {} } = {}) {
  const channel = new RemoteChannel();
  Object.assign(channel, { client: table, _user: { id: USER }, deviceId: DEVICE, channel: { state: 'joined' }, channelReady: true, localExecutorProbe: () => true });
  const device = Object.create(MCPDevice.prototype);
  Object.assign(device, { deviceId: DEVICE, remoteChannel: channel, desktop: integration, seenCallIds: new Set(), hasInstanceOwnership: async () => true, isShuttingDown: false });
  const originalCall = integration.callClientTool.bind(integration);
  integration.callClientTool = async (name, args, metadata) => {
    const id = metadata?.lab_id;
    const record = records.get(id);
    if (record) phase(record, 'execution');
    if (record) record.executionCount = (record.executionCount ?? 0) + 1;
    const result = await originalCall(name, args, metadata);
    if (record) phase(record, 'executed');
    return result;
  };
  const originalWrite = channel.updateCallResult.bind(channel);
  channel.updateCallResult = async (id, ...args) => {
    const record = records.get(id);
    if (record) phase(record, 'persistence');
    const result = await originalWrite(id, ...args);
    if (record) { phase(record, 'persisted'); record.persistenceOutcome = result; }
    return result;
  };
  const handlerPromises = new Map();
  channel.onToolCall = payload => {
    const id = payload.new.id, record = records.get(id);
    if (record) phase(record, 'dispatch');
    recordEvent(id, 'dispatch');
    const handler = device.handleNewToolCall(payload).then(() => {
      if (record) phase(record, 'end');
      recordEvent(id, 'end');
    }).catch(error => { if (record) record.error = String(error.message ?? error); recordEvent(id, 'error'); });
    handlerPromises.set(id, handler);
    return handler;
  };
  return { channel, device, handlerPromises };
}

function addRemote(table, records, { client, round, kind, file, id }) {
  const now = performance.now();
  const data = row(id, kind, file);
  data.metadata.lab_id = id;
  data.metadata.execute_via_mqtt = true;
  table.add(data);
  const record = { client, round, kind, id, enqueued: now, executionCount: 0 };
  records.set(id, record);
  return record;
}

async function runMatrix({ mode, scenario, clients, rounds, claimMs, persistMs, file, home, durationMs, intervalMs, independent }) {
  const connections = [];
  try {
    if (mode === 'stdio' && independent) {
      for (let i = 0; i < clients; i++) { const profile = path.join(home, `client-${i}`); fs.mkdirSync(profile); connections.push(await connect(profile, file)); }
    } else connections.push(await connect(home, file));
  } catch (error) {
    for (const item of connections) { item.monitor.stop(); await closeClient(item.client); }
    throw error;
  }
  const connection = connections[0];
  const records = new Map(), events = [];
  const table = makeTable({ claimMs, persistMs, record: (id, event) => { events.push({ id, event, time: performance.now() }); } });
  const queue = { max: 0, maxPending: 0, maxPendingRows: 0 };
  let queued = 0, pending = 0;
  const remote = channelFor(table, records, connection.integration, { recordEvent: (id, event) => { events.push({ id, event, time: performance.now() }); if (event === 'dispatch') queued--; } });
  try {
    const start = performance.now();
    let completedRounds = 0;
    for (let round = 0; durationMs ? performance.now() - start < durationMs : round < rounds; round++) {
      if (scenario === 'recovery') {
        const ids = [];
        for (let client = 0; client < clients; client++) {
          const id = `r${round}-c${client}`, kind = 'read';
          addRemote(table, records, { client, round, kind, file, id }); ids.push(id); queued++; pending++;
          queue.max = Math.max(queue.max, queued); queue.maxPending = Math.max(queue.maxPending, pending);
        }
        queue.maxPendingRows = Math.max(queue.maxPendingRows, [...table.rows.values()].filter(row => row.status === 'pending').length);
        await withDeadline(remote.channel.recoverPendingCalls('lab recovery'));
        await withDeadline(Promise.all(ids.map(id => remote.handlerPromises.get(id) ?? waitUntil(() => remote.handlerPromises.has(id)).then(() => remote.handlerPromises.get(id)))));
        queued = 0; pending -= ids.length; completedRounds++;
        if (intervalMs && (durationMs || round < rounds - 1)) await sleep(intervalMs);
        continue;
      }
      const group = Array.from({ length: clients }, (_, client) => {
        const kind = scenario === 'diagnostics' ? 'diagnostics' : scenario === 'mixed' && (client + round) % 4 === 0 ? 'diagnostics' : 'read';
        const id = `r${round}-c${client}`;
        const record = mode === 'remote' ? addRemote(table, records, { client, round, kind, file, id }) : { client, round, kind, id, enqueued: performance.now(), executionCount: 0 };
        if (mode === 'stdio') records.set(id, record);
        queued++; pending++; queue.max = Math.max(queue.max, queued); queue.maxPending = Math.max(queue.maxPending, pending);
        return (async () => {
          try {
            if (mode === 'remote') {
              await withDeadline(remote.channel.onDoorbell({ call_id: id, device_id: DEVICE, user_id: USER }, 'mqtt'));
              const handler = remote.handlerPromises.get(id);
              if (!handler) throw new Error('no dispatch');
              await withDeadline(handler);
            } else {
              phase(record, 'dispatch'); queued--; phase(record, 'execution'); record.executionCount++;
              const result = await (connections[client] ?? connection).client.callTool(request(kind, file), undefined, { timeout: 10_000 });
              phase(record, 'executed'); phase(record, 'end');
              const error = resultError(result);
              if (error) throw new Error(error);
            }
          } catch (error) { record.error = String(error.message ?? error); phase(record, 'end'); }
          finally { if (!Number.isFinite(record.dispatch)) queued--; pending--; }
        })();
      });
      if (mode === 'remote') queue.maxPendingRows = Math.max(queue.maxPendingRows, [...table.rows.values()].filter(row => row.status === 'pending').length);
      await Promise.all(group);
      completedRounds++;
      if (intervalMs && (durationMs || round < rounds - 1)) await sleep(intervalMs);
    }
    const wall = performance.now() - start;
    const independentResources = independent ? connections.map(item => item.monitor.summary()) : null;
    const summary = summarize([...records.values()], wall, independentResources?.[0] ?? connection.monitor.summary(), queue, { mode, scenario, clients, rounds: completedRounds, claimMs, persistMs, durationMs, intervalMs, independent: !!independent, independentResources, db: mode === 'remote' ? table.stats() : null });
    return { summary, records: [...records.values()], events };
  } finally {
    for (const item of connections) { item.monitor.stop(); await closeClient(item.client); }
  }
}

async function processCases({ client, file }) {
  const result = {};
  const pids = [];
  const start = async (mode, ...args) => {
    const value = await client.callTool({ name: 'start_process', arguments: { command: command(mode, ...args), timeout_ms: 150, shell: process.platform === 'win32' ? 'cmd.exe' : undefined } }, undefined, { timeout: 10_000 });
    const pid = Number(text(value).match(/PID (-?\d+)/)?.[1]);
    if (pid > 0) pids.push(pid);
    return { value, pid };
  };
  const read = (pid) => client.callTool({ name: 'read_process_output', arguments: { pid, timeout_ms: 2_000 } }, undefined, { timeout: 10_000 });
  const diagnostic = () => client.callTool({ name: 'list_sessions', arguments: {} }, undefined, { timeout: 10_000 });
  try {
    const long = await start('hold', '950');
    const diagnosticStart = performance.now();
    const independent = await Promise.all([diagnostic(), client.callTool(request('read', file), undefined, { timeout: 10_000 })]);
    result.longVsDiagnostics = { longPid: long.pid, independentMs: round(performance.now() - diagnosticStart), independentSucceeded: independent.every(value => !value.isError), longRunning: /running|waiting/i.test(text(long.value)) };
    await sleep(1_050);
    const completed = await read(long.pid);
    result.completedRead = { pid: long.pid, output: text(completed).includes('DONE-'), isError: !!completed.isError };
    const hung = await start('hold', '10000');
    const independentAfterHung = await diagnostic();
    result.hungVsIndependent = { pid: hung.pid, independentSucceeded: !independentAfterHung.isError };
    const terminated = await client.callTool({ name: 'force_terminate', arguments: { pid: hung.pid } }, undefined, { timeout: 10_000 });
    result.hungTermination = { pid: hung.pid, isError: !!terminated.isError, terminated: /Successfully initiated termination/.test(text(terminated)), answer: text(terminated).slice(0, 200) };
    const markerFile = path.join(path.dirname(file), 'marker.txt');
    const marker = await start('marker', 'once', markerFile, '800');
    const listed = await diagnostic();
    await waitUntil(() => fs.existsSync(markerFile), 5_000);
    const markerRead = await read(marker.pid);
    result.lostStartAcknowledgement = { pid: marker.pid, recoveredInSessions: text(listed).includes(`PID: ${marker.pid}`), markerCount: fs.readFileSync(markerFile, 'utf8').trim().split('\n').length, output: text(markerRead).includes('MARKER-once') };
    const testFile = fileURLToPath(new URL('./lab-long-test.js', import.meta.url));
    const testCommand = await client.callTool({ name: 'start_process', arguments: { command: shellCommand([process.execPath, '--test', testFile]), timeout_ms: 150, shell: process.platform === 'win32' ? 'cmd.exe' : undefined } }, undefined, { timeout: 10_000 });
    const testPid = Number(text(testCommand).match(/PID (-?\d+)/)?.[1]); if (testPid > 0) pids.push(testPid);
    const testStatus = await diagnostic();
    result.longTestsVsStatus = { pid: testPid, statusSucceeded: !testStatus.isError, listed: text(testStatus).includes(`PID: ${testPid}`) };
    const out = await start('output', '1048576');
    const small = await client.callTool(request('read', file), undefined, { timeout: 10_000 });
    const bigRead = await read(out.pid);
    result.stdoutVsSmall = { pid: out.pid, smallSucceeded: !small.isError, outputLength: text(bigRead).length, completed: /OUTPUT-DONE|completed|finished/i.test(text(bigRead)) };
    const cloneDir = path.join(path.dirname(file), 'clone-source');
    const cloneTarget = path.join(path.dirname(file), 'clone-target');
    fs.mkdirSync(cloneDir);
    const git = (args, cwd = cloneDir) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr || String(r.error)); };
    git(['init', '--quiet']); fs.writeFileSync(path.join(cloneDir, 'fixture.txt'), 'isolated clone fixture\n'); git(['add', 'fixture.txt']); git(['-c', 'user.name=Lab', '-c', 'user.email=lab@example.invalid', 'commit', '--quiet', '-m', 'fixture']);
    const clone = await client.callTool({ name: 'start_process', arguments: { command: shellCommand(['git', 'clone', '--quiet', '--no-hardlinks', cloneDir, cloneTarget]), timeout_ms: 150, shell: process.platform === 'win32' ? 'cmd.exe' : undefined } }, undefined, { timeout: 10_000 });
    const clonePid = Number(text(clone).match(/PID (-?\d+)/)?.[1]); if (clonePid > 0) pids.push(clonePid);
    const cloneRead = await client.callTool(request('read', file), undefined, { timeout: 10_000 });
    if (clonePid > 0) await waitUntil(() => fs.existsSync(path.join(cloneTarget, 'fixture.txt')), 8_000);
    result.gitCloneVsRead = { pid: clonePid, independentSucceeded: !cloneRead.isError, cloned: fs.existsSync(path.join(cloneTarget, 'fixture.txt')) };
    const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const probe = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'Write-Output LAB-POWERSHELL'], { encoding: 'utf8', timeout: 3_000 });
    if (probe.status === 0) {
      const ps = await client.callTool({ name: 'start_process', arguments: { command: process.platform === 'win32' ? 'Start-Sleep -Seconds 1; Write-Output LAB-PS-DONE' : 'Start-Sleep -Seconds 1; Write-Output LAB-PS-DONE', timeout_ms: 150, shell: powershell } }, undefined, { timeout: 10_000 });
      const psPid = Number(text(ps).match(/PID (-?\d+)/)?.[1]); if (psPid > 0) pids.push(psPid);
      const diagnosticStart = performance.now();
      const psIndependent = await diagnostic();
      result.powershellVsDiagnostics = { pid: psPid, independentSucceeded: !psIndependent.isError, independentMs: round(performance.now() - diagnosticStart) };
      if (psPid > 0) await sleep(1_100);
    } else result.powershellVsDiagnostics = { skipped: `PowerShell unavailable: ${probe.error?.code ?? probe.status}` };
  } finally {
    for (const pid of pids) { try { await client.callTool({ name: 'force_terminate', arguments: { pid } }, undefined, { timeout: 10_000 }); } catch {} }
  }
  result.passed = !!(result.longVsDiagnostics?.independentSucceeded && result.longVsDiagnostics.longRunning && result.completedRead?.output && result.hungVsIndependent?.independentSucceeded && result.hungTermination?.terminated && result.lostStartAcknowledgement?.recoveredInSessions && result.lostStartAcknowledgement.markerCount === 1 && result.longTestsVsStatus?.statusSucceeded && result.stdoutVsSmall?.smallSucceeded && result.stdoutVsSmall.completed && result.gitCloneVsRead?.cloned && result.gitCloneVsRead.independentSucceeded);
  return result;
}

async function faults({ connection, file, rounds = 1 }) {
  const records = new Map(), events = [], faults = {};
  const table = makeTable({ claimMs: 0, persistMs: 0, faults, record: (id, event) => events.push({ id, event, time: performance.now() }) });
  const { channel, handlerPromises } = channelFor(table, records, connection.integration, { recordEvent: (id, event) => events.push({ id, event, time: performance.now() }) });
  const submit = (id, kind = 'read') => {
    const data = addRemote(table, records, { client: 0, round: 0, kind, file, id });
    const call = channel.onDoorbell({ call_id: id, device_id: DEVICE, user_id: USER }, 'mqtt');
    return { data, call };
  };
  const stalled = deferred(); faults.stalled = { type: 'stall', gate: stalled };
  const one = submit('stalled'); await one.call; await waitUntil(() => events.some(event => event.id === 'stalled' && event.event === 'stall-after'));
  const other = submit('independent', 'diagnostics'); await other.call; await handlerPromises.get('independent');
  const independentBeforeRelease = table.get('independent').status === 'completed' && table.get('stalled').status === 'completed';
  stalled.resolve(); await handlerPromises.get('stalled');
  faults['lost-ack'] = { type: 'lost-ack' };
  const lost = submit('lost-ack'); await lost.call; await handlerPromises.get('lost-ack');
  const lostRecord = records.get('lost-ack');
  const clientGate = deferred(); faults['client-loss'] = { type: 'client-loss', gate: clientGate };
  const disconnected = submit('client-loss'); await disconnected.call;
  await waitUntil(() => records.get('client-loss').persistence !== undefined);
  const noDelivery = submit('other-agent', 'diagnostics'); await noDelivery.call; await handlerPromises.get('other-agent');
  clientGate.resolve(); await handlerPromises.get('client-loss');
  const duplicate = await channel.onDoorbell({ call_id: 'lost-ack', device_id: DEVICE, user_id: USER }, 'mqtt');
  const claimGate = deferred(); faults['claim-stall'] = { type: 'claim-stall', gate: claimGate };
  const stalledClaim = submit('claim-stall'); await waitUntil(() => events.some(event => event.id === 'claim-stall' && event.event === 'claim-stall'));
  const claimIndependent = submit('claim-independent', 'diagnostics'); await claimIndependent.call; await handlerPromises.get('claim-independent');
  const directClaimIndependent = table.get('claim-independent').status === 'completed' && !handlerPromises.has('claim-stall');
  claimGate.resolve(); await stalledClaim.call; await handlerPromises.get('claim-stall');
  const recoveryGate = deferred(); faults['recovery-stall'] = { type: 'claim-stall', gate: recoveryGate };
  addRemote(table, records, { client: 0, round: 0, kind: 'read', file, id: 'recovery-stall' });
  addRemote(table, records, { client: 1, round: 0, kind: 'read', file, id: 'recovery-follow' });
  const recovery = channel.recoverPendingCalls('lab stalled recovery');
  await waitUntil(() => events.some(event => event.id === 'recovery-stall' && event.event === 'claim-stall'));
  const recoveryBlocked = !handlerPromises.has('recovery-follow');
  recoveryGate.resolve(); await recovery; await Promise.all([handlerPromises.get('recovery-stall'), handlerPromises.get('recovery-follow')]);
  const reconnectIds = [];
  for (let i = 0; i < 10; i++) { const id = `reconnect-${i}`; addRemote(table, records, { client: i, round: 0, kind: 'read', file, id }); reconnectIds.push(id); }
  await Promise.all([channel.recoverPendingCalls('lab reconnect A'), channel.recoverPendingCalls('lab reconnect B'), channel.recoverPendingCalls('lab reconnect C')]);
  await Promise.all(reconnectIds.map(id => handlerPromises.get(id) ?? waitUntil(() => handlerPromises.has(id)).then(() => handlerPromises.get(id))));
  const reconnect = { calls: reconnectIds.length, completed: reconnectIds.filter(id => table.get(id).status === 'completed').length, executionCounts: reconnectIds.map(id => records.get(id).executionCount), claimRequests: table.requests.filter(request => request.kind === 'claim' && request.id.startsWith('reconnect')).length };
  const lostAck = { executionCount: lostRecord.executionCount, persistence: lostRecord.persistenceOutcome, db: table.get('lost-ack').status, ackLost: events.some(event => event.id === 'lost-ack' && event.event === 'ack-lost') };
  const singleClientLoss = { ownCompleted: table.get('client-loss').status === 'completed', otherCompleted: table.get('other-agent').status === 'completed', ownExecutionCount: records.get('client-loss').executionCount };
  const passed = independentBeforeRelease && records.get('stalled').persistenceOutcome === 'confirmed' && lostAck.executionCount === 1 && lostAck.persistence === 'confirmed' && lostAck.db === 'completed' && singleClientLoss.ownCompleted && singleClientLoss.otherCompleted && singleClientLoss.ownExecutionCount === 1 && directClaimIndependent && recoveryBlocked && reconnect.completed === reconnect.calls && reconnect.executionCounts.every(count => count === 1);
  return { passed, independentBeforeRelease, stalledPersistence: records.get('stalled').persistenceOutcome, lostAck, singleClientLoss, claimStall: { directIndependentCompleted: directClaimIndependent, recoveryFollowerBlockedUntilRelease: recoveryBlocked }, simultaneousReconnects: reconnect, duplicateAfterCompletion: { executionCount: lostRecord.executionCount, returned: duplicate === undefined }, db: table.stats(), resources: connection.monitor.summary() };
}

async function fairnessCase({ connection, file }) {
  const records = new Map(), events = [];
  const table = makeTable({ claimMs: 0, record: (id, event) => events.push({ id, event, time: performance.now() }) });
  const { channel, handlerPromises } = channelFor(table, records, connection.integration, { recordEvent: (id, event) => events.push({ id, event, time: performance.now() }) });
  const specs = [];
  for (let i = 0; i < 100; i++) specs.push({ client: 0, id: `noisy-${i}` });
  for (let client = 1; client <= 5; client++) for (let i = 0; i < 3; i++) specs.push({ client, id: `quiet-${client}-${i}` });
  const pending = [];
  for (const spec of specs) {
    addRemote(table, records, { client: spec.client, round: 0, kind: 'read', file, id: spec.id });
    pending.push(channel.onDoorbell({ call_id: spec.id, device_id: DEVICE, user_id: USER }, 'mqtt'));
  }
  await Promise.all(pending);
  await Promise.all(specs.map(spec => handlerPromises.get(spec.id)));
  const quiet = [...records.values()].filter(record => record.client !== 0);
  const noisy = [...records.values()].filter(record => record.client === 0);
  const quietLatency = stats(quiet.map(record => record.end - record.enqueued));
  const noisyLatency = stats(noisy.map(record => record.end - record.enqueued));
  const completion = specs.every(spec => table.get(spec.id).status === 'completed');
  return { passed: completion && quiet.length === 15 && noisy.length === 100, noisyRequests: noisy.length, quietRequests: quiet.length, quietLatencyMs: quietLatency, noisyLatencyMs: noisyLatency, quietP95ToNoisyP95: noisyLatency.p95 ? round(quietLatency.p95 / noisyLatency.p95) : null, completed: completion, db: table.stats(), resources: connection.monitor.summary() };
}

function quietLogs() {
  const saved = { log: console.log, debug: console.debug, warn: console.warn, error: console.error };
  for (const key of Object.keys(saved)) console[key] = () => {};
  return () => Object.assign(console, saved);
}

export async function run(options = {}) {
  const clients = options.clients ?? (options.durationMs || options.independent ? [2] : LEVELS), rounds = options.rounds ?? 3, modesToRun = options.modes ?? modes, scenariosToRun = options.scenarios ?? ['read'];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-concurrency-lab-'));
  const file = path.join(root, 'small.txt'); fs.writeFileSync(file, 'isolated concurrency fixture\n');
  const restore = options.verbose ? () => {} : quietLogs();
  const output = { schema: 1, startedAt: new Date().toISOString(), platform: process.platform, node: process.version, arch: process.arch, clients, rounds, claimMs: options.claimMs ?? 0, persistMs: options.persistMs ?? 0, durationMs: options.durationMs ?? null, intervalMs: options.intervalMs ?? (options.durationMs ? 1000 : 0), independent: !!options.independent, matrix: [], process: null, faults: null, fairness: null };
  try {
    for (const mode of modesToRun) for (const scenario of scenariosToRun) {
      if (scenario === 'process' || scenario === 'faults' || scenario === 'fairness') continue;
      if (scenario === 'recovery' && mode !== 'remote') continue;
      for (const level of clients) {
        const home = path.join(root, `${mode}-${scenario}-${level}`); fs.mkdirSync(home);
        const result = await runMatrix({ mode, scenario, clients: level, rounds, claimMs: options.claimMs ?? 0, persistMs: options.persistMs ?? 0, file, home, durationMs: options.durationMs, intervalMs: options.intervalMs ?? (options.durationMs ? 1000 : 0), independent: options.independent });
        output.matrix.push(result);
      }
    }
    if (scenariosToRun.includes('process')) {
      const home = path.join(root, 'process'); fs.mkdirSync(home);
      const connection = await connect(home, file);
      try { output.process = await processCases({ client: connection.client, file }); output.process.resources = connection.monitor.summary(); }
      finally { connection.monitor.stop(); await closeClient(connection.client); }
    }
    if (scenariosToRun.includes('faults')) {
      const home = path.join(root, 'faults'); fs.mkdirSync(home);
      const connection = await connect(home, file);
      try { output.faults = await faults({ connection, file, rounds }); }
      finally { connection.monitor.stop(); await closeClient(connection.client); }
    }
    if (scenariosToRun.includes('fairness')) {
      const home = path.join(root, 'fairness'); fs.mkdirSync(home);
      const connection = await connect(home, file);
      try { output.fairness = await fairnessCase({ connection, file }); }
      finally { connection.monitor.stop(); await closeClient(connection.client); }
    }
    output.finishedAt = new Date().toISOString();
    return output;
  } finally { restore(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

function parse(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i], value = argv[i + 1];
    if (key === '--help') return { help: true };
    if (key === '--verbose') { options.verbose = true; continue; }
    if (key === '--independent') { options.independent = true; continue; }
    if (key === '--clients') options.clients = value.split(',').map(Number);
    else if (key === '--rounds') options.rounds = Number(value);
    else if (key === '--claim-ms') options.claimMs = Number(value);
    else if (key === '--persist-ms') options.persistMs = Number(value);
    else if (key === '--duration') { const match = /^(\d+)(ms|s|m|h)$/.exec(value); if (!match) throw new Error('--duration must be e.g. 15m, 60m, 4h or 24h'); options.durationMs = Number(match[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 })[match[2]]; }
    else if (key === '--interval-ms') options.intervalMs = Number(value);
    else if (key === '--mode') options.modes = value.split(',');
    else if (key === '--scenario') options.scenarios = value === 'all' ? scenarios.filter(name => name !== 'all') : value.split(',');
    else if (key === '--out') options.out = value;
    else throw new Error(`unknown option ${key}`);
    i++;
  }
  if (options.clients && (!options.clients.length || options.clients.some(n => !Number.isInteger(n) || n < 1 || n > 100))) throw new Error('--clients must be 1..100 integers');
  if (options.rounds !== undefined && (!Number.isInteger(options.rounds) || options.rounds < 1 || options.rounds > 1000)) throw new Error('--rounds must be 1..1000');
  if (options.modes?.some(mode => !modes.includes(mode))) throw new Error(`--mode must be ${modes.join(',')}`);
  if (options.scenarios?.some(scenario => !scenarios.includes(scenario))) throw new Error(`--scenario must be ${scenarios.join(',')}`);
  if ([options.claimMs, options.persistMs, options.intervalMs].some(value => value !== undefined && (!Number.isFinite(value) || value < 0 || value > 60_000))) throw new Error('delay must be 0..60000 ms');
  if (options.durationMs !== undefined && (options.durationMs < 1 || options.durationMs > 24 * 3_600_000 || (options.clients ?? [2]).some(n => n > 10))) throw new Error('--duration is 1ms..24h and supports up to 10 clients to bound evidence size');
  if (options.independent && ((options.modes ?? modes).some(mode => mode !== 'stdio') || (options.clients ?? [2]).some(n => n > 10))) throw new Error('--independent supports stdio and at most 10 isolated MCP processes; use --mode stdio');
  return options;
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.help) { process.stdout.write('Usage: node test/concurrency/lab.js [--mode stdio,remote] [--scenario read,diagnostics,mixed,recovery,process,faults,fairness,all] [--clients 1,2,5,10,20,50,100] [--rounds 3] [--claim-ms 0] [--persist-ms 0] [--duration 15m] [--interval-ms 1000] [--independent] [--out path] [--verbose]\n'); return; }
  const output = await run(options);
  if (options.out) { fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true }); fs.writeFileSync(options.out, `${JSON.stringify(output, null, 2)}\n`); }
  for (const entry of output.matrix) { const s = entry.summary; process.stdout.write(`${s.mode.padEnd(6)} ${s.scenario.padEnd(11)} n=${String(s.clients).padStart(3)} requests=${s.requests} errors=${Object.keys(s.errors).length} p50=${s.latencyMs.endToEnd.p50} p95=${s.latencyMs.endToEnd.p95} p99=${s.latencyMs.endToEnd.p99} max=${s.latencyMs.endToEnd.max} throughput=${s.throughputPerSecond}/s queue=${s.queue.max}\n`); }
  if (output.process) process.stdout.write(`PROCESS ${JSON.stringify(output.process)}\n`);
  if (output.faults) process.stdout.write(`FAULTS ${JSON.stringify(output.faults)}\n`);
  if (output.fairness) process.stdout.write(`FAIRNESS ${JSON.stringify(output.fairness)}\n`);
  if (output.matrix.some(entry => Object.keys(entry.summary.errors).length) || output.process?.passed === false || output.faults?.passed === false || output.fairness?.passed === false) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
