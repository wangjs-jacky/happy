import { validAcpId } from '@/agent/acp/sessionLedger';
/**
 * Minimal persistence functions for happy CLI
 * 
 * Handles settings and private key storage in ~/.happy/ or local .happy/
 */

import { FileHandle } from 'node:fs/promises'
import { readFile, writeFile, mkdir, open, unlink, rename, stat } from 'node:fs/promises'
import { existsSync, writeFileSync, readFileSync, unlinkSync, renameSync, openSync, closeSync, fsyncSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { configuration } from '@/configuration'
import * as z from 'zod';
import { encodeBase64, decodeBase64 } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { logger } from '@/ui/logger';

export const SandboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  workspaceRoot: z.string().optional(),
  sessionIsolation: z.enum(['strict', 'workspace', 'custom']).default('workspace'),
  customWritePaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg']),
  extraWritePaths: z.array(z.string()).default(['/tmp']),
  denyWritePaths: z.array(z.string()).default(['.env']),
  networkMode: z.enum(['blocked', 'allowed', 'custom']).default('allowed'),
  allowedDomains: z.array(z.string()).default([]),
  deniedDomains: z.array(z.string()).default([]),
  allowLocalBinding: z.boolean().default(true),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

// Settings schema version: Integer for overall Settings structure compatibility
// Incremented when Settings structure changes (e.g., adding profiles array was v1→v2)
// Used for migration logic in readSettings()
export const SUPPORTED_SCHEMA_VERSION = 2;

interface Settings {
  schemaVersion: number
  onboardingCompleted: boolean
  machineId?: string
  machineIdConfirmedByServer?: boolean
  daemonAutoStartWhenRunningHappy?: boolean
  chromeMode?: boolean
  sandboxConfig?: SandboxConfig
  serverUrl?: string
  webappUrl?: string
}

const defaultSettings: Settings = {
  schemaVersion: SUPPORTED_SCHEMA_VERSION,
  onboardingCompleted: false,
  sandboxConfig: undefined,
}

/**
 * Migrate settings from old schema versions to current
 * Always backwards compatible - preserves all data
 */
function migrateSettings(raw: any, fromVersion: number): any {
  let migrated = { ...raw };

  // Future migrations go here:
  // if (fromVersion < 3) { ... }

  return migrated;
}

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state
 */
export interface DaemonLocallyPersistedState {
  pid: number;
  httpPort: number;
  startTime: string;
  startedWithCliVersion: string;
  lastHeartbeat?: string;
  daemonLogPath?: string;
}

export async function readSettings(): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }

  try {
    // Read raw settings
    const content = await readFile(configuration.settingsFile, 'utf8')
    const raw = JSON.parse(content)

    // Check schema version (default to 1 if missing)
    const schemaVersion = raw.schemaVersion ?? 1;

    // Warn if schema version is newer than supported
    if (schemaVersion > SUPPORTED_SCHEMA_VERSION) {
      logger.warn(
        `⚠️ Settings schema v${schemaVersion} > supported v${SUPPORTED_SCHEMA_VERSION}. ` +
        'Update happy-cli for full functionality.'
      );
    }

    // Migrate if needed
    const migrated = migrateSettings(raw, schemaVersion);

    if (migrated.sandboxConfig !== undefined) {
      try {
        migrated.sandboxConfig = SandboxConfigSchema.parse(migrated.sandboxConfig);
      } catch (error: any) {
        logger.warn(`⚠️ Invalid sandbox config - skipping. Error: ${error.message}`);
        migrated.sandboxConfig = undefined;
      }
    }

    // Merge with defaults to ensure all required fields exist
    return { ...defaultSettings, ...migrated };
  } catch (error: any) {
    logger.warn(`Failed to read settings: ${error.message}`);
    // Return defaults on any error
    return { ...defaultSettings }
  }
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }

  // Ensure schema version is set before writing
  const settingsWithVersion = {
    ...settings,
    schemaVersion: settings.schemaVersion ?? SUPPORTED_SCHEMA_VERSION
  };

  await writeFile(configuration.settingsFile, JSON.stringify(settingsWithVersion, null, 2))
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>
): Promise<Settings> {
  // Timing constants
  const LOCK_RETRY_INTERVAL_MS = 100;  // How long to wait between lock attempts
  const MAX_LOCK_ATTEMPTS = 50;        // Maximum number of attempts (5 seconds total)
  const STALE_LOCK_TIMEOUT_MS = 10000; // Consider lock stale after 10 seconds

  const lockFile = configuration.settingsFile + '.lock';
  const tmpFile = configuration.settingsFile + '.tmp';
  let fileHandle;
  let attempts = 0;

  // Acquire exclusive lock with retries
  while (attempts < MAX_LOCK_ATTEMPTS) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY = create exclusively, fail if exists
      fileHandle = await open(lockFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      break;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // Lock file exists, wait and retry
        attempts++;
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));

        // Check for stale lock
        try {
          const stats = await stat(lockFile);
          if (Date.now() - stats.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
            await unlink(lockFile).catch(() => { });
          }
        } catch { }
      } else {
        throw err;
      }
    }
  }

  if (!fileHandle) {
    throw new Error(`Failed to acquire settings lock after ${MAX_LOCK_ATTEMPTS * LOCK_RETRY_INTERVAL_MS / 1000} seconds`);
  }

  try {
    // Read current settings with defaults
    const current = await readSettings() || { ...defaultSettings };

    // Apply update
    const updated = await updater(current);

    // Ensure directory exists
    if (!existsSync(configuration.happyHomeDir)) {
      await mkdir(configuration.happyHomeDir, { recursive: true });
    }

    // Write atomically using rename
    await writeFile(tmpFile, JSON.stringify(updated, null, 2));
    await rename(tmpFile, configuration.settingsFile); // Atomic on POSIX

    return updated;
  } finally {
    // Release lock
    await fileHandle.close();
    await unlink(lockFile).catch(() => { }); // Remove lock file
  }
}

