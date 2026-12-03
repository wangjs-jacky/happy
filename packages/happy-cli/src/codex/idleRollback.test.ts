import { describe, expect, it, vi } from 'vitest';
import { EventRetriedIdleRollback } from './idleRollback';

describe('idle checkpoint rollback after a network outage', () => {
    it('retains frozen input after a failed rollback and retries once on a real connection event', async () => {
        const rollback = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
        const owner = new EventRetriedIdleRollback(rollback);
        await expect(owner.request()).rejects.toThrow('offline');
        expect(owner.pending).toBe(true);
        expect(rollback).toHaveBeenCalledTimes(1);
        await owner.connectionEvent();
        expect(rollback).toHaveBeenCalledTimes(2);
        expect(owner.pending).toBe(false);
        await owner.connectionEvent();
        expect(rollback).toHaveBeenCalledTimes(2);
    });

    it('coalesces connection events during a timed-out write into one follow-up', async () => {
        let fail!: (error: Error) => void;
        const rollback = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
            .mockResolvedValue(undefined);
        const owner = new EventRetriedIdleRollback(rollback);
        const first = owner.request();
        void owner.connectionEvent().catch(() => {});
        void owner.connectionEvent().catch(() => {});
        fail(new Error('deadline'));
        await expect(first).rejects.toThrow('deadline');
        await new Promise(resolve => setImmediate(resolve));
        expect(rollback).toHaveBeenCalledTimes(2);
        expect(owner.pending).toBe(false);
    });

    it('does not retry without another event and stops after disposal', async () => {
        const rollback = vi.fn().mockRejectedValue(new Error('offline'));
        const owner = new EventRetriedIdleRollback(rollback);
        await owner.request().catch(() => {});
        await new Promise(resolve => setImmediate(resolve));
        expect(rollback).toHaveBeenCalledTimes(1);
        owner.dispose();
        await owner.connectionEvent();
        expect(rollback).toHaveBeenCalledTimes(1);
    });
});
