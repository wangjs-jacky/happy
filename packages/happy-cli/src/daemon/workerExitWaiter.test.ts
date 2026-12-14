import { afterEach, expect, it, vi } from 'vitest';
import { WorkerExitWaiter } from './workerExitWaiter';
afterEach(() => vi.useRealTimers());
it('waits for the original exit even when presence already says offline', async () => {
    const owner = new WorkerExitWaiter(); const probe = vi.fn(async () => true);
    const waiting = owner.wait(123, probe); let settled = false; void waiting.then(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    owner.exited(456); await Promise.resolve(); expect(settled).toBe(false);
    owner.exited(123); await expect(waiting).resolves.toBe(true); expect(probe).toHaveBeenCalledTimes(1);
});
it('does not lose an exit arriving while the one lifetime probe is pending', async () => {
    const owner = new WorkerExitWaiter(); let probe!: (alive: boolean) => void;
    const waiting = owner.wait(123, () => new Promise(resolve => { probe = resolve; }));
    owner.exited(123); await expect(waiting).resolves.toBe(true); probe(true);
});
it('times out without probing again and disposes pending receipts', async () => {
    vi.useFakeTimers(); const owner = new WorkerExitWaiter(); const probe = vi.fn(async () => true);
    const waiting = owner.wait(123, probe, 1000); await vi.advanceTimersByTimeAsync(1000);
    await expect(waiting).resolves.toBe(false); expect(probe).toHaveBeenCalledTimes(1);
    const stopped = owner.wait(456, probe); owner.dispose(); await expect(stopped).resolves.toBe(false);
});