//
// Authentication
//

const credentialsSchema = z.object({
  token: z.string(),
  secret: z.string().base64().nullish(), // Legacy
  encryption: z.object({
    publicKey: z.string().base64(),
    machineKey: z.string().base64()
  }).nullish()
})

export type Credentials = {
  token: string,
  encryption: {
    type: 'legacy', secret: Uint8Array
  } | {
    type: 'dataKey', publicKey: Uint8Array, machineKey: Uint8Array
  }
}

export async function readCredentials(): Promise<Credentials | null> {
  if (!existsSync(configuration.privateKeyFile)) {
    return null
  }
  try {
    const keyBase64 = (await readFile(configuration.privateKeyFile, 'utf8'));
    const credentials = credentialsSchema.parse(JSON.parse(keyBase64));
    if (credentials.secret) {
      return {
        token: credentials.token,
        encryption: {
          type: 'legacy',
          secret: new Uint8Array(Buffer.from(credentials.secret, 'base64'))
        }
      };
    } else if (credentials.encryption) {
      return {
        token: credentials.token,
        encryption: {
          type: 'dataKey',
          publicKey: new Uint8Array(Buffer.from(credentials.encryption.publicKey, 'base64')),
          machineKey: new Uint8Array(Buffer.from(credentials.encryption.machineKey, 'base64'))
        }
      }
    }
  } catch {
    return null
  }
  return null
}

export async function writeCredentialsLegacy(credentials: { secret: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  await writeFile(configuration.privateKeyFile, JSON.stringify({
    secret: encodeBase64(credentials.secret),
    token: credentials.token
  }, null, 2));
}

export async function writeCredentialsDataKey(credentials: { publicKey: Uint8Array, machineKey: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  await writeFile(configuration.privateKeyFile, JSON.stringify({
    encryption: { publicKey: encodeBase64(credentials.publicKey), machineKey: encodeBase64(credentials.machineKey) },
    token: credentials.token
  }, null, 2));
}

export async function clearCredentials(): Promise<void> {
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined
  }));
}

/**
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return null;
    }
    const content = await readFile(configuration.daemonStateFile, 'utf-8');
    return JSON.parse(content) as DaemonLocallyPersistedState;
  } catch (error) {
    // State corrupted somehow :(
    console.error(`[PERSISTENCE] Daemon state file corrupted: ${configuration.daemonStateFile}`, error);
    return null;
  }
}

/**
 * Write daemon state to local file (synchronously for atomic operation)
 */
export function writeDaemonState(state: DaemonLocallyPersistedState): void {
  writeFileSync(configuration.daemonStateFile, JSON.stringify(state, null, 2), 'utf-8');
}

