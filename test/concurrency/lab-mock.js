import assert from 'node:assert/strict';
import { sleep } from './lab-metrics.js';

export const DEVICE = 'lab-device';
export const USER = 'lab-user';

export function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

/** In-memory PostgREST stand-in. Only this process's rows exist; never contacts Supabase. */
export function makeTable({ claimMs = 0, persistMs = 0, faults = {}, record = () => {} } = {}) {
  const rows = new Map();
  const requests = [];
  let activeClaims = 0, activeWrites = 0;
  let maxClaims = 0, maxWrites = 0;
  const get = id => rows.get(id);
  const add = row => { rows.set(row.id, { ...row }); return row; };
  const stats = () => ({ claimRequests: requests.filter(r => r.kind === 'claim').length, selectRequests: requests.filter(r => r.kind === 'select').length, resultRequests: requests.filter(r => r.kind === 'result').length, maxConcurrentClaims: maxClaims, maxConcurrentResultWrites: maxWrites });
  const matches = (row, filters) => Object.entries(filters).every(([key, value]) => key === 'metadata->>execute_via_mqtt' ? String(row.metadata?.execute_via_mqtt) === String(value) : row[key] === value);
  function from(table) {
    assert.equal(table, 'mcp_remote_calls');
    let mode = 'select', columns = '*', values = null, filters = {}, limit = Infinity, options = {}, order = null;
    const builder = {
      select(value = '*') { columns = value; return builder; },
      update(value, opts = {}) { mode = 'update'; values = value; options = opts; return builder; },
      eq(key, value) { filters[key] = value; return builder; },
      or() { return builder; }, gt() { return builder; }, lt() { return builder; },
      order(key, opts) { order = { key, ...opts }; return builder; }, limit(value) { limit = value; return builder; },
      maybeSingle() { return builder; }, abortSignal(signal) { builder.signal = signal; return builder; },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    async function execute() {
      if (mode === 'select') {
        requests.push({ kind: 'select', id: filters.id, at: performance.now() });
        let data = [...rows.values()].filter(row => matches(row, filters));
        if (order) data.sort((a, b) => String(a[order.key]).localeCompare(String(b[order.key])) * (order.ascending === false ? -1 : 1));
        data = data.slice(0, limit);
        if (columns === 'id,device_id') data = data.map(({ id, device_id }) => ({ id, device_id }));
        else if (columns === 'status') data = data.map(({ status }) => ({ status }));
        else data = data.map(row => ({ ...row }));
        return { data, error: null };
      }
      const claim = values.status === 'executing';
      const kind = claim ? 'claim' : 'result';
      const id = filters.id;
      requests.push({ kind, id, at: performance.now() });
      if (claim) { activeClaims++; maxClaims = Math.max(maxClaims, activeClaims); if (claimMs) await sleep(claimMs); }
      else { activeWrites++; maxWrites = Math.max(maxWrites, activeWrites); }
      try {
        const row = get(id);
        if (!row || !matches(row, filters)) return { data: [], error: null, count: 0, status: 200 };
        if (claim) {
          if (faults[id]?.type === 'claim-stall') { record(id, 'claim-stall'); await faults[id].gate.promise; }
          Object.assign(row, values);
          return { data: [{ ...row }], error: null, count: 1, status: 200 };
        }
        const fault = faults[id];
        if (fault?.type === 'stall') {
          if (fault.beforeCommit) { record(id, 'stall-before'); await fault.gate.promise; }
          Object.assign(row, values);
          record(id, 'committed');
          if (!fault.beforeCommit) { record(id, 'stall-after'); await fault.gate.promise; }
          return { data: [], error: null, count: 1, status: 200 };
        }
        if (fault?.type === 'lost-ack' && !fault.used) {
          fault.used = true;
          Object.assign(row, values);
          record(id, 'committed');
          record(id, 'ack-lost');
          throw new Error('synthetic acknowledgement loss after commit');
        }
        if (fault?.type === 'client-loss') {
          if (fault.gate) await fault.gate.promise;
          Object.assign(row, values);
          record(id, 'committed');
          return { data: [], error: null, count: 1, status: 200 };
        }
        if (persistMs) await sleep(persistMs);
        Object.assign(row, values);
        record(id, 'committed');
        return { data: [], error: null, count: options.count === 'exact' ? 1 : null, status: 200 };
      } finally {
        if (claim) activeClaims--; else activeWrites--;
      }
    }
    return builder;
  }
  return { from, rows, requests, add, get, stats };
}
