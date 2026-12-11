import { describe, expect, it } from 'vitest';
import {
    collectAntigravityUsage,
    isAntigravityUsageSupportedVersion,
    parseAntigravityUsageStdout,
} from './antigravityUsage';
import {
    collectClaudeUsage,
    formatClaudePlanType,
    parseClaudeCredentialsJson,
    parseClaudeOAuthUsageResponse,
} from './claudeUsage';
import {
    buildCodexAccountWindowsFromUsage,
    collectCodexProviderUsage,
    extractCodexWindowsFromRateLimits,
} from './codexAgentUsage';
import { collectAgentUsageSnapshot, mergeCodexProbeIntoAgentUsage } from './collectAgentUsage';
import type { CodexUsageSnapshot } from '@/codex/codexUsage';

describe('antigravityUsage', () => {
    it('checks minimum supported agy CLI version >= 1.1.11', () => {
        expect(isAntigravityUsageSupportedVersion('1.1.10')).toBe(false);
        expect(isAntigravityUsageSupportedVersion('1.1.11')).toBe(true);
        expect(isAntigravityUsageSupportedVersion('agy 1.5.21')).toBe(true);
        expect(isAntigravityUsageSupportedVersion('unknown')).toBe(false);
    });

    it('parses real agy /usage JSON output into grouped windows', () => {
        const stdout = [
            'some debug log',
            JSON.stringify({
                conversation_id: '',
                status: 'SUCCESS',
                num_turns: 0,
                command: {
                    name: 'usage',
                    data: {
                        groups: [
                            {
                                name: 'Gemini Models',
                                buckets: [
                                    {
                                        id: 'gemini-weekly',
                                        window: 'weekly',
                                        remaining_fraction: 0.8079,
                                        reset_time: '2026-12-16T15:48:43Z',
                                    },
                                    {
                                        id: 'gemini-5h',
                                        window: '5h',
                                        remaining_fraction: 0.96,
                                        reset_time: '2026-12-11T13:09:06Z',
                                    },
                                ],
                            },
                            {
                                name: 'Claude and GPT models',
                                buckets: [
                                    {
                                        id: '3p-weekly',
                                        window: 'weekly',
                                        remaining_fraction: 1,
                                        reset_time: '1970-01-01T00:00:00Z',
                                    },
                                    {
                                        id: '3p-disabled',
                                        window: '5h',
                                        remaining_fraction: 1,
                                        disabled: true,
                                    },
                                ],
                            },
                        ],
                    },
                },
            }),
        ].join('\n');

        const parsed = parseAntigravityUsageStdout(stdout);
        expect(parsed.ranModelTurn).toBe(false);
        expect(parsed.windows).toEqual([
            {
                id: 'gemini-weekly',
                group: 'Gemini',
                label: 'Gemini',
                windowMinutes: 10080,
                usedPercent: 19,
                resetsAt: Date.parse('2026-12-16T15:48:43Z'),
            },
            {
                id: 'gemini-5h',
                group: 'Gemini',
                label: 'Gemini',
                windowMinutes: 300,
                usedPercent: 4,
                resetsAt: Date.parse('2026-12-11T13:09:06Z'),
            },
            {
                id: '3p-weekly',
                group: 'Claude/GPT',
                label: 'Claude/GPT',
                windowMinutes: 10080,
                usedPercent: 0,
                resetsAt: null,
            },
        ]);
    });

    it('rejects responses that accidentally executed a model turn', async () => {
        const result = await collectAntigravityUsage({
            command: '/fake/agy',
            now: 1_700_000_000_000,
            execCommand: async (_cmd, args) => {
                if (args[0] === '--version') return { stdout: '1.5.21\n', stderr: '' };
                return {
                    stdout: JSON.stringify({
                        conversation_id: 'conv-123',
                        status: 'SUCCESS',
                        num_turns: 1,
                    }),
                    stderr: '',
                };
            },
        });
        expect(result.status).toBe('unavailable');
        expect(result.errorCode).toBe('unsupported-version');
        expect(result.windows).toEqual([]);
    });

    it('reports not-signed-in on auth error envelope', async () => {
        const result = await collectAntigravityUsage({
            command: '/fake/agy',
            now: 1_700_000_000_000,
            execCommand: async (_cmd, args) => {
                if (args[0] === '--version') return { stdout: '1.5.21\n', stderr: '' };
                return {
                    stdout: JSON.stringify({ status: 'ERROR', error: 'User must sign in first' }),
                    stderr: '',
                };
            },
        });
        expect(result.status).toBe('unauthenticated');
        expect(result.errorCode).toBe('not-signed-in');
    });
});

