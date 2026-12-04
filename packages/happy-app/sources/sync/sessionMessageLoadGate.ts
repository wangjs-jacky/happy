/** Prevents repeated mount/visibility notifications from queueing duplicate loads. */
export class SessionMessageLoadGate {
    private readonly epochs = new Map<string, number>();
    private readonly activeLoads = new Map<string, number>();

    tryStart(sessionId: string): number | null {
        const epoch = this.currentEpoch(sessionId);
        if (this.activeLoads.get(sessionId) === epoch) {
            return null;
        }
        this.activeLoads.set(sessionId, epoch);
        return epoch;
    }

    finish(sessionId: string, epoch: number): void {
        if (this.activeLoads.get(sessionId) === epoch) {
            this.activeLoads.delete(sessionId);
        }
    }

    invalidate(sessionId: string): void {
        this.epochs.set(sessionId, this.currentEpoch(sessionId) + 1);
        this.activeLoads.delete(sessionId);
    }

    currentEpoch(sessionId: string): number {
        return this.epochs.get(sessionId) ?? 0;
    }

    isCurrent(sessionId: string, epoch: number): boolean {
        return this.currentEpoch(sessionId) === epoch;
    }
}
