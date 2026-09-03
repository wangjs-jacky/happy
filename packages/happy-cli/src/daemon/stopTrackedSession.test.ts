import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EmptySessionDeletionResult } from '@/api/api';
import type { TrackedSession } from './types';
import { createStopTrackedSession } from './stopTrackedSession';

function fakeChildProcess(options: {
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  killResult?: boolean;
  killError?: Error;
} = {}): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperties(child, {
    exitCode: { value: options.exitCode ?? null, writable: true },
    signalCode: { value: options.signalCode ?? null, writable: true },
  });
  child.kill = vi.fn(() => {
    if (options.killError) throw options.killError;
    return options.killResult ?? true;
  });
  return child;
}

function daemonSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    startedBy: 'daemon',
    happySessionId: 'happy-session-123',
    pid: 123,
    childProcess: fakeChildProcess(),
    ...overrides,
  };
}

describe('createStopTrackedSession', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for delayed process exit before requesting guarded empty deletion', async () => {
    const session = daemonSession();
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn(async () => {
      expect(session.childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
      expect(sessions.has(session.pid)).toBe(false);
      return 'deleted' as const;
    });
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    const stopPromise = stopSession('happy-session-123');
    expect(deleteEmptySession).not.toHaveBeenCalled();

    session.childProcess?.emit('exit', 0, null);

    await expect(stopPromise).resolves.toBe(true);
    expect(deleteEmptySession).toHaveBeenCalledWith('happy-session-123');
  });

  it('treats an already-exited daemon child as confirmed before cleanup', async () => {
    const childProcess = fakeChildProcess({ exitCode: 0 });
    const session = daemonSession({ childProcess });
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn().mockResolvedValue('deleted');
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    await expect(stopSession('happy-session-123')).resolves.toBe(true);
    expect(childProcess.kill).not.toHaveBeenCalled();
    expect(deleteEmptySession).toHaveBeenCalledWith('happy-session-123');
  });

  it('skips cleanup when SIGTERM returns false while the child is still running', async () => {
    const session = daemonSession({ childProcess: fakeChildProcess({ killResult: false }) });
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn();
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    await expect(stopSession('happy-session-123')).resolves.toBe(true);
    expect(deleteEmptySession).not.toHaveBeenCalled();
  });

  it('skips cleanup when SIGTERM throws while the child is still running', async () => {
    const session = daemonSession({
      childProcess: fakeChildProcess({ killError: new Error('signal failed') }),
    });
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn();
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    await expect(stopSession('happy-session-123')).resolves.toBe(true);
    expect(deleteEmptySession).not.toHaveBeenCalled();
  });

  it('skips cleanup when child exit confirmation times out', async () => {
    vi.useFakeTimers();
    const session = daemonSession();
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn();
    const stopOptions = {
      sessions,
      deleteEmptySession,
      terminationTimeoutMs: 10,
    };
    const stopSession = createStopTrackedSession(stopOptions);

    const stopPromise = stopSession('happy-session-123');
    await vi.advanceTimersByTimeAsync(10);

    await expect(stopPromise).resolves.toBe(true);
    expect(deleteEmptySession).not.toHaveBeenCalled();
  });

  it('never requests automatic deletion for a terminal-started session', async () => {
    const session = daemonSession({
      startedBy: 'happy directly - likely by user from terminal',
      childProcess: undefined,
    });
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn();
    const killProcess = vi.fn();
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession, killProcess });

    await expect(stopSession('happy-session-123')).resolves.toBe(true);
    expect(killProcess).toHaveBeenCalledWith(123, 'SIGTERM');
    expect(deleteEmptySession).not.toHaveBeenCalled();
  });

  it('does not request deletion until a daemon session has a real Happy session id', async () => {
    const session = daemonSession({
      happySessionId: undefined,
      childProcess: fakeChildProcess({ exitCode: 0 }),
    });
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn();
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    await expect(stopSession('PID-123')).resolves.toBe(true);
    expect(deleteEmptySession).not.toHaveBeenCalled();
  });

  it.each(['not-empty', 'not-found', 'failed'] as EmptySessionDeletionResult[])(
    'preserves a successful stop when guarded deletion returns %s',
    async (cleanupResult) => {
      const session = daemonSession({ childProcess: fakeChildProcess({ exitCode: 0 }) });
      const sessions = new Map([[session.pid, session]]);
      const stopSession = createStopTrackedSession({
        sessions,
        deleteEmptySession: vi.fn().mockResolvedValue(cleanupResult),
      });

      await expect(stopSession('happy-session-123')).resolves.toBe(true);
      expect(sessions.has(session.pid)).toBe(false);
    },
  );
});
