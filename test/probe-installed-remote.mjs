// Run from the root of a built checkout. Only a temporary test home is selected.
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { fingerprint, launch } from '../scripts/remote/installed.mjs';

const cwd = process.cwd();
const fromCheckout = file => pathToFileURL(path.join(cwd, file)).href;
const { createTestEnv, withEnv } = await import(fromCheckout('test/helpers/test-env.js'));
const { startRemoteStandIn } = await import(fromCheckout('test/helpers/remote-stand-in.js'));
const { deviceConfigPath, writeDeviceConfig } = await import(fromCheckout('test/helpers/remote-device.js'));
const { readHealth } = await import(fromCheckout('dist/remote-device/recovery-health.js'));
const isolated = createTestEnv();
let service;
try {
    const root = isolated.home;
    const slot = 'stage-rc01';
    const target = path.join(root, slot);
    const config = deviceConfigPath(root);
    fs.mkdirSync(target);
    for (const name of ['package.json', 'package-lock.json', 'dist']) {
        fs.cpSync(path.join(cwd, name), path.join(target, name), { recursive: true });
    }
    fs.symlinkSync(fs.realpathSync('node_modules'), path.join(target, 'node_modules'), 'junction');
    const state = path.join(root, 'activation.json');
    fs.writeFileSync(state, JSON.stringify({
        active: { slot, digest: fingerprint(target) }, previous: { slot: 'official' }, probation: true,
    }));
    service = await startRemoteStandIn({ hostedSupabase: true, channel: true });
    writeDeviceConfig(root, {
        deviceId: service.deviceId, session: service.login(),
        authContext: { serverOrigin: service.url, supabaseUrl: service.supabaseUrl },
    });
    const env = {
        ...isolated.env, MCP_SERVER_URL: service.url, UV_THREADPOOL_SIZE: '16',
        NODE_OPTIONS: [isolated.env.NODE_OPTIONS, '--import ' + fromCheckout('test/fixtures/remote-supabase-transport.mjs')]
            .filter(Boolean).join(' '),
    };
    await withEnv(env, async () => {
        let ended = false;
        const running = launch(root, config, '', undefined, () => 99).finally(() => { ended = true; });
        try {
            for (let i = 0; i < 90 && !ended; i++) {
                if (JSON.parse(fs.readFileSync(state, 'utf8')).verified) break;
                await sleep(1000);
            }
            const result = JSON.parse(fs.readFileSync(state, 'utf8'));
            assert.equal(ended, false);
            assert.equal(result.active.slot, slot);
            assert.ok(result.verified && !result.probation);
            assert.equal((await readHealth(config)).state, 'ready');
            assert.equal(await launch(root, config, '', undefined, () => 99), 75);
            assert.equal(service.deviceFlowRequests, 0);
        } finally {
            if (!ended) process.emit('SIGTERM');
            assert.equal(await running, 0);
        }
        assert.equal((await readHealth(config)).state, 'unavailable');
        assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).active.slot, slot);
    });
    console.log('PASS installed connector, health acceptance, duplicate refusal and graceful stop');
} finally {
    if (service) await service.close();
    isolated.cleanup();
}
