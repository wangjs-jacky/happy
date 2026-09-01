import { describe, expect, it, vi } from 'vitest';

import type { EmptySessionDeletionResult } from '@/api/api';
import type { TrackedSession } from './types';
import { createStopTrackedSession } from './stopTrackedSession';

function daemonSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    startedBy: 'daemon',
    happySessionId: 'happy-session-123',
    pid: 123,
    childProcess: {
      kill: vi.fn(),
    } as unknown as TrackedSession['childProcess'],
    ...overrides,
  };
}

describe('createStopTrackedSession', () => {
  it('stops and untracks a daemon session before requesting guarded empty deletion', async () => {
    const session = daemonSession();
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn(async () => {
      expect(session.childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
      expect(sessions.has(session.pid)).toBe(false);
      return 'deleted' as const;
    });
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    await expect(stopSession('happy-session-123')).resolves.toBe(true);
    expect(deleteEmptySession).toHaveBeenCalledWith('happy-session-123');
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
    const session = daemonSession({ happySessionId: undefined });
    const sessions = new Map([[session.pid, session]]);
    const deleteEmptySession = vi.fn();
    const stopSession = createStopTrackedSession({ sessions, deleteEmptySession });

    await expect(stopSession('PID-123')).resolves.toBe(true);
    expect(deleteEmptySession).not.toHaveBeenCalled();
  });

  it.each(['not-empty', 'not-found', 'failed'] as EmptySessionDeletionResult[])(
    'preserves a successful stop when guarded deletion returns %s',
    async (cleanupResult) => {
      const session = daemonSession();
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
