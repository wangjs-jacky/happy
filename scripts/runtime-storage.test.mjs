import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stage } from './stage-cli-release.mjs';
import { audit } from './audit-session-storage.mjs';
import { stagePackage } from '../packages/happy-cli/scripts/pack-release.cjs';

function temp(t) {
    const dir = mkdtempSync(join(tmpdir(), 'paws-storage-test-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    return dir;
}
test('compares exact, differing, symlinked and hard-linked rollouts without counting links as extra bytes', async t => {
    const root = temp(t);
    const cache = join(root, 'codex-session-cache', 'a'.repeat(64), 'sessions/2026/01/01');
    const home = join(root, 'codex-session-homes/home/archived_sessions');
    for (const dir of [cache, home]) {
        mkdirSync(dir, {recursive: true});
        writeFileSync(join(dir, 'rollout-1.jsonl'), 'same');
        writeFileSync(join(dir, 'rollout-2.jsonl'), dir === home ? 'abcd' : 'efgh');
    }
    writeFileSync(join(cache, 'rollout-3.jsonl'), 'same');
    linkSync(join(cache, 'rollout-3.jsonl'), join(home, 'rollout-3.jsonl'));
    symlinkSync(join(cache, 'rollout-1.jsonl'), join(home, 'rollout-4.jsonl'));
    const report = await audit(root);
    assert.equal(report.exactHomeCopies, 1);
    assert.equal(report.exactHomeBytes, 4);
    assert.equal(report.sameInode, 1);
    assert.equal(report.skippedLinks, 1);
    assert.equal(report.uncertain, 0);
});
test('fresh package excludes old chunks and fails on missing entrypoints, workspace imports or symlinks', t => {
    const root = temp(t);
    const dist = join(root, 'fresh/dist');
    for (const path of [dist, ...['dist','bin','scripts','tools/archives','tools/licenses'].map(d => join(root,d))])
        mkdirSync(path, {recursive: true});
    writeFileSync(join(root, 'dist/stale.mjs'), '');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ files:['dist','bin','scripts','tools/archives','tools/licenses','package.json'] }));
    const prepare = () => stagePackage(root, dist, ['index.mjs']);
    assert.throws(prepare, /Missing fresh/);
    writeFileSync(join(dist,'index.mjs'), 'import "@slopus/happy-wire"');
    assert.throws(prepare, /External workspace/);
    writeFileSync(join(dist,'index.mjs'), 'export {}');
    prepare();
    assert.ok(!existsSync(join(dist,'stale.mjs')));
    symlinkSync(join(root,'dist/stale.mjs'), join(dist,'bad.mjs'));
    assert.throws(prepare, /Unexpected link/);
});
test('pinned npm stage verifies bytes before install and refuses replacement of existing releases', t => {
    const root = temp(t);
    const run = (command, args, cwd) => {
        if (args[0] === 'pack') writeFileSync(join(cwd, 'fixture.tgz'), 'fixture');
        else if (args[0] === 'install') {
            const cli = join(cwd, 'node_modules/@wangjs-jacky/paws');
            mkdirSync(cli, {recursive: true});
            writeFileSync(join(cli,'package.json'), JSON.stringify({name:'@wangjs-jacky/paws',version:'1.0.0'}));
        } else if (args[1] === '--version') return 'happy version: 1.0.0';
    };
    const hash = createHash('sha256').update('fixture').digest('hex');
    assert.throws(() => stage('latest', hash, root, run), /stable/);
    assert.throws(() => stage('1.0.0', 'a'.repeat(64), root, run), /differs/);
    const installed = stage('1.0.0', hash, root, run);
    assert.throws(() => stage('1.0.0', hash, root, run), /EEXIST/);
    assert.ok(existsSync(join(installed, 'package.json')));
    assert.ok(!existsSync(join(root, 'current')));
});
