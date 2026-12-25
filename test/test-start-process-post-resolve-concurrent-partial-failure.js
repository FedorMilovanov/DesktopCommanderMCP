#!/usr/bin/env node

/**
 * A real shell-spawn failure in one concurrent start_process call must not
 * affect sibling sessions that successfully spawned and were registered.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalManager } from '../dist/terminal-manager.js';

const tm = new TerminalManager();
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'concurrent-post-resolve-output.js');
const ids = ['A', 'B', 'C'];
const pids = [];
const missingShell = process.platform === 'win32'
  ? path.join(path.parse(process.cwd()).root, 'definitely-missing', 'missing-shell.exe')
  : '/definitely-missing/missing-shell';

try {
  const results = await Promise.all(ids.map(async id => {
    const command = process.platform === 'win32'
      ? `""${process.execPath}" "${fixture}" ${id}"`
      : `"${process.execPath}" "${fixture}" ${id}`;
    const shell = process.platform === 'win32' ? 'cmd.exe' : undefined;
    return tm.executeCommand(command, 2_000, shell, true, 2_000);
  }).concat([
    tm.executeCommand('this command must not run', 2_000, missingShell, true, 2_000)
  ]));

  const successful = results.filter(result => result.pid > 0);
  const failed = results.filter(result => result.pid === -1);

  assert.equal(successful.length, 3, 'all valid sibling processes should start');
  assert.equal(failed.length, 1, 'the invalid shell should return the documented spawn error');
  assert.match(failed[0].output, /Failed to get process ID/);

  for (let i = 0; i < successful.length; i++) {
    const result = successful[i];
    const id = ids[i];
    pids.push(result.pid);
    assert.ok(tm.getSession(result.pid), `session ${id} must be registered`);
    assert.ok(result.output.includes(`> ${id}`), `session ${id} must retain its own initial output`);
  }

  assert.equal(tm.listActiveSessions().filter(session => pids.includes(session.pid)).length, 3);
  console.log('one real spawn failure was isolated; three concurrent sibling sessions remained registered and readable');
} finally {
  const outcomes = await Promise.all(pids.map(pid => tm.forceTerminate(pid)));
  assert.ok(outcomes.every(outcome => outcome === 'terminated' || outcome === 'not_found'));
}

for (const pid of pids) {
  const state = tm.getProcessState(pid);
  assert.ok(state?.isFinished, `session ${pid} must be finished after cleanup`);
}

console.log('concurrent spawn-failure isolation and sibling cleanup passed');
