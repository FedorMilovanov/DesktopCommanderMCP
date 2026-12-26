#!/usr/bin/env node

/**
 * Sustained post-resolve output must remain readable across the 50 MiB cap.
 * This also verifies that eviction adjusts a reader's cursor: five MiB are
 * read before the later 48 MiB forces previously read lines out of the buffer.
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
  const command = process.platform === 'win32'
    ? `""${process.execPath}" "${fixture}""`
    : `"${process.execPath}" "${fixture}"`;
  const shell = process.platform === 'win32' ? 'cmd.exe' : undefined;

  const started = await tm.executeCommand(command, 150, shell, true, 150);
  pid = started.pid;
  assert.ok(pid > 0, `expected a running child PID, got ${pid}`);
  assert.ok(started.timingInfo, 'collectTiming=true should return timingInfo');

  const preludeDeadline = Date.now() + 10_000;
  let prelude = null;
  while (Date.now() < preludeDeadline) {
    prelude = tm.readOutputPaginated(pid, -5, 5);
    if (prelude && prelude.lines.filter(line => line.startsWith('PRE-RESOLVE-')).length === 5) break;
    await sleep(50);
  }
  assert.ok(prelude, 'pre-resolve output should be readable');
  assert.equal(
    prelude.lines.filter(line => line.startsWith('PRE-RESOLVE-')).length,
    5,
    'all five pre-resolve lines should arrive before the later stream'
  );

  const initialPage = tm.readOutputPaginated(pid, 0, 10);
  assert.equal(initialPage.readCount, 5, 'the initial page should consume all five pre-resolve lines');
  assert.ok(initialPage.lines[0].startsWith('PRE-RESOLVE-000:'));
  assert.ok(initialPage.lines[4].startsWith('PRE-RESOLVE-004:'));

  const checksAtResolve = tm.stateChecks;
  const timingEventsAtResolve = started.timingInfo.outputEvents?.length ?? 0;
  assert.ok(tm.captureOutputSnapshot(pid), 'running child should have an output snapshot');

  const deadline = Date.now() + 30_000;
  let tail = null;
  while (Date.now() < deadline) {
    tail = tm.readOutputPaginated(pid, -5, 5);
    if (
      tail
      && (tail.evictedLines ?? 0) > 0
      && tail.lines.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-END'))
      && tail.lines.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-STDERR'))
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
    'the newest stdout output should remain readable after eviction'
  );
  assert.ok(tail.totalLines < 60, 'the retained line count should reflect bounded output');
  assert.equal(MAX_BUFFERED_OUTPUT_CHARS, 50 * 1024 * 1024);

  assert.equal(tm.stateChecks, checksAtResolve, 'process-state detection must stay stopped after resolve');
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

  // Eviction removes some of the five lines already read. The cursor must move
  // back by exactly that count, leaving the first unread line at POST-RESOLVE-000.
  assert.ok(
    (tail.evictedLines ?? 0) > 0 && (tail.evictedLines ?? 0) < initialPage.readCount,
    'eviction must remove some, but not all, of the previously read prelude'
  );
  const expectedReadFrom = initialPage.readCount - tail.evictedLines;
  let page = tm.readOutputPaginated(pid, 0, 10);
  assert.equal(page.readFrom, expectedReadFrom, 'the read cursor must be adjusted by the exact number of evicted lines');
  assert.ok(page.lines[0].startsWith('POST-RESOLVE-000:'), 'pagination must resume at the first unread retained line');

  let nextReadFrom = page.readFrom;
  const pagedPrefixes = [];
  while (page) {
    assert.equal(page.readFrom, nextReadFrom, 'pages must be contiguous without skips or duplicates');
    pagedPrefixes.push(...page.lines.map(line => line.slice(0, 80)));
    nextReadFrom += page.readCount;
    if (page.remaining === 0) break;
    page = tm.readOutputPaginated(pid, 0, 10);
  }
  assert.equal(nextReadFrom, completedTail.totalLines, 'pagination should consume every retained line');
  assert.ok(pagedPrefixes.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-END')));
  assert.ok(pagedPrefixes.some(line => line.includes('POST-RESOLVE-HIGH-VOLUME-STDERR')));

  console.log(`post-resolve high-volume/eviction/pagination passed (evicted ${tail.evictedLines} lines)`);
} finally {
  if (pid && !tm.getProcessState(pid)?.isFinished) await tm.forceTerminate(pid);
}
