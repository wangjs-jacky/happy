import { chmodSync, lstatSync, mkdirSync, mkdtempSync } from 'node:fs';
import { lstat, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { configuration } from '@/configuration';

export const CODEX_SESSION_FINISHED_MARKER = '.paws-session-finished';
export const CODEX_NATIVE_EXIT_UNCONFIRMED_MARKER = '.paws-native-exit-unconfirmed';
export const codexSessionHomesRoot = () => join(configuration.happyHomeDir, 'codex-session-homes');

/** Keep ordinary session logins off OS temporary storage from the outset. */
export function createCodexSessionHome(): string {
  const root = codexSessionHomesRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error('Invalid Codex session recovery directory');
  chmodSync(root, 0o700);
  return mkdtempSync(join(root, 'happy-codex-home-'));
}

/** A native writer without a confirmed exit retains its recovery home until
 * an operator reconciles it. A later PID death is not cleanup authorization. */
export async function hasCodexNativeExitUnconfirmed(home: string): Promise<boolean> {
  try {
    await lstat(join(home, CODEX_NATIVE_EXIT_UNCONFIRMED_MARKER));
    return true;
  } catch (error) {
    // An unreadable marker is also a reason to retain the only recovery copy.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Never mark a user's source/default CODEX_HOME. Only direct, real session
 * directories owned by the configured Paws recovery root can receive evidence. */
export async function markCodexNativeExitUnconfirmed(home: string | undefined, pid?: number): Promise<boolean> {
  const root = resolve(codexSessionHomesRoot());
  if (!home || !/^happy-codex-home-.+/.test(basename(home)) || resolve(dirname(home)) !== root) return false;
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) throw new Error('Invalid native process identifier');
  try {
    const [rootInfo, homeInfo] = await Promise.all([lstat(root), lstat(home)]);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !homeInfo.isDirectory() || homeInfo.isSymbolicLink()) return false;
    if (await realpath(home) !== join(await realpath(root), basename(home))) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const evidence = { schemaVersion: 1, ...(pid === undefined ? {} : { pid }), recordedAt: Date.now() };
  await writeFile(join(home, CODEX_NATIVE_EXIT_UNCONFIRMED_MARKER), JSON.stringify(evidence) + '\n', { mode: 0o600, flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  return true;
}

/** Published only after the finalizer has stopped changing the login/checkpoint. */
export async function preserveFinishedCodexSession(home: string): Promise<void> {
  if (await hasCodexNativeExitUnconfirmed(home)) return;
  await writeFile(join(home, CODEX_SESSION_FINISHED_MARKER), '', { mode: 0o600, flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
}
