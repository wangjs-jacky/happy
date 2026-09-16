import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await build({
  entryPoints: [path.join(root, 'src/main.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outdir: dist,
  entryNames: 'main',
  assetNames: 'assets/[name]-[hash]',
  sourcemap: true,
  logLevel: 'info',
  logOverride: { 'ignored-bare-import': 'silent' },
});
await cp(path.join(root, 'index.html'), path.join(dist, 'index.html'));
