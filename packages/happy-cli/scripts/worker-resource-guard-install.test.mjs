import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, lstat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installGuard, installationPlan } from './worker-resource-guard-install.mjs';

test('plan is explicit about internal standalone files and activation arguments', () => {
    const plan = installationPlan({ home: '/Users/example', nodePath: '/Users/example/node', uid: 501 });
    assert.equal(plan.scriptPath, '/Users/example/.local/share/paws-worker-resource-guard/worker-resource-guard.mjs');
    assert.deepEqual(plan.activateCommand, ['launchctl', 'bootstrap', 'gui/501', plan.plistPath]);
    assert.equal(plan.intervalSeconds, 21600);
});

test('installation copies a standalone script, verifies bytes, and does not activate by default', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-install-'));
    try {
        let activations = 0;
        const result = await installGuard({ home, nodePath: process.execPath, uid: 501, protectedSessionIds: ['current-session'] }, {
            activate: async () => { activations++; },
        });
        assert.equal(result.activated, false); assert.equal(activations, 0);
        assert.equal((await lstat(result.scriptPath)).isSymbolicLink(), false);
        assert.equal((await lstat(result.scriptPath)).mode & 0o777, 0o700);
        const script = await readFile(result.scriptPath, 'utf8');
        assert.match(script, /export async function runGuard/);
        const plist = await readFile(result.plistPath, 'utf8');
        assert.match(plist, /<string>current-session<\/string>/);
        assert.match(plist, /<string>--apply<\/string>/);
        assert.equal(result.scriptSha256.length, 64);
    } finally { await rm(home, { recursive: true, force: true }); }
});

test('activation is a single explicit launchctl bootstrap after verified copy', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-activate-'));
    try {
        const activations = [];
        const result = await installGuard({ home, nodePath: process.execPath, uid: 501, activate: true }, {
            activate: async args => {
                activations.push(args);
                assert.equal((await lstat(join(home, '.local/share/paws-worker-resource-guard/worker-resource-guard.mjs'))).isFile(), true);
            },
        });
        assert.equal(result.activated, true); assert.equal(activations.length, 1);
        assert.deepEqual(activations[0], ['bootstrap', 'gui/501', result.plistPath]);
    } finally { await rm(home, { recursive: true, force: true }); }
});

test('activation failure is not reported as activated and leaves reviewable installed files', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-rejected-'));
    try {
        await assert.rejects(installGuard({ home, nodePath: process.execPath, uid: 501, activate: true }, {
            activate: async () => { throw new Error('launchctl rejected'); },
        }), /launchctl rejected/);
        assert.equal((await lstat(join(home, 'Library/LaunchAgents/build.paws.worker-resource-guard.plist'))).isFile(), true);
    } finally { await rm(home, { recursive: true, force: true }); }
});

test('symlinked runtime destination is rejected rather than installing a background dependency on an external directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'guard-link-')); const external = await mkdtemp(join(tmpdir(), 'guard-outside-'));
    try {
        await mkdir(join(home, '.local/share'), { recursive: true });
        await symlink(external, join(home, '.local/share/paws-worker-resource-guard'));
        await assert.rejects(installGuard({ home, nodePath: process.execPath, uid: 501 }), /real internal directory/);
    } finally { await rm(home, { recursive: true, force: true }); await rm(external, { recursive: true, force: true }); }
});
