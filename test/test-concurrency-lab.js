import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { jain, percentile, procSnapshot, resourcePreloadPath, stats } from './concurrency/lab-metrics.js';
import { DEVICE, deferred, makeTable } from './concurrency/lab-mock.js';
import { run } from './concurrency/lab.js';

const base = id => ({ id, device_id: DEVICE, status: 'pending', metadata: { execute_via_mqtt: true } });

test('nearest-rank percentiles and fairness are deterministic', () => {
  assert.deepEqual(stats([1, 2, 3, 4]), { count: 4, p50: 2, p95: 4, p99: 4, max: 4 });
  assert.equal(percentile([], 95), null);
  assert.equal(jain([3, 3, 3]), 1);
  assert.equal(jain([0, 0, 3]), 0.333);
  assert.equal(new URL(resourcePreloadPath()).protocol, 'file:');
  if (process.platform === 'linux') assert.ok(procSnapshot(process.pid).rss > 0);
});

test('fake PostgREST claim is atomic, route-aware and records a lost acknowledgement', async () => {
  const faults = { a: { type: 'lost-ack' } };
  const table = makeTable({ faults }); table.add(base('a'));
  const claim = () => table.from('mcp_remote_calls').update({ status: 'executing' }).eq('id', 'a').eq('device_id', DEVICE).eq('status', 'pending').eq('metadata->>execute_via_mqtt', 'true').select('*');
  const [one, two] = await Promise.all([claim(), claim()]);
  assert.equal(one.data.length + two.data.length, 1);
  await assert.rejects(async () => await table.from('mcp_remote_calls').update({ status: 'completed', result: {} }, { count: 'exact' }).eq('id', 'a'), /acknowledgement/);
  const result = await table.from('mcp_remote_calls').select('status').eq('id', 'a');
  assert.equal(result.data[0].status, 'completed');
  assert.equal(table.stats().claimRequests, 2);
});

test('a held result response does not block another result write', async () => {
  const gate = deferred();
  const table = makeTable({ faults: { a: { type: 'stall', gate } } });
  table.add({ ...base('a'), status: 'executing' }); table.add({ ...base('b'), status: 'executing' });
  let aDone = false;
  const a = table.from('mcp_remote_calls').update({ status: 'completed' }, { count: 'exact' }).eq('id', 'a').then(() => { aDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  await table.from('mcp_remote_calls').update({ status: 'completed' }, { count: 'exact' }).eq('id', 'b');
  assert.equal(aDone, false);
  assert.equal(table.get('b').status, 'completed');
  gate.resolve(); await a;
  assert.equal(table.get('a').status, 'completed');
});

test('evidence packager preserves gzip hashes and omits missing runs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-packager-'));
  try {
    const input = path.join(root, 'input'), output = path.join(root, 'output');
    fs.mkdirSync(input);
    const source = path.join(input, 'dc-concurrency-matrix.json');
    const raw = Buffer.from(JSON.stringify({ startedAt: 'test', matrix: [] }));
    fs.writeFileSync(source, raw);
    fs.writeFileSync(path.join(input, 'dc-concurrency-build.log'), 'build log\n');
    fs.writeFileSync(path.join(input, 'dc-concurrency-full-tests.log'), 'full suite\n');
    fs.mkdirSync(path.join(input, 'dc-concurrency-full-reports'));
    fs.writeFileSync(path.join(input, 'dc-concurrency-full-reports', 'results.json'), JSON.stringify({ node: 'test', platform: 'linux', summary: { files: 1, passed: 1, failed: 0, skippedChecks: 1 }, files: [{ file: 'test.js', skipped: ['reason'] }] }));
    fs.writeFileSync(path.join(input, 'dc-concurrency-windows.json'), JSON.stringify({ timestampUtc: 'test', os: 'Windows' }));
    fs.writeFileSync(path.join(input, 'dc-concurrency-windows-result.json'), JSON.stringify({ issue: 1, signatureValid: true, exitCode: 0 }));
    const script = fileURLToPath(new URL('./concurrency/package-evidence.js', import.meta.url));
    const invoke = () => { const child = spawnSync(process.execPath, [script, '--input', input, '--out', output], { encoding: 'utf8' }); assert.equal(child.status, 0, child.stderr); };
    invoke();
    const summary = JSON.parse(fs.readFileSync(path.join(output, 'summary.json')));
    const archive = fs.readFileSync(path.join(output, 'matrix.json.gz'));
    const hash = data => createHash('sha256').update(data).digest('hex');
    assert.deepEqual(gunzipSync(archive), raw);
    assert.equal(summary.runs.matrix.rawSha256, hash(raw));
    assert.equal(summary.runs.matrix.gzipSha256, hash(archive));
    assert.equal(summary.extras.windows.bridge.signatureValid, true);
    assert.equal(summary.extras['full-report'].summary.passed, 1);
    assert.deepEqual(summary.extras['full-report'].skipped, [{ file: 'test.js', reason: 'reason' }]);
    assert.ok(fs.existsSync(path.join(output, 'build.log.gz')));
    assert.ok(fs.existsSync(path.join(output, 'full-tests.log.gz')));
    fs.unlinkSync(source);
    invoke();
    assert.equal(fs.existsSync(path.join(output, 'matrix.json.gz')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'summary.json'))).runs, {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('real stdio and remote claim/device/persistence smoke at 1 and 2 logical clients', async () => {
  const output = await run({ modes: ['stdio', 'remote'], scenarios: ['read'], clients: [1, 2], rounds: 1 });
  assert.equal(output.matrix.length, 4);
  for (const entry of output.matrix) {
    assert.equal(entry.summary.succeeded, entry.summary.requests);
    assert.deepEqual(entry.summary.errors, {});
    assert.ok(entry.summary.latencyMs.endToEnd.p50 > 0);
    if (entry.summary.mode === 'remote') assert.equal(entry.summary.db.resultRequests, entry.summary.requests);
  }
});
