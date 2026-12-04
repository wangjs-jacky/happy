import { describe, expect, it } from 'vitest';

import { SessionMessageLoadGate } from './sessionMessageLoadGate';

describe('SessionMessageLoadGate', () => {
    it('coalesces repeated visibility notifications while the first page is loading', () => {
        const gate = new SessionMessageLoadGate();

        expect(gate.tryStart('session-1')).toBe(0);
        expect(gate.tryStart('session-1')).toBeNull();
    });

    it('allows a retained session to forward-sync when it is visited again', () => {
        const gate = new SessionMessageLoadGate();

        const firstLoad = gate.tryStart('session-1');
        gate.finish('session-1', firstLoad!);

        expect(gate.tryStart('session-1')).toBe(0);
    });

    it('allows a retry after the previous load settles without data', () => {
        const gate = new SessionMessageLoadGate();

        const firstLoad = gate.tryStart('session-1');
        expect(firstLoad).toBe(0);
        gate.finish('session-1', firstLoad!);
        expect(gate.tryStart('session-1')).toBe(0);
    });

    it('invalidates stale in-flight work and keeps a replacement load isolated', () => {
        const gate = new SessionMessageLoadGate();
        const staleLoad = gate.tryStart('session-1');

        gate.invalidate('session-1');
        const replacementLoad = gate.tryStart('session-1');

        expect(staleLoad).toBe(0);
        expect(replacementLoad).toBe(1);
        expect(gate.isCurrent('session-1', staleLoad!)).toBe(false);
        expect(gate.isCurrent('session-1', replacementLoad!)).toBe(true);

        gate.finish('session-1', staleLoad!);
        expect(gate.tryStart('session-1')).toBeNull();
    });
});
