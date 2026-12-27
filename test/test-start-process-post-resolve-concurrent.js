#!/usr/bin/env node

/**
 * Concurrent long-lived children must keep independent output buffers and
 * independently stop start_process wait/state-detection work after resolve.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalManager } from '../dist/terminal-manager.js';

class CountingTerminalManager extends TerminalManager {
  constructor() {
    super();
    this.stateChecks = new Map();
  }

  getProcessState(pid) {
    this.stateChecks.set(pid, (this.stateChecks.get(pid) ?? 0) + 1);
    return super.getProcessState(pid);
  }
}

const tm = new CountingTerminalManager();
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'concurrent-post-resolve-output.js');
const ids = ['A', 'B', 'C', 'D'];
const pids = [];

try {
  const snapshots = new Map();
  const checksAtResolve = new Map();
  const timingAtResolve = new Map();
  const settled = await Promise.allSettled(ids.map(async id => {
    const command = process.platform === 'win32'
      ? `""${process.execPath}" "${fixture}" ${id}"`
      : `"${process.execPath}" "${fixture}" ${id}`;
    const shell = process.platform === 'win32' ? 'cmd.exe' : undefined;
    const result = await tm.executeCommand(command, 2_000, shell, true, 2_000);
    if (result.pid > 0) pids.push(result.pid);
    assert.ok(result.pid > 0, 'each concurrent child should return a PID');
    assert.ok(result.timingInfo, 'each concurrent child should return timing information');
    const snapshot = tm.captureOutputSnapshot(result.pid);
    assert.ok(snapshot, 'each session should have an output snapshot');
    snapshots.set(result.pid, snapshot);
    checksAtResolve.set(result.pid, tm.stateChecks.get(result.pid) ?? 0);
    timingAtResolve.set(result.pid, result.timingInfo.outputEvents?.length ?? 0);
    return result;
  }));
  const failed = settled.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  const started = settled.map(result => result.value);
  const orderedPids = started.map(result => result.pid);
  const observed = new Map(pids.map(pid => [pid, '']));
  const deadline = Date.now() + 5_000;

  while (Date.now() < deadline) {
    for (const pid of pids) {
      observed.set(pid, tm.readOutputSince(pid, snapshots.get(pid))?.output ?? '');
    }

    const allHaveBothStreams = orderedPids.every((pid, i) => {
      const output = observed.get(pid) ?? '';
      return output.includes(`OUT-${ids[i]}`) && output.includes(`ERR-${ids[i]}`);
    });
    if (allHaveBothStreams) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const pid = orderedPids[i];
    const output = observed.get(pid);

    assert.match(output, new RegExp(`OUT-${id}`), `session ${id} should retain its stdout`);
    assert.match(output, new RegExp(`ERR-${id}`), `session ${id} should retain its stderr`);

    for (const otherId of ids.filter(candidate => candidate !== id)) {
      assert.doesNotMatch(output, new RegExp(`OUT-${otherId}`), `session ${id} must not contain session ${otherId} stdout`);
      assert.doesNotMatch(output, new RegExp(`ERR-${otherId}`), `session ${id} must not contain session ${otherId} stderr`);
    }

    assert.equal(started[i].timingInfo.outputEvents?.length ?? 0, timingAtResolve.get(pid),
      `session ${id} must not collect timing events after resolve`);
    assert.equal(
      tm.stateChecks.get(pid) ?? 0,
      checksAtResolve.get(pid),
      `session ${id} must not run process-state detection after resolve`
    );
  }

  console.log('four concurrent post-resolve sessions retained isolated stdout/stderr and stopped wait checks');
} finally {
  await Promise.all(pids.map(pid => tm.forceTerminate(pid).catch(() => {})));
}