/**
 * Clean up daemon state file and lock file
 */
export async function clearDaemonState(): Promise<void> {
  if (existsSync(configuration.daemonStateFile)) {
    await unlink(configuration.daemonStateFile);
  }
  // Also clean up lock file if it exists (for stale cleanup)
  if (existsSync(configuration.daemonLockFile)) {
    try {
      await unlink(configuration.daemonLockFile);
    } catch {
      // Lock file might be held by running daemon, ignore error
    }
  }
}

/**
 * Acquire an exclusive lock file for the daemon.
 * The lock file proves the daemon is running and prevents multiple instances.
 * Returns the file handle to hold for the daemon's lifetime, or null if locked.
 */
export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200
): Promise<FileHandle | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // O_EXCL ensures we only create if it doesn't exist (atomic lock acquisition)
      const fileHandle = await open(
        configuration.daemonLockFile,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
      );
      // Write PID to lock file for debugging
      await fileHandle.writeFile(String(process.pid));
      return fileHandle;
    } catch (error: any) {
      if (error.code === 'EEXIST') {
        // Lock file exists, check if process is still running
        try {
          const lockPid = readFileSync(configuration.daemonLockFile, 'utf-8').trim();
          if (lockPid && !isNaN(Number(lockPid))) {
            try {
              process.kill(Number(lockPid), 0); // Check if process exists
            } catch {
              // Process doesn't exist, remove stale lock
              unlinkSync(configuration.daemonLockFile);
              continue; // Retry acquisition
            }
          }
        } catch {
          // Can't read lock file, might be corrupted
        }
      }

      if (attempt === maxAttempts) {
        return null;
      }
      const delayMs = attempt * delayIncrementMs;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

/**
 * Release daemon lock by closing handle and deleting lock file
 */
export async function releaseDaemonLock(lockHandle: FileHandle): Promise<void> {
  try {
    await lockHandle.close();
  } catch { }

  try {
    if (existsSync(configuration.daemonLockFile)) {
      unlinkSync(configuration.daemonLockFile);
    }
  } catch { }
}

// ─── Session persistence (survives daemon restarts) ───

export type PersistedSession = {
  encryptionKey: string;
  encryptionVariant: 'legacy' | 'dataKey';
  seq: number;
  metadataVersion: number;
  agentStateVersion: number;
  metadata: Metadata;
  savedAt: number;
};

type SessionsFile = {
  sessions: Record<string, PersistedSession>;
  [key: string]: unknown;
};

const SESSION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export type SessionPersistenceOptions = { strict?: boolean };
const sessionObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonnegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const checkpointString = (value: unknown, limit = 256): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\r\n]/.test(value);

function validPersistedSession(value: unknown): value is PersistedSession {
  return sessionObject(value) && typeof value.encryptionKey === 'string' && value.encryptionKey.length > 0
    && ['legacy', 'dataKey'].includes(String(value.encryptionVariant)) && nonnegativeInteger(value.seq)
    && nonnegativeInteger(value.metadataVersion) && nonnegativeInteger(value.agentStateVersion)
    && typeof value.savedAt === 'number' && Number.isFinite(value.savedAt) && value.savedAt >= 0
    && sessionObject(value.metadata);
}

/** Startup hints expire; an ordinary sleeping worker's only local resume key must not. */
function retainedHibernationCheckpoint(session: PersistedSession, now: number): boolean {
  const metadata = session.metadata;
  const marker = metadata.workerLifecycle;
  if (metadata.startedBy !== 'daemon' || !(metadata.flavor === 'codex' && checkpointString(metadata.codexThreadId)
    || metadata.flavor === 'antigravity' && validAcpId(metadata.acpSessionId))
    || !checkpointString(metadata.machineId) || !checkpointString(metadata.path, 32_768)
    || metadata.application || metadata.delegatedTask || (metadata as Metadata & { conversationDeletePlan?: unknown }).conversationDeletePlan
    || ['archived', 'archiveRequested'].includes(metadata.lifecycleState ?? '') || !sessionObject(marker)
    || !['hibernating', 'hibernated'].includes(String(marker.state)) || !checkpointString(marker.token)
    || !nonnegativeInteger(marker.pid) || marker.pid <= 0 || metadata.hostPid !== marker.pid
    || typeof marker.since !== 'number' || !Number.isFinite(marker.since) || marker.since < 0 || marker.since > now
    || !['idle-timeout', 'idle-limit', 'orphan-guard'].includes(String(marker.reason))
    || !nonnegativeInteger(marker.resumeAfterSeq) || marker.resumeAfterSeq > session.seq
    || !/^[A-Za-z0-9+/_-]{43}=?$/.test(session.encryptionKey) || decodeBase64(session.encryptionKey).length !== 32) return false;
  if (marker.processIdentity !== undefined) {
    const identity = marker.processIdentity;
    if (!sessionObject(identity) || typeof identity.startedAt !== 'string' || !Number.isFinite(Date.parse(identity.startedAt))
      || typeof identity.commandDigest !== 'string' || !/^[a-f0-9]{64}$/.test(identity.commandDigest)) return false;
  }
  return true;
}

