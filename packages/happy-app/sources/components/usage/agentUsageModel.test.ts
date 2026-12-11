import { describe, expect, it, vi } from 'vitest';
import {
    buildUnifiedProviders,
    formatCountdownDuration,
    formatRelativeUpdatedAt,
    getDisplayPercent,
    getHealthTone,
    getTightestWindow,
    parseAgentUsageSnapshot,
} from './agentUsageModel';
import type { CodexAccountProfile } from '@/sync/apiCodexAccounts';
import type { Machine } from '@/sync/storageTypes';

vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) => (
        params ? `${key}:${JSON.stringify(params)}` : key
    ),
}));

const NOW = Date.parse('2026-12-11T10:00:00.000Z');

function makeMachine(overrides: Partial<Machine> = {}): Machine {
    return {
        id: 'machine-1',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: NOW,
        metadata: { host: 'Mac-mini', cliAvailability: { codex: true, antigravity: true, claude: true, ask: true, gemini: false, opencode: false, openclaw: false, detectedAt: NOW } } as any,
        metadataVersion: 1,
        daemonState: null,
        daemonStateVersion: 1,
        ...overrides,
    };
}

function makeCodexProfile(overrides: Partial<CodexAccountProfile> = {}): CodexAccountProfile {
    return {
        id: '00000000-0000-4000-8000-000000000001',
        displayName: 'Codex · Main',
        status: 'available',
        credentialVersion: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
        lastValidatedAt: '2026-12-11T00:00:00.000Z',
        quota: {
            state: 'current',
            remainingPercent: 44,
            weeklyResetsAt: '2026-12-17T09:00:00.000Z',
            observedAt: '2026-12-11T09:50:00.000Z',
        },
        ...overrides,
    };
}

describe('agentUsageModel', () => {
    it('parses valid agentUsage snapshots and rejects malformed payloads', () => {
        expect(parseAgentUsageSnapshot(null)).toBeNull();
        expect(parseAgentUsageSnapshot({ agentUsage: { version: 2 } })).toBeNull();

        const parsed = parseAgentUsageSnapshot({
            agentUsage: {
                version: 1,
                scannedAt: NOW,
                providers: {
                    antigravity: {
                        provider: 'antigravity',
                        status: 'ok',
                        updatedAt: NOW,
                        windows: [
                            { id: 'gemini-weekly', group: 'Gemini', windowMinutes: 10080, usedPercent: 19, resetsAt: NOW + 3600_000 },
                        ],
                    },
                },
            },
        });
        expect(parsed?.providers.antigravity?.windows).toHaveLength(1);
        expect(parsed?.providers.antigravity?.windows[0].usedPercent).toBe(19);
    });

    it('merges Codex 5h daemon windows with authoritative server weekly quota and sorts providers tightest-first', () => {
        const machine = makeMachine();
        const profile = makeCodexProfile({
            quota: {
                state: 'current',
                remainingPercent: 44,
                weeklyResetsAt: '2026-12-17T09:00:00.000Z',
                observedAt: '2026-12-11T09:59:00.000Z',
            },
        });
        const snapshot = parseAgentUsageSnapshot({
            agentUsage: {
                version: 1,
                scannedAt: NOW,
                providers: {
                    antigravity: {
                        provider: 'antigravity',
                        status: 'ok',
                        updatedAt: NOW,
                        windows: [
                            { id: 'gemini-weekly', group: 'Gemini', windowMinutes: 10080, usedPercent: 18, resetsAt: NOW + 5 * 86_400_000 },
                            { id: 'gemini-5h', group: 'Gemini', windowMinutes: 300, usedPercent: 3, resetsAt: NOW + 4 * 3600_000 },
                        ],
                    },
                    claude: {
                        provider: 'claude',
                        status: 'ok',
                        planType: 'Max 20x',
                        updatedAt: NOW,
                        windows: [
                            { id: 'weekly', windowMinutes: 10080, usedPercent: 85, resetsAt: NOW + 2 * 86_400_000 },
                        ],
                    },
                },
                codexAccountWindows: {
                    [profile.id]: {
                        profileId: profile.id,
                        planType: 'Pro',
                        updatedAt: NOW - 120_000,
                        windows: [
                            { id: '5h', windowMinutes: 300, usedPercent: 25, resetsAt: NOW + 3 * 3600_000 },
                            { id: 'weekly', windowMinutes: 10080, usedPercent: 50, resetsAt: Date.parse('2026-12-17T09:00:00.000Z') },
                        ],
                    },
                },
            },
        });

        const providers = buildUnifiedProviders({
            machine,
            machines: [machine],
            snapshot,
            codexProfiles: [profile],
            codexBindings: [{ machineId: machine.id, profileId: profile.id, version: 1 }],
            activeCodexProfileId: profile.id,
            now: NOW,
        });

        // Sorted tightest-first: Claude (85%) > Codex (56% from newer server observation) > Antigravity (18%)
        expect(providers.map((p) => p.provider)).toEqual(['claude', 'codex', 'antigravity']);
        const codex = providers[1];
        expect(codex.planType).toBe('Pro');
        expect(codex.windows).toHaveLength(2);
        expect(codex.windows[0]).toMatchObject({ id: 'weekly', usedPercent: 56 });
        expect(codex.windows[1]).toMatchObject({ id: '5h', usedPercent: 25 });
    });

    it('drops expired windows from tightest selection and computes display percent and health tones', () => {
        const tightest = getTightestWindow([
            { id: 'expired', windowMinutes: 300, usedPercent: 99, resetsAt: NOW - 1000 },
            { id: 'active', windowMinutes: 10080, usedPercent: 40, resetsAt: NOW + 60_000 },
        ], NOW);
        expect(tightest?.id).toBe('active');

        expect(getDisplayPercent(19, 'used')).toBe(19);
        expect(getDisplayPercent(19, 'remaining')).toBe(81);
        expect(getHealthTone(79)).toBe('healthy');
        expect(getHealthTone(80)).toBe('warning');
        expect(getHealthTone(95)).toBe('critical');
    });

    it('formats countdowns and relative updated captions cleanly', () => {
        expect(formatCountdownDuration(NOW + (5 * 24 + 7) * 3600_000, NOW))
            .toBe('usage.durationDaysHours:{"days":5,"hours":7}');
        expect(formatCountdownDuration(NOW + (4 * 60 + 48) * 60_000, NOW))
            .toBe('usage.durationHoursMinutes:{"hours":4,"minutes":48}');
        expect(formatCountdownDuration(NOW - 1000, NOW)).toBeNull();
        expect(formatRelativeUpdatedAt(NOW - 10_000, NOW)).toBe('usage.updatedJustNow');
        expect(formatRelativeUpdatedAt(NOW - 5 * 60_000, NOW)).toBe('usage.updatedMinutesAgo:{"count":5}');
    });
});
