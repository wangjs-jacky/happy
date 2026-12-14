import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerIdleLifecycle, selectIdleWorkers, workerIdleLimit } from './workerLifecycle';

afterEach(() => vi.useRealTimers());

describe('cooperative idle retirement', () => {
    it('arms a single deadline after ready, and never retires busy work', async () => {
        vi.useFakeTimers();
        const retire = vi.fn(async () => true);
        const state = new WorkerIdleLifecycle({ idleMs: 1000, retire });
        await vi.advanceTimersByTimeAsync(2000);
        expect(retire).not.toHaveBeenCalled();
        state.update(true);
        await vi.advanceTimersByTimeAsync(500);
        state.update(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(retire).not.toHaveBeenCalled();
        state.update(true);
        await vi.advanceTimersByTimeAsync(999);
        expect(retire).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(retire).toHaveBeenCalledWith('idle-timeout');
        state.dispose();
    });

    it('does not renew idle age on duplicate status events; rejects a stale retirement revision', async () => {
        vi.useFakeTimers();
        const retire = vi.fn(async () => true);
        const state = new WorkerIdleLifecycle({ idleMs: 1000, retire });
        state.update(true);
        const old = state.snapshot();
        await vi.advanceTimersByTimeAsync(500);
        state.update(true);
        expect(state.snapshot()).toEqual(old);
        state.update(false);
        expect(await state.request(old.revision, 'idle-limit')).toBe(false);
        expect(retire).not.toHaveBeenCalled();
        state.dispose();
    });

    it('reserves retirement synchronously and does not retry an unavailable wake listener', async () => {
        vi.useFakeTimers();
        let release!: (value: boolean) => void;
        const retire = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
        const state = new WorkerIdleLifecycle({ idleMs: 1000, retire });
        state.update(true);
        const request = state.request(state.snapshot().revision, 'idle-limit');
        expect(state.snapshot().phase).toBe('hibernating');
        expect(await state.request(state.snapshot().revision, 'idle-limit')).toBe(false);
        release(false);
        expect(await request).toBe(false);
        await vi.advanceTimersByTimeAsync(10000);
        expect(retire).toHaveBeenCalledTimes(1);
        state.update(false); state.update(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(retire).toHaveBeenCalledTimes(2);
        release(true);
        state.dispose();
    });
});

it('LRU selects only surplus eligible idle workers, oldest first', () => {
    const workers = [
        { pid: 1, phase: 'busy', idleSince: 1 },
        { pid: 2, phase: 'idle', idleSince: 20 },
        { pid: 3, phase: 'idle', idleSince: 10 },
        { pid: 4, phase: 'protected', idleSince: 0 },
        { pid: 5, phase: 'idle', idleSince: 30 },
    ];
    expect(selectIdleWorkers(workers, 2).map(row => row.pid)).toEqual([3]);
});

it('keeps 25 eligible workers by default and respects an explicit non-negative limit', () => {
    for (const input of [undefined, '', '  ', '-1', 'NaN', '1.5', '9007199254740992']) {
        expect(workerIdleLimit(input)).toBe(25);
    }
    expect(workerIdleLimit('0')).toBe(0);
    expect(workerIdleLimit(' 8 ')).toBe(8);
    const idle = Array.from({ length: 25 }, (_, i) => ({ phase: 'idle', idleSince: i + 1 }));
    const busy = { phase: 'busy', idleSince: 0 };
    expect(selectIdleWorkers([...idle, busy], workerIdleLimit())).toEqual([]);
    expect(selectIdleWorkers([...idle, busy, { phase: 'idle', idleSince: 26 }], workerIdleLimit())).toEqual([idle[0]]);
});
