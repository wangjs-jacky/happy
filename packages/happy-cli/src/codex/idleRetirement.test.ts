import { describe, expect, it, vi } from 'vitest';
import { retireIdleCodexWorker } from './idleRetirement';

function fixture() {
    const order: string[] = [];
    const options = {
        idle: vi.fn(() => true),
        freeze: () => { order.push('freeze'); }, cancel: () => { order.push('cancel'); },
        cursor: () => 17,
        prepare: vi.fn(async () => { order.push('prepare'); return true; }),
        persist: vi.fn(async (cursor: number) => { order.push(`persist:${cursor}`); }),
        retain: vi.fn(async () => { order.push('retain'); }),
        exit: () => { order.push('exit'); },
    };
    return { order, options };
}
describe('Codex idle handoff', () => {
    it('freezes synchronously and checkpoints the pre-freeze cursor before exiting', async () => {
        const { order, options } = fixture();
        const retiring = retireIdleCodexWorker(options);
        expect(order[0]).toBe('freeze');
        expect(await retiring).toBe(true);
        expect(order).toEqual(['freeze', 'prepare', 'persist:17', 'retain', 'exit']);
    });
    it('keeps a busy worker untouched', async () => {
        const { order, options } = fixture(); options.idle.mockReturnValue(false);
        expect(await retireIdleCodexWorker(options)).toBe(false);
        expect(order).toEqual([]);
    });
    it('unfreezes on unavailable wake or failed metadata persistence', async () => {
        for (const fail of ['prepare', 'persist', 'retain'] as const) {
            const { order, options } = fixture(); options[fail].mockRejectedValueOnce(new Error('offline'));
            expect(await retireIdleCodexWorker(options)).toBe(false);
            expect(order.at(-1)).toBe('cancel'); expect(order).not.toContain('exit');
        }
    });

    it('keeps the cursor captured synchronously even when preparation spans later input', async () => {
        const { options } = fixture();
        let receiveCursor = 17;
        let ready!: (value: boolean) => void;
        options.cursor = () => receiveCursor;
        options.prepare.mockImplementation(() => new Promise(resolve => { ready = resolve; }));
        const retiring = retireIdleCodexWorker(options);
        receiveCursor = 29;
        ready(true);
        expect(await retiring).toBe(true);
        expect(options.persist).toHaveBeenCalledExactlyOnceWith(17);
    });

    it('does not return a cancelled handoff until its asynchronous marker rollback finishes', async () => {
        const { order, options } = fixture();
        options.retain.mockRejectedValueOnce(new Error('daemon offline'));
        let release!: () => void;
        let rolledBack = false;
        const retiring = retireIdleCodexWorker({ ...options, cancel: () => new Promise<void>(resolve => {
            order.push('cancel'); release = () => { rolledBack = true; resolve(); };
        }) });
        let completed = false;
        void retiring.then(() => { completed = true; });
        await vi.waitFor(() => expect(order.at(-1)).toBe('cancel'));
        expect(completed).toBe(false);
        release();
        expect(await retiring).toBe(false);
        expect(rolledBack).toBe(true);
        expect(order).not.toContain('exit');
    });

    it('does not checkpoint or exit if the daemon declines wake capability', async () => {
        const { order, options } = fixture();
        options.prepare.mockResolvedValueOnce(false);
        expect(await retireIdleCodexWorker(options)).toBe(false);
        expect(options.persist).not.toHaveBeenCalled();
        expect(options.retain).not.toHaveBeenCalled();
        expect(order).toEqual(['freeze', 'cancel']);
    });
});