describe('claudeUsage', () => {
    it('formats plan labels and parses OAuth credentials JSON', () => {
        expect(formatClaudePlanType('max', 'default_claude_max_20x')).toBe('Max 20x');
        expect(formatClaudePlanType('pro', null)).toBe('Pro');
        const creds = parseClaudeCredentialsJson(JSON.stringify({
            claudeAiOauth: {
                accessToken: 'tok-123',
                subscriptionType: 'max',
                rateLimitTier: 'default_claude_max_5x',
            },
        }));
        expect(creds).toEqual({ accessToken: 'tok-123', planType: 'Max 5x' });
    });

    it('parses five_hour, seven_day, and scoped model windows', () => {
        const windows = parseClaudeOAuthUsageResponse({
            five_hour: { utilization: 24.4, resets_at: '2026-12-11T21:00:00Z' },
            seven_day: { utilization: 61.8, resets_at: '2026-12-16T00:00:00Z' },
            seven_day_sonnet: { utilization: 12, resets_at: '2026-12-16T00:00:00Z' },
        });
        expect(windows).toEqual([
            { id: '5h', windowMinutes: 300, usedPercent: 24, resetsAt: Date.parse('2026-12-11T21:00:00Z') },
            { id: 'weekly', windowMinutes: 10080, usedPercent: 62, resetsAt: Date.parse('2026-12-16T00:00:00Z') },
            { id: 'sonnet-weekly', label: 'Sonnet', windowMinutes: 10080, usedPercent: 12, resetsAt: Date.parse('2026-12-16T00:00:00Z') },
        ]);
    });

    it('reports api-key-mode when OAuth is absent and ANTHROPIC_API_KEY is set', async () => {
        const result = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
            isInstalled: async () => true,
            readCredentials: async () => null,
        });
        expect(result.status).toBe('unavailable');
        expect(result.errorCode).toBe('api-key-mode');
    });

    it('handles successful OAuth usage fetch', async () => {
        const result = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: {},
            isInstalled: async () => true,
            readCredentials: async () => ({ accessToken: 'tok', planType: 'Pro' }),
            fetchUsage: async () => ({
                status: 200,
                body: {
                    five_hour: { utilization: 15, resets_at: '2026-12-11T20:00:00Z' },
                    seven_day: { utilization: 42, resets_at: '2026-12-17T00:00:00Z' },
                },
            }),
        });
        expect(result.status).toBe('ok');
        expect(result.planType).toBe('Pro');
        expect(result.windows).toHaveLength(2);
    });
});

describe('codexAgentUsage & collectAgentUsageSnapshot', () => {
    it('extracts both 5h and weekly windows + normalized planType', () => {
        const extracted = extractCodexWindowsFromRateLimits({
            planType: 'pro',
            primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1797000000 },
            secondary: { usedPercent: 56, windowDurationMins: 10080, resetsAt: 1797500000 },
        });
        expect(extracted.planType).toBe('Pro');
        expect(extracted.windows).toEqual([
            { id: 'weekly', windowMinutes: 10080, usedPercent: 56, resetsAt: 1797500000_000 },
            { id: '5h', windowMinutes: 300, usedPercent: 22, resetsAt: 1797000000_000 },
        ]);
    });

    it('merges probe response into codexAccountWindows and preserves other providers', async () => {
        const initial = await collectAgentUsageSnapshot({
            now: 1000,
            collectors: {
                codex: async () => ({ provider: 'codex', status: 'unavailable', updatedAt: 1000, windows: [] }),
                antigravity: async () => ({
                    provider: 'antigravity',
                    status: 'ok',
                    updatedAt: 1000,
                    windows: [{ id: 'gemini-weekly', group: 'Gemini', label: 'Gemini', windowMinutes: 10080, usedPercent: 18, resetsAt: 9999999 }],
                }),
                claude: async () => ({ provider: 'claude', status: 'unauthenticated', updatedAt: 1000, windows: [], errorCode: 'not-signed-in' }),
            },
        });

        const updated = mergeCodexProbeIntoAgentUsage(
            initial,
            'profile-1',
            {
                rateLimits: {
                    limitId: 'codex',
                    planType: 'pro',
                    primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: 1797000000 },
                    secondary: { usedPercent: 56, windowDurationMins: 10080, resetsAt: 1797500000 },
                },
            },
            2000,
        );

        expect(updated.providers.antigravity?.status).toBe('ok');
        expect(updated.providers.codex?.planType).toBe('Pro');
        expect(updated.providers.codex?.windows).toHaveLength(2);
        expect(updated.codexAccountWindows?.['profile-1']?.windows).toHaveLength(2);

        // Targeted refresh of claude preserves codex + antigravity.
        const afterClaude = await collectAgentUsageSnapshot({
            previous: updated,
            providers: ['claude'],
            now: 3000,
            collectors: {
                claude: async () => ({
                    provider: 'claude',
                    status: 'ok',
                    planType: 'Max 20x',
                    updatedAt: 3000,
                    windows: [{ id: '5h', windowMinutes: 300, usedPercent: 10, resetsAt: 5000 }],
                }),
            },
        });
        expect(afterClaude.providers.codex?.windows).toHaveLength(2);
        expect(afterClaude.providers.antigravity?.status).toBe('ok');
        expect(afterClaude.providers.claude?.status).toBe('ok');
        expect(afterClaude.codexAccountWindows?.['profile-1']?.windows).toHaveLength(2);
    });

    it('falls back to retained codexAccountUsage when local probe is disabled', async () => {
        const fakeUsage: CodexUsageSnapshot = {
            source: 'codex-session-jsonl',
            codexHome: '/tmp/codex',
            sessionsDir: '/tmp/codex/sessions',
            timeZone: 'Asia/Shanghai',
            scannedAt: 5000,
            today: null,
            yesterday: null,
            days: [],
            latestEvent: {
                timestamp: '2026-12-11T10:00:00Z',
                localDate: '2026-12-11',
                lastTokenUsage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 2 },
                rateLimitsTimestamp: '2026-12-11T10:00:00Z',
                rateLimits: {
                    planType: 'plus',
                    primary: { usedPercent: 8, windowMinutes: 300, resetsAt: 1797000000 },
                    secondary: { usedPercent: 31, windowMinutes: 10080, resetsAt: 1797500000 },
                },
            },
            warnings: [],
        };
        const accountMap = buildCodexAccountWindowsFromUsage([{ profileId: 'p1', usage: fakeUsage }]);
        const provider = await collectCodexProviderUsage({
            codexAccountWindows: accountMap,
            probeLocal: false,
            isInstalled: async () => true,
            hasLocalAuth: () => false,
            now: 6000,
        });
        expect(provider.status).toBe('ok');
        expect(provider.planType).toBe('Plus');
        expect(provider.windows.map((w) => w.id)).toEqual(['weekly', '5h']);
    });
});
