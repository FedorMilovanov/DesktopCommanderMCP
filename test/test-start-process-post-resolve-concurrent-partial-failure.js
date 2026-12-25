#!/usr/bin/env node

/**
 * A partial concurrent startup failure must not leak the sessions that did
 * start successfully. One launch is rejected before spawning; successful
 * launches are retained and all are terminated in the finally path.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalManager } from '../dist/terminal-manager.js';

class FaultInjectingTerminalManager extends TerminalManager {
  constructor() {
    super();
    this.injectedFailure = false;
  }

  async executeCommand(command, ...args) {
    if (command.includes('INJECTED-START-FAILURE')) {
      this.injectedFailure = true;
      throw new Error('injected start failure before spawn');
    }
    return super.executeCommand(command, ...args);
  }
}

const tm = new FaultInjectingTerminalManager();
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'concurrent-post-resolve-output.js');
const ids = ['A', 'B', 'INJECTED-START-FAILURE', 'C'];
const pids = [];

try {
  const settled = await Promise.allSettled(ids.map(async id => {
    const command = `node "${fixture}" ${id}`;
    const shell = process.platform === 'win32' ? 'cmd.exe' : undefined;
    const result = await tm.executeCommand(command, 2_000, shell, true, 2_000);
    if (result.pid > 0) pids.push(result.pid);
    assert.ok(result.pid > 0, 'successful concurrent launch must return a PID');
    return result;
  }));

  assert.equal(tm.injectedFailure, true, 'the deterministic launch failure must be exercised');
  assert.equal(settled.filter(result => result.status === 'fulfilled').length, 3);
  assert.equal(settled.filter(result => result.status === 'rejected').length, 1);
  assert.equal(pids.length, 3, 'all successful sessions must be registered for cleanup');
  assert.match(settled.find(result => result.status === 'rejected').reason.message, /injected start failure/);

  console.log('partial concurrent startup failure was detected; successful sessions were registered for cleanup');
} finally {
  await Promise.all(pids.map(pid => tm.forceTerminate(pid).catch(() => {})));
}

for (const pid of pids) {
  const state = tm.getProcessState(pid);
  assert.ok(state?.isFinished, `session ${pid} must be finished after cleanup`);
}

console.log('partial concurrent startup cleanup passed');
