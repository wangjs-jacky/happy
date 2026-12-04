import { describe, expect, it } from 'vitest';

import { SessionMessageRetention } from './sessionMessageRetention';

describe('SessionMessageRetention', () => {
    it('evicts the least recently viewed session after the cache limit is reached', () => {
        const retention = new SessionMessageRetention(3);

        expect(retention.touch('session-1')).toEqual([]);
        expect(retention.touch('session-2')).toEqual([]);
        expect(retention.touch('session-3')).toEqual([]);
        expect(retention.touch('session-4')).toEqual(['session-1']);
    });

    it('refreshes recency when a cached session is viewed again', () => {
        const retention = new SessionMessageRetention(3);

        retention.touch('session-1');
        retention.touch('session-2');
        retention.touch('session-3');
        retention.touch('session-1');

        expect(retention.touch('session-4')).toEqual(['session-2']);
    });

    it('forgets sessions removed by the server', () => {
        const retention = new SessionMessageRetention(2);

        retention.touch('session-1');
        retention.touch('session-2');
        retention.remove('session-1');

        expect(retention.touch('session-3')).toEqual([]);
    });
});
