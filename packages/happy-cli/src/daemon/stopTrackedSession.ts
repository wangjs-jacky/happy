import type { EmptySessionDeletionResult } from '@/api/api';
import { logger } from '@/ui/logger';
import type { TrackedSession } from './types';

export function createStopTrackedSession(options: {
  sessions: Map<number, TrackedSession>;
  deleteEmptySession: (sessionId: string) => Promise<EmptySessionDeletionResult>;
  killProcess?: (pid: number, signal: NodeJS.Signals) => unknown;
}): (sessionId: string) => Promise<boolean> {
  const killProcess = options.killProcess ?? process.kill.bind(process);

  return async (sessionId: string): Promise<boolean> => {
    logger.debug(`[DAEMON RUN] Attempting to stop session ${sessionId}`);

    for (const [pid, session] of options.sessions.entries()) {
      const matchesHappySession = session.happySessionId === sessionId;
      const matchesPid = sessionId.startsWith('PID-')
        && pid === parseInt(sessionId.replace('PID-', ''), 10);
      if (!matchesHappySession && !matchesPid) {
        continue;
      }

      if (session.startedBy === 'daemon' && session.childProcess) {
        try {
          session.childProcess.kill('SIGTERM');
          logger.debug(`[DAEMON RUN] Sent SIGTERM to daemon-spawned session ${sessionId}`);
        } catch (error) {
          logger.debug(`[DAEMON RUN] Failed to kill session ${sessionId}:`, error);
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

      if (session.startedBy === 'daemon' && session.happySessionId) {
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
