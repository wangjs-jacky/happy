/** A failed rollback keeps delivery frozen. Only a new connection/handoff event
 * can retry it; events during an in-flight write coalesce into one follow-up. */
export class EventRetriedIdleRollback {
    private requested = false;
    private disposed = false;
    private epoch = 0;
    private inFlight?: Promise<void>;
    constructor(private readonly rollback: () => Promise<void>) {}
    get pending() { return this.requested; }
    request(): Promise<void> {
        if (this.disposed) return Promise.resolve();
        this.requested = true;
        return this.run();
    }
    connectionEvent(): Promise<void> {
        if (this.disposed) return Promise.resolve();
        this.epoch++;
        return this.requested ? this.run() : Promise.resolve();
    }
    private run(): Promise<void> {
        if (this.inFlight) return this.inFlight;
        const epoch = this.epoch;
        const operation = (async () => {
            await this.rollback();
            this.requested = false;
        })().finally(() => {
            if (this.inFlight === operation) this.inFlight = undefined;
            if (!this.disposed && this.requested && this.epoch !== epoch) void this.run().catch(() => {});
        });
        this.inFlight = operation;
        return operation;
    }
    dispose() { this.disposed = true; }
}
