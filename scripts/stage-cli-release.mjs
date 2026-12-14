// Install exactly the tested tarball in a new release directory. Never re-point
// current/previous or restart a daemon from the staging step.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const name = '@wangjs-jacky/paws';
const registry = '--registry=https://registry.npmjs.org/';
const execute = (command, args, cwd, env = process.env) =>
    execFileSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 }).trim();

export function stage(version, sha256, parent, run = execute) {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !/^[0-9a-f]{64}$/.test(sha256) || !parent)
        throw new Error('Expected an exact stable version, CI SHA-256 and a releases directory');
    const work = mkdtempSync(join(tmpdir(), 'paws-npm-stage-'));
    const target = join(resolve(parent), 'npm-' + version);
    let created = false;
    try {
        run('npm', ['pack', name + '@' + version, registry, '--silent', '--ignore-scripts'], work);
        const files = readdirSync(work);
        if (files.length !== 1 || !files[0].endsWith('.tgz')) throw new Error('Expected one npm tarball');
        const tarball = join(work, files[0]);
        if (createHash('sha256').update(readFileSync(tarball)).digest('hex') !== sha256)
            throw new Error('npm tarball differs from approved build');
        mkdirSync(target, { mode: 0o700 });
        created = true;
        run('npm', ['install', '--prefix', target, registry, '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tarball], target);
        const cli = join(target, 'node_modules', name);
        const manifest = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
        if (manifest.name !== name || manifest.version !== version || manifest.dependencies?.['@slopus/happy-wire'])
            throw new Error('Unexpected installed CLI manifest');
        const env = { PATH: process.env.PATH, HOME: work, HAPPY_HOME_DIR: join(work, '.happy'), HAPPY_SERVER_URL: 'http://127.0.0.1:1' };
        run(process.execPath, [join(cli, 'scripts/unpack-tools.cjs')], work, env);
        if (run(process.execPath, [join(cli, 'bin/happy.mjs'), '--version'], work, env) !== 'happy version: ' + version)
            throw new Error('Staged CLI entrypoint failed verification');
        writeFileSync(join(target, 'release.json'), JSON.stringify({ name, version, sha256 }, null, 2) + '\n', {flag: 'wx'});
        return cli;
    } catch (error) {
        if (created) rmSync(target, { recursive: true, force: true });
        throw error;
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(stage(...process.argv.slice(2, 5)));
