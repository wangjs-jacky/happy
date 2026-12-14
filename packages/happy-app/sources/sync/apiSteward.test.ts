import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
    machines: {} as Record<string, any>,
    machineRPC: vi.fn(),
}));

vi.mock('@/auth/accountRuntime', () => ({
    assertAccountRuntime: () => undefined,
    getRuntimeAccountSelection: () => ({ key: 'acct-1', generation: 1, serverUrl: 'https://test' }),
}));
vi.mock('./storage', () => ({
    storage: { getState: () => ({ machines: mockState.machines }) },
}));
vi.mock('./apiSocket', () => ({
    apiSocket: {
        machineRPC: (...args: any[]) => mockState.machineRPC(...args),
    },
}));

import {
    StewardUnsupportedError,
    fetchStewardState,
    isMachineStewardSupported,
    resetStewardCapabilityCache,
} from './apiSteward';

describe('apiSteward capability epoch downgrade (P2-13)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetStewardCapabilityCache();
        mockState.machines = {
            'm-1': {
                id: 'm-1',
                active: true,
                metadata: { steward: 1, happyCliVersion: '1.3.10' },
                metadataVersion: 3,
                daemonState: { pid: 1001, startedAt: 1000 },
                daemonStateVersion: 5,
            },
        };
    });

    it('degrades steward support for the current daemon epoch on unknown-method RPC and recovers on newer daemon epoch', async () => {
        expect(isMachineStewardSupported('m-1')).toBe(true);
        mockState.machineRPC.mockRejectedValueOnce(new Error('RPC method not available'));

        await expect(fetchStewardState('m-1')).rejects.toBeInstanceOf(StewardUnsupportedError);
        // Downgraded for this daemon epoch
        expect(isMachineStewardSupported('m-1')).toBe(false);

        // Once a newer daemon reconnects with a bumped daemonStateVersion / pid, capability is re-evaluated cleanly
        mockState.machines['m-1'] = {
            ...mockState.machines['m-1'],
            metadata: { steward: 1, happyCliVersion: '1.3.20' },
            daemonState: { pid: 2002, startedAt: 2000 },
            daemonStateVersion: 6,
        };
        expect(isMachineStewardSupported('m-1')).toBe(true);
    });
});
