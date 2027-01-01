import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { activate, launch, stage } from '../scripts/remote/installed.mjs';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'commander release '));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const config = path.join(root, 'device.json');
    const original = path.join(root, 'fallback.cjs');
    const marker = path.join(root, 'starts');
    fs.writeFileSync(original, "require('node:fs').appendFileSync(" + JSON.stringify(marker) + ", process.argv[2])");
    const state = () => JSON.parse(fs.readFileSync(path.join(root, 'activation.json'), 'utf8'));
    const prepare = (slot = 'stage-rc01') => {
        const cwd = path.join(root, slot);
        const remote = path.join(cwd, 'dist', 'remote-device');
        fs.mkdirSync(remote, { recursive: true });
        fs.writeFileSync(path.join(cwd, 'package.json'), '{"type":"module"}');
        fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{}');
        fs.writeFileSync(path.join(cwd, 'dist', 'index.js'), '');
        fs.writeFileSync(path.join(remote, 'supervisor.js'), 'export async function superviseRemote() { return 1 }');
        fs.writeFileSync(path.join(remote, 'recovery-health.js'), 'export async function readHealth() { return {} }');
        fs.writeFileSync(path.join(remote, 'windows-journal.js'), '');
        const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
        git('init', '-q');
        git('add', 'package.json', 'package-lock.json');
        git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
            'commit', '-qm', 'Fixture');
        const revision = git('rev-parse', 'HEAD');
        stage(root, slot, revision);
        return revision;
    };
    return { root, config, original, marker, prepare, state, run: (...args) => launch(root, config, original, ...args) };
}

test('prepare does not activate or run, invalid paths and unexpected revisions are rejected', t => {
    const f = fixture(t);
    f.prepare();
    assert.throws(f.state, { code: 'ENOENT' });
    assert.throws(() => stage(f.root, '../stage-rc01', ''), /Invalid release/);
    assert.throws(() => activate(f.root, '0'.repeat(40)), /revision/);
    assert.equal(fs.existsSync(f.marker), false);
});

test('failed module falls back exactly once and persists the official selection', async t => {
    const f = fixture(t);
    activate(f.root, f.prepare());
    assert.equal(await f.run(), 0);
    assert.equal(f.state().active.slot, 'official');
    assert.equal(f.state().rollback.from, 'stage-rc01');
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'remote');
});

test('a tampered build cannot be activated or executed', async t => {
    const f = fixture(t);
    const rev = f.prepare();
    activate(f.root, rev);
    fs.appendFileSync(path.join(f.root, 'stage-rc01/dist/index.js'), 'changed');
    assert.throws(() => activate(f.root, rev), /integrity/);
    let started = false;
    assert.equal(await f.run(() => { started = true; }), 0);
    assert.equal(started, false);
    assert.equal(f.state().active.slot, 'official');
});

test('profile in use or initializing prevents either program from starting', async t => {
    const f = fixture(t);
    activate(f.root, f.prepare());
    const dir = path.join(f.root, 'runtime-instance.lock');
    fs.mkdirSync(dir);
    assert.equal(await f.run(), 75);
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ hostname: os.hostname(), pid: process.pid }));
    assert.equal(await f.run(), 75);
    assert.equal(fs.existsSync(f.marker), false);
});

test('clean stop and lost lease never restart the connector', async t => {
    const f = fixture(t);
    activate(f.root, f.prepare());
    for (const code of [0, 75]) assert.equal(await f.run(() => code), code);
    assert.equal(f.state().active.slot, 'stage-rc01');
    assert.equal(fs.existsSync(f.marker), false);
});

test('failed update restores the previously accepted release without a restart loop', async t => {
    const f = fixture(t);
    activate(f.root, f.prepare());
    await f.run((_dir, _config, accept) => { accept(); return 0; });
    assert.equal(f.state().probation, false);
    activate(f.root, f.prepare('stage-rc02'));
    const tried = [];
    assert.equal(await f.run(dir => { tried.push(path.basename(dir)); return 1; }), 1);
    assert.deepEqual(tried, ['stage-rc02', 'stage-rc01']);
    assert.equal(f.state().active.slot, 'stage-rc01');
    assert.equal(fs.existsSync(f.marker), false);
});

test('unverified intermediate build does not displace last known good fallback', async t => {
    const f = fixture(t);
    activate(f.root, f.prepare());
    activate(f.root, f.prepare('stage-rc02'));
    assert.equal(await f.run(() => 1), 0);
    assert.equal(f.state().active.slot, 'official');
});

test('partial local state uses the original launcher', async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, 'activation.json'), '{}');
    assert.equal(await f.run(), 0);
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'remote');
});
