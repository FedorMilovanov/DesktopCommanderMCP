#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const args = process.argv.slice(2);
const value = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
const input = path.resolve(value('--input', '.'));
const output = path.resolve(value('--out', 'docs/concurrency/evidence'));
fs.mkdirSync(output, { recursive: true });
const names = ['matrix', 'claim', 'faults', 'independent', 'endurance'];
const summary = { schema: 1, packagedAt: new Date().toISOString(), runs: {}, extras: {} };
const hash = data => createHash('sha256').update(data).digest('hex');
function archive(name, raw) {
  const gzip = gzipSync(raw, { level: 9 });
  fs.writeFileSync(path.join(output, `${name}.gz`), gzip);
  return { rawBytes: raw.length, gzipBytes: gzip.length, rawSha256: hash(raw), gzipSha256: hash(gzip) };
}
function clear(name) { fs.rmSync(path.join(output, `${name}.gz`), { force: true }); }
function compactResource(resource) {
  if (!resource) return null;
  const h = resource.harness ?? {}, s = resource.server ?? {};
  return {
    samples: resource.samples, serverSamples: resource.serverSamples,
    harness: { eventLoopLagMs: h.eventLoopLagMs, rssBytes: h.rssBytes },
    server: { eventLoopLagMs: s.eventLoopLagMs, eventLoopDelayP99Ms: s.eventLoopDelayP99Ms, rssBytes: s.rssBytes, heapUsedBytes: s.heapUsedBytes, cpuCoreSecondsPerSecond: s.cpuCoreSecondsPerSecond, procRssBytes: s.procRssBytes, fd: s.fd, fdLast: s.fdLast, socketFds: s.socketFds, descendants: s.descendants, descendantsLast: s.descendantsLast, timers: s.timers, timersLast: s.timersLast, pipes: s.pipes, pipesLast: s.pipesLast, sockets: s.sockets, socketsLast: s.socketsLast, processes: s.processes, processesLast: s.processesLast, listeners: s.listeners },
  };
}
function compactCase(value) { return value ? { ...value, resources: compactResource(value.resources) } : null; }
for (const name of names) {
  const source = path.join(input, `dc-concurrency-${name}.json`);
  if (!fs.existsSync(source)) { clear(`${name}.json`); continue; }
  const raw = fs.readFileSync(source);
  const parsed = JSON.parse(raw);
  const checksums = archive(`${name}.json`, raw);
  summary.runs[name] = {
    schema: parsed.schema, startedAt: parsed.startedAt, finishedAt: parsed.finishedAt, platform: parsed.platform, node: parsed.node, arch: parsed.arch, host: parsed.matrix?.[0]?.summary.resources?.host ?? parsed.process?.resources?.host ?? parsed.faults?.resources?.host ?? parsed.fairness?.resources?.host ?? null, ...checksums,
    matrix: (parsed.matrix ?? []).map(entry => {
      const s = entry.summary;
      return { mode: s.mode, scenario: s.scenario, clients: s.clients, rounds: s.rounds, requests: s.requests, succeeded: s.succeeded, errors: s.errors, throughputPerSecond: s.throughputPerSecond, wallMs: s.wallMs, latencyMs: s.latencyMs, queue: s.queue, fairness: { jainCompletion: s.fairness.jainCompletion, maxClientP95Ms: s.fairness.maxClientP95Ms, medianClientP95Ms: s.fairness.medianClientP95Ms, slowClients: s.fairness.slowClients }, resources: compactResource(s.resources), db: s.db, independent: s.independent, independentResources: s.independentResources?.map(compactResource) ?? null };
    }),
    process: compactCase(parsed.process), faults: compactCase(parsed.faults), fairness: compactCase(parsed.fairness),
  };
}
for (const name of ['build', 'tests', 'full-tests']) {
  const source = value(`--${name}`, path.join(input, `dc-concurrency-${name}.log`));
  if (!fs.existsSync(source)) { clear(`${name}.log`); continue; }
  summary.extras[name] = { file: `${name}.log.gz`, ...archive(`${name}.log`, fs.readFileSync(source)) };
}
const fullReport = value('--full-report', path.join(input, 'dc-concurrency-full-reports', 'results.json'));
if (fs.existsSync(fullReport)) {
  const raw = fs.readFileSync(fullReport), parsed = JSON.parse(raw);
  summary.extras['full-report'] = { file: 'full-suite-results.json.gz', ...archive('full-suite-results.json', raw), node: parsed.node, platform: parsed.platform, started: parsed.started, summary: parsed.summary, skipped: (parsed.files ?? []).flatMap(file => (file.skipped ?? []).map(reason => ({ file: file.file, reason }))) };
} else clear('full-suite-results.json');
const windows = value('--windows', path.join(input, 'dc-concurrency-windows.json'));
if (fs.existsSync(windows)) {
  const raw = fs.readFileSync(windows);
  const parsed = JSON.parse(raw);
  const metadata = value('--windows-result', path.join(input, 'dc-concurrency-windows-result.json'));
  const signed = fs.existsSync(metadata) ? JSON.parse(fs.readFileSync(metadata)) : null;
  summary.extras.windows = { file: 'windows-probe.json.gz', ...archive('windows-probe.json', raw), timestampUtc: parsed.timestampUtc, os: parsed.os, hostname: parsed.hostname, bridge: signed ? { issue: signed.issue, commentId: signed.commentId, commentUrl: signed.commentUrl, nonce: signed.nonce, taskSha256: signed.taskSha256, signatureValid: signed.signatureValid, exitCode: signed.exitCode, roundTripSec: signed.roundTripSec } : null };
} else clear('windows-probe.json');
fs.writeFileSync(path.join(output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
process.stdout.write(`Packaged ${Object.keys(summary.runs).length} runs and ${Object.keys(summary.extras).length} extras into ${output}\n`);
