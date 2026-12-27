import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const output = process.env.DC_LAB_RESOURCE_FILE;
if (output) {
  const interval = 100;
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - last - interval);
    last = now;
    const resources = process.getActiveResourcesInfo();
    const delayP99 = histogram.percentile(99) / 1e6;
    histogram.reset();
    const snapshot = {
      time: now, lag, delayP99, rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed,
      timers: resources.filter(name => name === 'Timeout').length,
      pipes: resources.filter(name => name === 'PipeWrap').length,
      sockets: resources.filter(name => name === 'TCPSocketWrap' || name === 'TCPServerWrap').length,
      processes: resources.filter(name => name === 'ProcessWrap').length,
      listeners: Object.fromEntries(['SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection'].map(name => [name, process.listenerCount(name)])),
    };
    try { fs.writeFileSync(`${output}.tmp`, JSON.stringify(snapshot)); fs.renameSync(`${output}.tmp`, output); } catch {}
  }, interval);
  timer.unref();
  if (typeof histogram.unref === 'function') histogram.unref();
}
