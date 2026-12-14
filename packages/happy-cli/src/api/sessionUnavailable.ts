export type SessionUnavailableEvent = {
    sessionId: string;
    status: 404 | 410;
    reason: 'not-found' | 'gone';
};

export class SessionUnavailableError extends Error {
    constructor(readonly detail: SessionUnavailableEvent) {
        super(`Session ${detail.sessionId} is unavailable (HTTP ${detail.status})`);
        this.name = 'SessionUnavailableError';
    }
}

/** Only call at the exact, authenticated session-message HTTP boundary. A
 * generic proxy/route 404, attachment miss or auth/network error is not proof
 * that this session has disappeared. Keep the server's ownership semantics:
 * a session no longer accessible to this account is unavailable to its worker. */
export function sessionUnavailableFromResponse(error: unknown, sessionId: string): SessionUnavailableError | null {
    if (!error || typeof error !== 'object' || !('response' in error)) return null;
    const response = error.response as { status?: unknown; data?: { error?: unknown } } | undefined;
    const status = response?.status;
    if ((status !== 404 && status !== 410) || response?.data?.error !== 'Session not found') return null;
    return new SessionUnavailableError({ sessionId, status, reason: status === 404 ? 'not-found' : 'gone' });
}
