#!/usr/bin/env node

/**
 * Sustained output after start_process resolves must remain readable while
 * the bounded session buffer evicts old lines. The completed wait must not
 * resume state detection or append to its already-returned timing events.
 *
 * This deliberately crosses the production 50 MiB per-session cap. It is
 * kept separate from the short post-resolve regression so the cost is clear.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalManager, MAX_BUFFERED_OUTPUT_CHARS } from '../dist/terminal-manager.js';

class CountingTerminalManager extends TerminalManager {
  constructor() {
    super();
    this.stateChecks = 0;
  }

  getProcessState(...args) {
    this.stateChecks++;
    return super.getProcessState(...args);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tm = new CountingTerminalManager();
let pid;

try {
  const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'post-resolve-high-volume.js');
  const command = `node "${fixture}"`;
  const shell = process.platform === 'win32' ? 'cmd.exe' : undefined;

  // The child deliberately waits before writing. The initial wait therefore
  // resolves by timeout, independently of prompt detection and pipe timing.
  const started = await tm.executeCommand(command, 150, shell, true, 150);
  pid = started.pid;
  assert.ok(pid > 0, `expected a running child PID, got ${pid}`);
  assert.ok(started.timingInfo, 'collectTiming=true should return timingInfo');

  const checksAtResolve = tm.stateChecks;
  const timingEventsAtResolve = started.timingInfo.outputEvents?.length ?? 0;
  const snapshotAtResolve = tm.captureOutputSnapshot(pid);
  assert.ok(snapshotAtResolve, 'running child should have an output snapshot');

  const deadline = Date.now() + 30_000;
  let tail = null;
  while (Date.now() < deadline) {
    tail = tm.readOutputPaginated(pid, -5, 5);
    if (
      tail
      && (tail.evictedLines ?? 0) > 0
      && tail.lines.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-END'))
    ) break;
    await sleep(50);
  }

  assert.ok(tail, 'session output should remain readable');
  assert.ok((tail.evictedLines ?? 0) > 0, 'the 50 MiB session cap should evict old output');
  assert.ok(
    tail.lines.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-STDERR')),
    'the newest stderr output should remain readable after eviction'
  );
  assert.ok(
    tail.lines.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-END')),
    'the newest output should remain readable after eviction'
  );
  assert.ok(
    tail.totalLines < 60,
    'the retained line count should reflect bounded output rather than the full 52 MiB stream'
  );
  assert.equal(
    MAX_BUFFERED_OUTPUT_CHARS,
    50 * 1024 * 1024,
    'the test must exercise the documented production output cap'
  );

  assert.equal(
    tm.stateChecks,
    checksAtResolve,
    'process-state detection must stay stopped during sustained post-resolve output'
  );
  assert.equal(
    started.timingInfo.outputEvents?.length ?? 0,
    timingEventsAtResolve,
    'returned timing events must remain unchanged during sustained post-resolve output'
  );

  const completionDeadline = Date.now() + 10_000;
  let finalState = tm.getProcessState(pid);
  while (!finalState?.isFinished && Date.now() < completionDeadline) {
    await sleep(50);
    finalState = tm.getProcessState(pid);
  }
  assert.ok(finalState?.isFinished, 'the fixture process should exit naturally after writing its output');

  const completedTail = tm.readOutputPaginated(pid, -10, 10);
  assert.ok(completedTail?.isComplete, 'output must remain readable after natural process completion');
  assert.equal(completedTail.exitCode, 0, 'the fixture process should exit successfully');
  assert.ok(
    completedTail.lines.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-STDERR')),
    'stderr must remain readable after process completion and buffer eviction'
  );

  console.log('post-resolve high-volume output/eviction passed');
} finally {
  if (pid && !tm.getProcessState(pid)?.isFinished) await tm.forceTerminate(pid);
}
