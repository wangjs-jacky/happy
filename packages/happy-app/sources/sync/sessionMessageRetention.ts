/**
 * Tracks recently viewed sessions whose decrypted messages may stay in memory.
 * Message history is intentionally memory-only, so a small LRU keeps navigation
 * fast without letting every session opened during a long browser run accumulate.
 */
export class SessionMessageRetention {
    private readonly recentSessionIds = new Map<string, true>();

    constructor(private readonly limit: number) {
        if (!Number.isInteger(limit) || limit < 1) {
            throw new Error('Session message retention limit must be a positive integer');
        }
    }

    touch(sessionId: string): string[] {
        this.recentSessionIds.delete(sessionId);
        this.recentSessionIds.set(sessionId, true);

        const evicted: string[] = [];
        while (this.recentSessionIds.size > this.limit) {
            const oldestSessionId = this.recentSessionIds.keys().next().value;
            if (oldestSessionId === undefined) break;
            this.recentSessionIds.delete(oldestSessionId);
            evicted.push(oldestSessionId);
        }
        return evicted;
    }

    remove(sessionId: string): void {
        this.recentSessionIds.delete(sessionId);
    }

    clear(): void {
        this.recentSessionIds.clear();
    }
}
