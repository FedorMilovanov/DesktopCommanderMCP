#!/usr/bin/env node
// A periodic sweep is not a reconnect: it must not advance delayed result-write retries.
import assert from 'node:assert';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { runIfMain } from './helpers/run-if-main.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

function emptyClient() {
  const p = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === 'then') return (resolve) => resolve({ data: [], error: null });
      return p;
    },
    apply() { return p; },
  });
  return p;
}

async function main() {
  const channel = new RemoteChannel();
  channel.client = emptyClient();
  channel.deviceId = 'device-1';
  channel.channel = { state: 'joined' };
  channel.channelReady = true;
  channel.localExecutorProbe = () => true;

  let earlyWrites = 0;
  channel.updateCallResult = async () => {
    earlyWrites++;
    return 'confirmed';
  };

  const timer = setTimeout(() => {}, 60_000);
  channel.pendingResultRetries.set('call-held', {
    status: 'completed',
    result: 'already-computed-result',
    errorMessage: null,
    expectedStatus: 'executing',
    step: 0,
    generation: channel.authGeneration,
    timer,
  });

  try {
    await channel.sweepPendingCalls();
    const held = channel.pendingResultRetries.get('call-held');
    assert.equal(earlyWrites, 0,
      'a periodic sweep must not flush delayed result-write retries');
    assert.equal(held?.step, 0, 'the retry schedule must remain unchanged');
    console.log('test-remote-sweep-no-retry-flush: PASS');
  } finally {
    clearTimeout(timer);
    const held = channel.pendingResultRetries.get('call-held');
    if (held?.timer) clearTimeout(held.timer);
    channel.pendingResultRetries.delete('call-held');
  }
}

runIfMain(import.meta.url, main);