function readSessionIndex(): { document: SessionsFile; raw?: string } {
  let raw: string;
  try { raw = readFileSync(configuration.sessionsFile, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { document: { sessions: {} } };
    throw error;
  }
  let document: unknown;
  try { document = JSON.parse(raw); }
  catch { throw new Error('Persisted session index is not valid JSON'); }
  if (!sessionObject(document) || !sessionObject(document.sessions)
    || Object.values(document.sessions).some(value => !validPersistedSession(value))) {
    throw new Error('Persisted session index has an invalid structure');
  }
  return { document: document as SessionsFile, raw };
}

function retainedSessions(document: SessionsFile): Record<string, PersistedSession> {
  const now = Date.now();
  return Object.fromEntries(Object.entries(document.sessions).filter(([, session]) =>
    now - session.savedAt < SESSION_MAX_AGE_MS || retainedHibernationCheckpoint(session, now)));
}

export function readPersistedSessions(options: SessionPersistenceOptions = {}): Record<string, PersistedSession> {
  try {
    return retainedSessions(readSessionIndex().document);
  } catch (error) {
    if (options.strict) throw error;
    return {};
  }
}

export function persistSession(sessionId: string, session: PersistedSession, options: SessionPersistenceOptions = {}): void {
  let temporary: string | undefined;
  let temporaryCreated = false;
  try {
    if (!checkpointString(sessionId) || !validPersistedSession(session)) throw new Error('Invalid session checkpoint');
    const target = JSON.stringify(session);
    const checkpoint: unknown = JSON.parse(target);
    if (!validPersistedSession(checkpoint)) throw new Error('Invalid serialized session checkpoint');
    // Even quiet callers must not replace a corrupt/unreadable index with an
    // empty cache. Strict callers receive the failure and must retain the worker.
    const original = readSessionIndex();
    const sessions = retainedSessions(original.document);
    Object.defineProperty(sessions, sessionId, { value: checkpoint, enumerable: true, writable: true, configurable: true });
    const encoded = JSON.stringify({ ...original.document, sessions }, null, 2);
    temporary = `${configuration.sessionsFile}.${process.pid}.${randomUUID()}.tmp`;
    const handle = openSync(temporary, 'wx', 0o600);
    temporaryCreated = true;
    try { writeFileSync(handle, encoded, 'utf8'); fsyncSync(handle); }
    finally { closeSync(handle); }
    if (readFileSync(temporary, 'utf8') !== encoded) throw new Error('Session checkpoint temporary readback failed');
    let current: string | undefined;
    try { current = readFileSync(configuration.sessionsFile, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (current !== original.raw) throw new Error('Session index changed before checkpoint replacement');
    renameSync(temporary, configuration.sessionsFile);
    temporaryCreated = false;
    const stored = readSessionIndex().document.sessions;
    if (!Object.hasOwn(stored, sessionId) || JSON.stringify(stored[sessionId]) !== target) {
      throw new Error('Session checkpoint readback did not match target');
    }
  } catch (error) {
    if (options.strict) throw error;
    // Parsing failures can contain key material in their original messages.
    logger.debug('[PERSISTENCE] Failed to persist session checkpoint', { errorCode: (error as NodeJS.ErrnoException)?.code ?? 'session-persistence-failed' });
  } finally {
    if (temporaryCreated && temporary) {
      try { unlinkSync(temporary); } catch { /* Preserve an unremovable owned temp for diagnosis. */ }
    }
  }
}

