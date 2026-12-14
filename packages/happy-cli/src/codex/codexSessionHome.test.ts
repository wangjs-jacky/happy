import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configuration } from '@/configuration';
import { createCodexSessionHome, markCodexNativeExitUnconfirmed, preserveFinishedCodexSession } from './codexSessionHome';

describe('Codex native exit retention marker', () => {
  const original = configuration.happyHomeDir;
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'paws-native-exit-'));
    (configuration as { happyHomeDir: string }).happyHomeDir = root;
  });
  afterEach(async () => {
    (configuration as { happyHomeDir: string }).happyHomeDir = original;
    await rm(root, { recursive: true, force: true });
  });

  it('writes private exit evidence only inside an owned session home and never declares it finished', async () => {
    const home = createCodexSessionHome();
    expect(await markCodexNativeExitUnconfirmed(home, 12345)).toBe(true);
    const path = join(home, '.paws-native-exit-unconfirmed');
    const initial = await readFile(path, 'utf8');
    expect(JSON.parse(initial)).toEqual({ schemaVersion: 1, pid: 12345, recordedAt: expect.any(Number) });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await markCodexNativeExitUnconfirmed(home, 67890)).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(initial);
    await preserveFinishedCodexSession(home);
    await expect(stat(join(home, '.paws-session-finished'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not write a default/source home or a same-named foreign or symlinked directory', async () => {
    const source = join(root, '.codex');
    const foreign = join(root, 'happy-codex-home-foreign');
    await mkdir(source); await mkdir(foreign);
    const managed = createCodexSessionHome();
    const link = join(root, 'codex-session-homes', 'happy-codex-home-link');
    await symlink(source, link);
    for (const home of [undefined, source, foreign, link, join(managed, '..')]) {
      expect(await markCodexNativeExitUnconfirmed(home, 12345)).toBe(false);
    }
    await expect(stat(join(source, '.paws-native-exit-unconfirmed'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(foreign, '.paws-native-exit-unconfirmed'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
