import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jain, percentile, procSnapshot, stats } from './concurrency/lab-metrics.js';
import { DEVICE, deferred, makeTable } from './concurrency/lab-mock.js';
import { run } from './concurrency/lab.js';

const base = id => ({ id, device_id: DEVICE, status: 'pending', metadata: { execute_via_mqtt: true } });

test('nearest-rank percentiles and fairness are deterministic', () => {
  assert.deepEqual(stats([1, 2, 3, 4]), { count: 4, p50: 2, p95: 4, p99: 4, max: 4 });
  assert.equal(percentile([], 95), null);
  assert.equal(jain([3, 3, 3]), 1);
  assert.equal(jain([0, 0, 3]), 0.333);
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
