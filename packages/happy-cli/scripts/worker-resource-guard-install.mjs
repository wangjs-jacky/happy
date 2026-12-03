#!/usr/bin/env node
/** Prepare and optionally activate only the Paws worker guard's own LaunchAgent. */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile, realpath, rename, writeFile, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderLaunchAgent } from './worker-resource-guard.mjs';

const label = 'build.paws.worker-resource-guard';
const exec = promisify(execFile);
const sha256 = value => createHash('sha256').update(value).digest('hex');
export function installationPlan(options = {}) {
    const home = resolve(options.home ?? homedir());
    const nodePath = options.nodePath ?? process.execPath;
    const uid = options.uid ?? process.getuid();
    if (!Number.isSafeInteger(uid) || uid < 0 || !nodePath.startsWith('/')) throw new Error('A local user and absolute Node path are required');
    const scriptPath = join(home, '.local/share/paws-worker-resource-guard/worker-resource-guard.mjs');
    const plistPath = join(home, 'Library/LaunchAgents', `${label}.plist`);
    return { label, nodePath, scriptPath, plistPath, happyHome: resolve(options.happyHome ?? join(home, '.happy')),
        intervalSeconds: 21600, activateCommand: ['launchctl', 'bootstrap', `gui/${uid}`, plistPath],
        protectedSessionIds: options.protectedSessionIds ?? [] };
}

async function realDirectory(path) {
    // Resolve the closest existing ancestor before mkdir so a symlinked parent
    // cannot cause a new background dependency to be written onto an external disk.
    for (let current = resolve(path);;) {
        try {
            const actual = await realpath(current);
            if (actual === '/Volumes' || actual.startsWith('/Volumes/')) throw new Error('The guard must be installed into a real internal directory');
            break;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            const parent = dirname(current); if (parent === current) throw error; current = parent;
        }
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    const actual = await realpath(path);
    if (!info.isDirectory() || info.isSymbolicLink() || actual === '/Volumes' || actual.startsWith('/Volumes/')) {
        throw new Error('The guard must be installed into a real internal directory');
    }
}
async function atomicFile(path, bytes, mode) {
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, bytes, { mode, flag: 'wx' });
    await chmod(temp, mode);
    await rename(temp, path);
    if (sha256(await readFile(path)) !== sha256(bytes)) throw new Error('Installed file verification failed');
}

export async function installGuard(options = {}, dependencies = {}) {
    const plan = installationPlan(options);
    const source = await readFile(new URL('./worker-resource-guard.mjs', import.meta.url));
    // The installed script has only node: imports and no dependency on this
    // source worktree or node_modules. launchd never traverses an external disk.
    await realDirectory(dirname(plan.scriptPath));
    await realDirectory(dirname(plan.plistPath));
    await realDirectory(join(plan.happyHome, 'worker-resource-guard'));
    await atomicFile(plan.scriptPath, source, 0o700);
    const plist = Buffer.from(renderLaunchAgent(plan));
    await atomicFile(plan.plistPath, plist, 0o600);
    if (options.activate) {
        const activate = dependencies.activate ?? (args => exec('launchctl', args, { timeout: 10_000, maxBuffer: 64 * 1024 }));
        await activate(plan.activateCommand.slice(1));
    }
    return { ...plan, installed: true, activated: Boolean(options.activate), scriptSha256: sha256(source), plistSha256: sha256(plist) };
}

async function main(args) {
    const options = { protectedSessionIds: [] }; let install = false;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--install') install = true;
        else if (arg === '--activate') options.activate = true;
        else if (arg === '--protect-session' || arg === '--happy-home') {
            const value = args[++index]; if (!value || value.startsWith('--')) throw new Error(`Missing ${arg} value`);
            if (arg === '--happy-home') options.happyHome = value; else options.protectedSessionIds.push(value);
        } else throw new Error(`Unknown argument: ${arg}`);
    }
    if (options.activate && !install) throw new Error('--activate requires --install');
    if (process.platform !== 'darwin' && install) throw new Error('The LaunchAgent installer supports macOS only');
    const result = install ? await installGuard(options) : { ...installationPlan(options), installed: false, activated: false };
    process.stdout.write(JSON.stringify(result) + '\n');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main(process.argv.slice(2));
}
