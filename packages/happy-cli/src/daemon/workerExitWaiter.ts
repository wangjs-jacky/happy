/** Cooperative retirement can outlive its presence update. Wait for one actual
 * exit receipt, with one lifetime probe and a deadline; never poll or signal. */
export class WorkerExitWaiter {
    private disposed = false;
    private waiters = new Map<number, Set<(exited: boolean) => void>>();
    wait(pid: number, alive: () => Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
        if (this.disposed) return Promise.resolve(false);
        return new Promise(resolve => {
            const finish = (exited: boolean) => {
                clearTimeout(deadline);
                const set = this.waiters.get(pid); set?.delete(finish);
                if (!set?.size) this.waiters.delete(pid);
                resolve(exited);
            };
            const deadline = setTimeout(() => finish(false), timeoutMs);
            deadline.unref?.();
            const set = this.waiters.get(pid) ?? new Set(); set.add(finish); this.waiters.set(pid, set);
            void alive().then(stillAlive => { if (!stillAlive) finish(true); }).catch(() => finish(false));
        });
    }
    exited(pid: number) { for (const finish of [...(this.waiters.get(pid) ?? [])]) finish(true); }
    dispose() { this.disposed = true; for (const set of [...this.waiters.values()]) for (const finish of [...set]) finish(false); }
}
