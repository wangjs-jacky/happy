export type IdleRetirementReason = 'idle-timeout' | 'idle-limit' | 'orphan-guard';
export type IdleSnapshot = { phase: 'busy' | 'idle' | 'hibernating'; revision: number; idleSince?: number };

/** All decisions are serialized on the worker's own event loop. No process-table idle inference. */
export class WorkerIdleLifecycle {
    private state: IdleSnapshot = { phase: 'busy', revision: 0 };
    private timer?: ReturnType<typeof setTimeout>;
    private disposed = false;
    constructor(private readonly options: {
        idleMs: number;
        retire: (reason: IdleRetirementReason) => Promise<boolean>;
        changed?: (state: IdleSnapshot) => void;
        now?: () => number;
    }) {}

    snapshot(): IdleSnapshot { return { ...this.state }; }

    update(eligible: boolean): void {
        if (this.disposed || this.state.phase === 'hibernating') return;
        const phase = eligible ? 'idle' : 'busy';
        if (this.state.phase === phase) return;
        this.clearTimer();
        this.state = { phase, revision: this.state.revision + 1,
            ...(eligible ? { idleSince: (this.options.now ?? Date.now)() } : {}) };
        this.options.changed?.(this.snapshot());
        if (eligible && this.options.idleMs > 0) {
            const revision = this.state.revision;
            this.timer = setTimeout(() => { void this.request(revision, 'idle-timeout'); }, this.options.idleMs);
            this.timer.unref?.();
        }
    }

    async request(revision: number, reason: IdleRetirementReason): Promise<boolean> {
        if (this.disposed || this.state.phase !== 'idle' || this.state.revision !== revision) return false;
        this.clearTimer();
        this.state = { ...this.state, phase: 'hibernating', revision: this.state.revision + 1 };
        this.options.changed?.(this.snapshot());
        let accepted = false;
        try { accepted = await this.options.retire(reason); }
        catch { /* Keep the worker if the handoff or persistence cannot be confirmed. */ }
        if (!accepted && !this.disposed) {
            this.state = { phase: 'busy', revision: this.state.revision + 1 };
            this.options.changed?.(this.snapshot());
            // An external event must re-arm eligibility. A failed handoff never
            // turns into periodic retries or an unsafe forced process kill.
        }
        return accepted;
    }

    dispose(): void { this.disposed = true; this.clearTimer(); }
    private clearTimer() { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
}

const DEFAULT_IDLE_LIMIT = 25;

export function workerIdleLimit(setting?: string): number {
    const value = setting?.trim();
    if (!value || !/^\d+$/.test(value)) return DEFAULT_IDLE_LIMIT;
    const count = Number(value);
    return Number.isSafeInteger(count) ? count : DEFAULT_IDLE_LIMIT;
}

export function selectIdleWorkers<T extends { phase: string; idleSince?: number }>(workers: T[], limit: number): T[] {
    const idle = workers.filter(worker => worker.phase === 'idle' && Number.isFinite(worker.idleSince))
        .sort((a, b) => a.idleSince! - b.idleSince!);
    return idle.slice(0, Math.max(0, idle.length - Math.max(0, limit)));
}
