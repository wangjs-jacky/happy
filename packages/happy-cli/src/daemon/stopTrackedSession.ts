import type { EmptySessionDeletionResult } from '@/api/api';
import { logger } from '@/ui/logger';
import type { TrackedSession } from './types';

const DEFAULT_TERMINATION_TIMEOUT_MS = 5_000;

type TerminationConfirmation =
  | { confirmed: true }
  | { confirmed: false; reason: string };

function hasExited(childProcess: NonNullable<TrackedSession['childProcess']>): boolean {
  return childProcess.exitCode !== null || childProcess.signalCode !== null;
}

async function terminateAndConfirm(
  childProcess: NonNullable<TrackedSession['childProcess']>,
  timeoutMs: number,
): Promise<TerminationConfirmation> {
  if (hasExited(childProcess)) {
    return { confirmed: true };
  }

  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  let resolveConfirmation!: (result: TerminationConfirmation) => void;
  const confirmation = new Promise<TerminationConfirmation>((resolve) => {
    resolveConfirmation = resolve;
  });
  const finish = (result: TerminationConfirmation) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    childProcess.off('exit', onExit);
    resolveConfirmation(result);
  };
  const onExit = () => finish({ confirmed: true });

  childProcess.once('exit', onExit);

  try {
    const signalSent = childProcess.kill('SIGTERM');
    if (hasExited(childProcess)) {
      finish({ confirmed: true });
    } else if (!signalSent) {
      finish({ confirmed: false, reason: 'SIGTERM returned false while the child was still running' });
    }
  } catch (error) {
    if (hasExited(childProcess)) {
      finish({ confirmed: true });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      finish({ confirmed: false, reason: `SIGTERM threw while the child was still running: ${message}` });
    }
  }

  if (!settled) {
    timer = setTimeout(() => {
      finish(hasExited(childProcess)
        ? { confirmed: true }
        : { confirmed: false, reason: `child exit was not confirmed within ${timeoutMs}ms` });
    }, timeoutMs);
  }

  return confirmation;
}

export function createStopTrackedSession(options: {
  sessions: Map<number, TrackedSession>;
  deleteEmptySession: (sessionId: string) => Promise<EmptySessionDeletionResult>;
  killProcess?: (pid: number, signal: NodeJS.Signals) => unknown;
  terminationTimeoutMs?: number;
}): (sessionId: string) => Promise<boolean> {
  const killProcess = options.killProcess ?? process.kill.bind(process);
  const terminationTimeoutMs = options.terminationTimeoutMs ?? DEFAULT_TERMINATION_TIMEOUT_MS;

  return async (sessionId: string): Promise<boolean> => {
    logger.debug(`[DAEMON RUN] Attempting to stop session ${sessionId}`);

    for (const [pid, session] of options.sessions.entries()) {
      const matchesHappySession = session.happySessionId === sessionId;
      const matchesPid = sessionId.startsWith('PID-')
        && pid === parseInt(sessionId.replace('PID-', ''), 10);
      if (!matchesHappySession && !matchesPid) {
        continue;
      }

      let termination: TerminationConfirmation = {
        confirmed: false,
        reason: 'daemon child process handle was unavailable',
      };

      if (session.startedBy === 'daemon' && session.childProcess) {
        termination = await terminateAndConfirm(session.childProcess, terminationTimeoutMs);
        if (termination.confirmed) {
          logger.debug(`[DAEMON RUN] Confirmed termination of daemon-spawned session ${sessionId}`);
        } else {
          logger.debug(
            `[DAEMON RUN] Skipping guarded cleanup for session ${sessionId}: ${termination.reason}`,
          );
        }
      } else {
        try {
          killProcess(pid, 'SIGTERM');
          logger.debug(`[DAEMON RUN] Sent SIGTERM to external session PID ${pid}`);
        } catch (error) {
          logger.debug(`[DAEMON RUN] Failed to kill external session PID ${pid}:`, error);
        }
      }

      options.sessions.delete(pid);
      logger.debug(`[DAEMON RUN] Removed session ${sessionId} from tracking`);

      if (session.startedBy === 'daemon' && session.happySessionId && termination.confirmed) {
        let cleanupResult: EmptySessionDeletionResult;
        try {
          cleanupResult = await options.deleteEmptySession(session.happySessionId);
        } catch (error) {
          cleanupResult = 'failed';
          logger.debug(`[DAEMON RUN] Guarded cleanup threw for session ${session.happySessionId}:`, error);
        }
        logger.debug(`[DAEMON RUN] Guarded cleanup for session ${session.happySessionId}: ${cleanupResult}`);
      }

      return true;
    }

    logger.debug(`[DAEMON RUN] Session ${sessionId} not found`);
    return false;
  };
}
