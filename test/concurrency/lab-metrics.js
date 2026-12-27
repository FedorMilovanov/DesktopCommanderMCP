import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const LEVELS = [1, 2, 5, 10, 20, 50, 100];
export const round = (n) => Number(n.toFixed(3));
export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.max(0, Math.ceil(sorted.length * p / 100) - 1)]);
}

export function stats(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
  return { count: values.length, p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99), max: round(Math.max(...values)) };
}

export function jain(values) {
  if (!values.length) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  const squares = values.reduce((a, b) => a + b * b, 0);
  return squares ? round(sum * sum / (values.length * squares)) : null;
}

export function counts(values) {
  const map = {};
  for (const value of values) map[value] = (map[value] ?? 0) + 1;
  return map;
}

export function summarize(records, wallMs, resources, queue, extra = {}) {
  const successful = records.filter(record => !record.error);
  const duration = (key, from = 'enqueued') => successful.filter(record => Number.isFinite(record[key]) && Number.isFinite(record[from])).map(record => record[key] - record[from]);
  const byClient = new Map();
  for (const record of records) {
    const group = byClient.get(record.client) ?? [];
    group.push(record);
    byClient.set(record.client, group);
  }
  const clientCounts = [...byClient.values()].map(group => group.filter(record => !record.error).length);
  const perClient = [...byClient].map(([id, group]) => ({ id, completed: group.filter(record => !record.error).length, endToEnd: stats(group.filter(record => !record.error).map(record => record.end - record.enqueued)) }));
  const clientP95 = perClient.map(client => client.endToEnd.p95).filter(value => value !== null);
  const median = percentile(clientP95, 50);
  const slowClients = median ? perClient.filter(client => client.endToEnd.p95 !== null && client.endToEnd.p95 > median * 3).map(client => client.id) : [];
  return {
    requests: records.length, succeeded: successful.length, errors: counts(records.filter(record => record.error).map(record => record.error)),
    throughputPerSecond: wallMs ? round(successful.length * 1000 / wallMs) : 0,
    wallMs: round(wallMs),
    latencyMs: { dispatch: stats(duration('dispatch')), execution: stats(duration('executed', 'execution')), persistence: stats(duration('persisted', 'persistence')), endToEnd: stats(duration('end')) },
    queue, fairness: { jainCompletion: jain(clientCounts), maxClientP95Ms: clientP95.length ? Math.max(...clientP95) : null, medianClientP95Ms: median, slowClients, perClient },
    resources, ...extra,
  };
}

export function activeResources() {
  const resources = process.getActiveResourcesInfo();
  return {
    timers: resources.filter(name => name === 'Timeout').length,
    pipes: resources.filter(name => name === 'PipeWrap').length,
    sockets: resources.filter(name => name === 'TCPSocketWrap' || name === 'TCPServerWrap').length,
    processes: resources.filter(name => name === 'ProcessWrap').length,
    other: resources.filter(name => !['Timeout', 'PipeWrap', 'TCPSocketWrap', 'TCPServerWrap', 'ProcessWrap'].includes(name)).length,
    listeners: Object.fromEntries(['SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection'].map(name => [name, process.listenerCount(name)])),
  };
}

export function memory() {
  const usage = process.memoryUsage();
  return { rss: usage.rss, heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, external: usage.external, arrayBuffers: usage.arrayBuffers };
}

export function procSnapshot(pid) {
  if (process.platform !== 'linux' || !pid) return null;
  const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  const stat = read(`/proc/${pid}/stat`).trim();
  const match = /^\d+ \(.+\) \S (.*)$/.exec(stat);
  if (!match) return null;
  const fields = match[1].split(/\s+/);
  let fd = 0, sockets = 0;
  try {
    const names = fs.readdirSync(`/proc/${pid}/fd`);
    fd = names.length;
    for (const name of names) {
      try { if (fs.readlinkSync(`/proc/${pid}/fd/${name}`).startsWith('socket:')) sockets++; } catch {}
    }
  } catch {}
  const children = (parent) => {
    const direct = read(`/proc/${parent}/task/${parent}/children`).trim().split(/\s+/).filter(Boolean).map(Number);
    return direct.reduce((all, child) => all + 1 + children(child), 0);
  };
  return { pid, rss: Number(fields[20]) * 4096, cpuTicks: Number(fields[10]) + Number(fields[11]), fd, sockets, descendants: children(pid), ticksPerSecond: 100 };
}

export class ResourceMonitor {
  constructor({ pid = () => null, file = null, interval = 100 } = {}) {
    this.pid = pid; this.file = file; this.interval = interval; this.samples = []; this.last = null; this.timer = null;
  }
  capture() {
    const now = performance.now();
    const lag = Math.max(0, now - this.last - this.interval);
    this.last = now;
    const pid = this.pid();
    const sample = { time: now, harness: { lag, ...memory(), ...activeResources() }, proc: procSnapshot(pid) };
    if (this.file) { try { sample.server = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {} }
    this.samples.push(sample);
  }
  start() {
    this.last = performance.now();
    this.capture();
    this.timer = setInterval(() => this.capture(), this.interval);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  summary() {
    if (this.timer) this.capture();
    const values = (key, source) => this.samples.flatMap(sample => Number.isFinite(sample[source]?.[key]) ? [sample[source][key]] : []);
    const max = (key, source) => values(key, source).length ? Math.max(...values(key, source)) : null;
    const last = (key, source) => values(key, source).at(-1) ?? null;
    const cpu = values('cpuTicks', 'proc');
    const procTimes = this.samples.filter(sample => Number.isFinite(sample.proc?.cpuTicks)).map(sample => sample.time);
    const cpuDelta = cpu.length > 1 && procTimes.at(-1) > procTimes[0] ? (cpu.at(-1) - cpu[0]) * 1000 / (procTimes.at(-1) - procTimes[0]) / 100 : null;
    const serverSamples = this.samples.filter(sample => sample.server);
    return {
      samples: this.samples.length, serverSamples: serverSamples.length, host: { platform: process.platform, arch: process.arch, cpus: os.cpus().length, totalMemory: os.totalmem() },
      harness: { eventLoopLagMs: stats(values('lag', 'harness')), rssBytes: { max: max('rss', 'harness'), last: last('rss', 'harness') }, timers: max('timers', 'harness'), pipes: max('pipes', 'harness'), sockets: max('sockets', 'harness'), processes: max('processes', 'harness'), listeners: this.samples.at(-1)?.harness.listeners ?? null },
      server: { eventLoopLagMs: stats(values('lag', 'server')), eventLoopDelayP99Ms: stats(values('delayP99', 'server')), rssBytes: { max: max('rss', 'server'), last: last('rss', 'server') }, heapUsedBytes: { max: max('heapUsed', 'server'), last: last('heapUsed', 'server') }, cpuCoreSecondsPerSecond: cpuDelta === null ? null : round(cpuDelta), procRssBytes: max('rss', 'proc'), fd: max('fd', 'proc'), fdLast: last('fd', 'proc'), socketFds: max('sockets', 'proc'), descendants: max('descendants', 'proc'), descendantsLast: last('descendants', 'proc'), timers: max('timers', 'server'), timersLast: last('timers', 'server'), pipes: max('pipes', 'server'), pipesLast: last('pipes', 'server'), sockets: max('sockets', 'server'), socketsLast: last('sockets', 'server'), processes: max('processes', 'server'), processesLast: last('processes', 'server'), listeners: serverSamples.at(-1)?.server.listeners ?? null },
    };
  }
}

export function resourcePreloadPath() { return fileURLToPath(new URL('./lab-preload.mjs', import.meta.url)); }
