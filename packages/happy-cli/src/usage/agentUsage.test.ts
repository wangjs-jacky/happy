import { beforeEach, describe, expect, it } from 'vitest';
import {
    collectAntigravityUsage,
    isAntigravityUsageSupportedVersion,
    parseAntigravityUsageStdout,
    resetAntigravityUsageCachesForTest,
} from './antigravityUsage';
import {
    collectClaudeUsage,
    formatClaudePlanType,
    parseClaudeCredentialsJson,
    parseClaudeOAuthUsageResponse,
    parseRetryAfterMs,
    shouldBypassProxyForHost,
} from './claudeUsage';
import {
    buildCodexAccountWindowsFromUsage,
    collectCodexProviderUsage,
    extractCodexWindowsFromRateLimits,
    isAccountLevelCodexRateLimit,
} from './codexAgentUsage';
import {
    collectAgentUsagePatch,
    collectAgentUsageSnapshot,
    mergeAgentUsageSnapshots,
    mergeCodexProbeIntoAgentUsage,
} from './collectAgentUsage';
import type { CodexUsageSnapshot } from '@/codex/codexUsage';

describe('antigravityUsage', () => {
    beforeEach(() => {
        resetAntigravityUsageCachesForTest();
    });

    it('checks minimum supported agy CLI version >= 1.1.11 strictly per line', () => {
        expect(isAntigravityUsageSupportedVersion('1.1.10')).toBe(false);
        expect(isAntigravityUsageSupportedVersion('1.1.11')).toBe(true);
        expect(isAntigravityUsageSupportedVersion('agy 1.5.21')).toBe(true);
        expect(isAntigravityUsageSupportedVersion('v1.5.21 (build abc)')).toBe(true);
        expect(isAntigravityUsageSupportedVersion('node runtime 22.1.0 warning')).toBe(false);
        expect(isAntigravityUsageSupportedVersion('unknown')).toBe(false);
    });

    it('parses real agy /usage JSON output into grouped windows including 0% and sentinel resets', () => {
        const now = 1_700_000_000_000;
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

        const parsed = parseAntigravityUsageStdout(stdout, now);
        expect(parsed.ranModelTurn).toBe(false);
        expect(parsed.windows).toEqual([
            {
                id: 'gemini-weekly',
                group: 'Gemini',
                label: 'Gemini',
                windowMinutes: 10080,
                usedPercent: 19,
                resetsAt: Date.parse('2026-12-16T15:48:43Z'),
                observedAt: now,
            },
            {
                id: 'gemini-5h',
                group: 'Gemini',
                label: 'Gemini',
                windowMinutes: 300,
                usedPercent: 4,
                resetsAt: Date.parse('2026-12-11T13:09:06Z'),
                observedAt: now,
            },
            {
                id: '3p-weekly',
                group: 'Claude/GPT',
                label: 'Claude/GPT',
                windowMinutes: 10080,
                usedPercent: 0,
                resetsAt: null,
                observedAt: now,
            },
        ]);
    });

    it('rejects SUCCESS envelopes missing num_turns as unsafe', () => {
        const parsed = parseAntigravityUsageStdout(JSON.stringify({
            status: 'SUCCESS',
            command: { name: 'usage', data: { groups: [] } },
        }));
        expect(parsed.ranModelTurn).toBe(true);
        expect(parsed.windows).toBeNull();
    });

    it('permanently holds a binary after num_turns > 0 until the binary fingerprint changes', async () => {
        let usageCalls = 0;
        const execUnsafe = async (_cmd: string, args: readonly string[]) => {
            if (args[0] === '--version') return { stdout: '1.5.21\n', stderr: '' };
            usageCalls++;
            return {
                stdout: JSON.stringify({
                    conversation_id: 'conv-123',
                    status: 'SUCCESS',
                    num_turns: 1,
                }),
                stderr: '',
            };
        };

        // First call observes num_turns: 1 -> marks binaryKey v1 unsafe.
        const first = await collectAntigravityUsage({
            command: '/fake/agy',
            binaryKey: '/fake/agy:100:500',
            now: 1_700_000_000_000,
            execCommand: execUnsafe,
        });
        expect(first.status).toBe('unavailable');
        expect(first.errorCode).toBe('unsupported-version');
        expect(usageCalls).toBe(1);

        // Second scan on the exact same binary MUST NOT re-execute /usage!
        const second = await collectAntigravityUsage({
            command: '/fake/agy',
            binaryKey: '/fake/agy:100:500',
            now: 1_700_000_010_000,
            execCommand: execUnsafe,
        });
        expect(second.status).toBe('unavailable');
        expect(second.errorCode).toBe('unsupported-version');
        expect(usageCalls).toBe(1);

        // Replacing the binary in-place (new mtime/size fingerprint) re-evaluates cleanly.
        const replaced = await collectAntigravityUsage({
            command: '/fake/agy',
            binaryKey: '/fake/agy:200:600',
            now: 1_700_000_020_000,
            execCommand: async (_cmd, args) => {
                if (args[0] === '--version') return { stdout: '1.6.0\n', stderr: '' };
                usageCalls++;
                return {
                    stdout: JSON.stringify({
                        conversation_id: '',
                        status: 'SUCCESS',
                        num_turns: 0,
                        command: {
                            name: 'usage',
                            data: {
                                groups: [{
                                    name: 'Gemini Models',
                                    buckets: [{
                                        id: 'gemini-weekly',
                                        window: 'weekly',
                                        remaining_fraction: 1,
                                        reset_time: '1970-01-01T00:00:00Z',
                                    }],
                                }],
                            },
                        },
                    }),
                    stderr: '',
                };
            },
        });
        expect(usageCalls).toBe(2);
        expect(replaced.status).toBe('ok');
        expect(replaced.windows[0]?.usedPercent).toBe(0);
    });

    it('reports empty-quota instead of ok when agy returns zero active windows', async () => {
        const result = await collectAntigravityUsage({
            command: '/fake/agy',
            binaryKey: '/fake/agy:300:700',
            now: 1_700_000_000_000,
            execCommand: async (_cmd, args) => {
                if (args[0] === '--version') return { stdout: '1.5.21\n', stderr: '' };
                return {
                    stdout: JSON.stringify({
                        conversation_id: '',
                        status: 'SUCCESS',
                        num_turns: 0,
                        command: { name: 'usage', data: { groups: [] } },
                    }),
                    stderr: '',
                };
            },
        });
        expect(result.status).toBe('unavailable');
        expect(result.errorCode).toBe('empty-quota');
        expect(result.windows).toEqual([]);
    });

    it('distinguishes auth failures from proxy and network failures', async () => {
        const authResult = await collectAntigravityUsage({
            command: '/fake/agy',
            binaryKey: '/fake/agy:auth',
            now: 1_700_000_000_000,
            execCommand: async (_cmd, args) => {
                if (args[0] === '--version') return { stdout: '1.5.21\n', stderr: '' };
                return {
                    stdout: JSON.stringify({ status: 'ERROR', error: 'User must sign in first' }),
                    stderr: '',
                };
            },
        });
        expect(authResult.status).toBe('unauthenticated');
        expect(authResult.errorCode).toBe('not-signed-in');

        const proxyResult = await collectAntigravityUsage({
            command: '/fake/agy',
            binaryKey: '/fake/agy:proxy',
            now: 1_700_000_000_000,
            execCommand: async (_cmd, args) => {
                if (args[0] === '--version') return { stdout: '1.5.21\n', stderr: '' };
                throw new Error('407 Proxy Authentication Required on HTTPS_PROXY');
            },
        });
        expect(proxyResult.status).toBe('error');
        expect(proxyResult.errorCode).toBe('proxy-error');
    });
});

describe('claudeUsage', () => {
    it('formats plan labels, parses OAuth credentials JSON, and handles NO_PROXY and Retry-After', () => {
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

        expect(shouldBypassProxyForHost('api.anthropic.com', 'localhost,.anthropic.com')).toBe(true);
        expect(shouldBypassProxyForHost('api.anthropic.com', 'localhost,example.com')).toBe(false);
        expect(shouldBypassProxyForHost('api.anthropic.com', '*')).toBe(true);

        expect(parseRetryAfterMs('120', 1_000_000)).toBe(120_000);
        expect(parseRetryAfterMs(new Date(1_060_000).toUTCString(), 1_000_000)).toBe(60_000);
    });

    it('parses five_hour, seven_day, and scoped model windows with observedAt', () => {
        const now = 1_700_000_000_000;
        const windows = parseClaudeOAuthUsageResponse({
            five_hour: { utilization: 24.4, resets_at: '2026-12-11T21:00:00Z' },
            seven_day: { utilization: 61.8, resets_at: '2026-12-16T00:00:00Z' },
            seven_day_sonnet: { utilization: 12, resets_at: '2026-12-16T00:00:00Z' },
        }, now);
        expect(windows).toEqual([
            { id: '5h', windowMinutes: 300, usedPercent: 24, resetsAt: Date.parse('2026-12-11T21:00:00Z'), observedAt: now },
            { id: 'weekly', windowMinutes: 10080, usedPercent: 62, resetsAt: Date.parse('2026-12-16T00:00:00Z'), observedAt: now },
            { id: 'sonnet-weekly', label: 'Sonnet', windowMinutes: 10080, usedPercent: 12, resetsAt: Date.parse('2026-12-16T00:00:00Z'), observedAt: now },
        ]);
    });

    it('prefers API key and custom gateway settings over stale OAuth credentials', async () => {
        const cleanSettings = { proxyUrl: null, noProxy: null, usesApiKeyOrCustomGateway: false };
        let fetched = false;
        const envApiKey = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
            isInstalled: async () => true,
            readSettings: async () => cleanSettings,
            readCredentials: async () => ({ accessToken: 'stale-oauth-token', planType: 'Pro' }),
            fetchUsage: async () => {
                fetched = true;
                return { status: 200, body: {} };
            },
        });
        expect(envApiKey.status).toBe('unavailable');
        expect(envApiKey.errorCode).toBe('api-key-mode');
        expect(fetched).toBe(false);

        const settingsGateway = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: {},
            isInstalled: async () => true,
            readSettings: async () => ({ proxyUrl: null, noProxy: null, usesApiKeyOrCustomGateway: true }),
            readCredentials: async () => ({ accessToken: 'stale-oauth-token', planType: 'Pro' }),
            fetchUsage: async () => {
                fetched = true;
                return { status: 200, body: {} };
            },
        });
        expect(settingsGateway.status).toBe('unavailable');
        expect(settingsGateway.errorCode).toBe('api-key-mode');
        expect(fetched).toBe(false);
    });

    it('honors HAPPY_CLAUDE_USAGE_POLLING=false opt-out without reading credentials', async () => {
        let readCalled = false;
        const result = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: { HAPPY_CLAUDE_USAGE_POLLING: 'false' },
            isInstalled: async () => true,
            readCredentials: async () => {
                readCalled = true;
                return { accessToken: 'tok', planType: 'Pro' };
            },
        });
        expect(result.status).toBe('unavailable');
        expect(readCalled).toBe(false);
    });

    it('distinguishes 401 not-signed-in from 403 forbidden', async () => {
        const cleanSettings = { proxyUrl: null, noProxy: null, usesApiKeyOrCustomGateway: false };
        const forbidden = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: {},
            isInstalled: async () => true,
            readSettings: async () => cleanSettings,
            readCredentials: async () => ({ accessToken: 'tok', planType: 'Pro' }),
            fetchUsage: async () => ({ status: 403, body: {} }),
        });
        expect(forbidden.status).toBe('error');
        expect(forbidden.errorCode).toBe('forbidden');

        const unauthorized = await collectClaudeUsage({
            now: 1_700_000_000_000,
            env: {},
            isInstalled: async () => true,
            readSettings: async () => cleanSettings,
            readCredentials: async () => ({ accessToken: 'tok', planType: 'Pro' }),
            fetchUsage: async () => ({ status: 401, body: {} }),
        });
        expect(unauthorized.status).toBe('unauthenticated');
        expect(unauthorized.errorCode).toBe('not-signed-in');
    });

    it('preserves previous live windows as stale on 429 and suppresses repeat fetches until retryAt', async () => {
        const cleanSettings = { proxyUrl: null, noProxy: null, usesApiKeyOrCustomGateway: false };
        const t0 = 1_700_000_000_000;
        let fetchCount = 0;
        const okSnapshot = await collectClaudeUsage({
            now: t0,
            env: {},
            isInstalled: async () => true,
            readSettings: async () => cleanSettings,
            readCredentials: async () => ({ accessToken: 'tok', planType: 'Pro' }),
            fetchUsage: async () => {
                fetchCount++;
                return {
                    status: 200,
                    body: {
                        five_hour: { utilization: 15, resets_at: '2026-12-11T20:00:00Z' },
                        seven_day: { utilization: 42, resets_at: '2026-12-17T00:00:00Z' },
                    },
                };
            },
        });
        expect(okSnapshot.status).toBe('ok');
        expect(okSnapshot.windows).toHaveLength(2);

        // Next call hits 429 with Retry-After: 120s -> preserves previous windows as stale and records retryAt.
        const rateLimited = await collectClaudeUsage({
            now: t0 + 10_000,
            env: {},
            previous: okSnapshot,
            isInstalled: async () => true,
            readSettings: async () => cleanSettings,
            readCredentials: async () => ({ accessToken: 'tok', planType: 'Pro' }),
            fetchUsage: async () => {
                fetchCount++;
                return { status: 429, body: {}, retryAfter: '120' };
            },
        });
        expect(fetchCount).toBe(2);
        expect(rateLimited.status).toBe('ok');
        expect(rateLimited.stale).toBe(true);
        expect(rateLimited.errorCode).toBe('rate-limited');
        expect(rateLimited.retryAt).toBe(t0 + 10_000 + 120_000);
        expect(rateLimited.windows).toHaveLength(2);

        // Call during cooldown MUST NOT issue another HTTP request.
        const suppressed = await collectClaudeUsage({
            now: t0 + 30_000,
            env: {},
            previous: rateLimited,
            isInstalled: async () => true,
            readSettings: async () => cleanSettings,
            readCredentials: async () => ({ accessToken: 'tok', planType: 'Pro' }),
            fetchUsage: async () => {
                fetchCount++;
                return { status: 200, body: {} };
            },
        });
        expect(fetchCount).toBe(2);
        expect(suppressed.stale).toBe(true);
        expect(suppressed.windows).toHaveLength(2);
    });
});

describe('codexAgentUsage & atomic patch concurrency', () => {
    it('extracts account-level 5h + weekly windows and rejects model-specific limitId', () => {
        expect(isAccountLevelCodexRateLimit({ limitId: 'codex' })).toBe(true);
        expect(isAccountLevelCodexRateLimit({ limitId: null })).toBe(true);
        expect(isAccountLevelCodexRateLimit({ limitId: 'gpt-5.6-sol' })).toBe(false);

        const rejected = extractCodexWindowsFromRateLimits({
            limitId: 'gpt-5.6-sol',
            planType: 'pro',
            primary: { usedPercent: 90, windowDurationMins: 10080, resetsAt: 1797500000 },
        }, 5000);
        expect(rejected.windows).toEqual([]);

        const extracted = extractCodexWindowsFromRateLimits({
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1797000000 },
            secondary: { usedPercent: 56, windowDurationMins: 10080, resetsAt: 1797500000 },
        }, 5000);
        expect(extracted.planType).toBe('Pro');
        expect(extracted.windows).toEqual([
            { id: 'weekly', windowMinutes: 10080, usedPercent: 56, resetsAt: 1797500000_000, observedAt: 5000 },
            { id: '5h', windowMinutes: 300, usedPercent: 22, resetsAt: 1797000000_000, observedAt: 5000 },
        ]);
    });

    it('keeps managed Codex probes isolated from unattributed providers.codex and refuses weekly overwrite when accepted=false', async () => {
        const initial = await collectAgentUsageSnapshot({
            now: 1000,
            collectors: {
                codex: async () => ({ provider: 'codex', status: 'unauthenticated', updatedAt: 1000, windows: [], errorCode: 'not-signed-in' }),
                antigravity: async () => ({
                    provider: 'antigravity',
                    status: 'ok',
                    updatedAt: 1000,
                    windows: [{ id: 'gemini-weekly', group: 'Gemini', label: 'Gemini', windowMinutes: 10080, usedPercent: 18, resetsAt: 9999999 }],
                }),
                claude: async () => ({ provider: 'claude', status: 'unauthenticated', updatedAt: 1000, windows: [], errorCode: 'not-signed-in' }),
            },
        });

        // First accepted observation at t=2000 (weekly 56%, 5h 14%).
        const afterAccepted = mergeCodexProbeIntoAgentUsage(initial, {
            profileId: 'profile-1',
            limits: {
                rateLimits: {
                    limitId: 'codex',
                    planType: 'pro',
                    primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: 1797000000 },
                    secondary: { usedPercent: 56, windowDurationMins: 10080, resetsAt: 1797500000 },
                },
            },
            observedAt: 2000,
            accepted: true,
            machineId: 'machine-b',
        });

        // Managed probe MUST NOT pollute unattributed local providers.codex.
        expect(afterAccepted.providers.codex?.status).toBe('unauthenticated');
        expect(afterAccepted.providers.codex?.windows).toEqual([]);
        expect(afterAccepted.codexAccountWindows?.['profile-1']?.sourceMachineId).toBe('machine-b');
        expect(afterAccepted.codexAccountWindows?.['profile-1']?.weeklyObservedAt).toBe(2000);
        expect(afterAccepted.codexAccountWindows?.['profile-1']?.windows).toEqual([
            expect.objectContaining({ id: 'weekly', usedPercent: 56, observedAt: 2000 }),
            expect.objectContaining({ id: '5h', usedPercent: 14, observedAt: 2000 }),
        ]);

        // Delayed rejected response (`accepted: false`) from machine-a with stale weekly (40%) and newer 5h (19% at t=2500):
        // Weekly MUST stay at 56% (t=2000), while newer 5h updates cleanly!
        const afterRejected = mergeCodexProbeIntoAgentUsage(afterAccepted, {
            profileId: 'profile-1',
            limits: {
                rateLimits: {
                    limitId: 'codex',
                    planType: 'pro',
                    primary: { usedPercent: 19, windowDurationMins: 300, resetsAt: 1797000000 },
                    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797500000 },
                },
            },
            observedAt: 2500,
            accepted: false,
            machineId: 'machine-a',
        });

        expect(afterRejected.codexAccountWindows?.['profile-1']?.weeklyObservedAt).toBe(2000);
        expect(afterRejected.codexAccountWindows?.['profile-1']?.sessionObservedAt).toBe(2500);
        expect(afterRejected.codexAccountWindows?.['profile-1']?.windows).toEqual([
            expect.objectContaining({ id: 'weekly', usedPercent: 56, observedAt: 2000 }),
            expect.objectContaining({ id: '5h', usedPercent: 19, observedAt: 2500 }),
        ]);

        // Even an accepted observation with an OLDER observedAt cannot regress a newer window.
        const afterOutOfOrder = mergeCodexProbeIntoAgentUsage(afterRejected, {
            profileId: 'profile-1',
            limits: {
                rateLimits: {
                    limitId: 'codex',
                    planType: 'pro',
                    primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1797000000 },
                    secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797500000 },
                },
            },
            observedAt: 1500,
            accepted: true,
            machineId: 'machine-a',
        });
        expect(afterOutOfOrder.codexAccountWindows?.['profile-1']?.windows).toEqual([
            expect.objectContaining({ id: 'weekly', usedPercent: 56, observedAt: 2000 }),
            expect.objectContaining({ id: '5h', usedPercent: 19, observedAt: 2500 }),
        ]);
    });

    it('preserves prior valid local Codex probe during background scans and never borrows managed/heatmap data', async () => {
        // Without a prior local probe and with probeLocal=false, returns unavailable (never leaks managed accounts).
        const emptyBg = await collectCodexProviderUsage({
            probeLocal: false,
            isInstalled: async () => true,
            hasLocalAuth: () => true,
            now: 6000,
        });
        expect(emptyBg.status).toBe('unavailable');
        expect(emptyBg.windows).toEqual([]);

        // With a prior valid local probe, background scan preserves it instead of overwriting with unavailable.
        const previousLocal = {
            provider: 'codex' as const,
            status: 'ok' as const,
            source: 'local' as const,
            planType: 'Pro',
            updatedAt: 5000,
            windows: [{ id: 'weekly', windowMinutes: 10080, usedPercent: 31, resetsAt: 1797500000_000, observedAt: 5000 }],
        };
        const preserved = await collectCodexProviderUsage({
            probeLocal: false,
            previous: previousLocal,
            isInstalled: async () => true,
            hasLocalAuth: () => true,
            now: 6000,
        });
        expect(preserved).toEqual(previousLocal);
    });

    it('merges concurrent deferred Claude refresh and Codex account window updates without clobbering either', async () => {
        let resolveClaude!: (value: any) => void;
        const claudePromise = new Promise<any>((resolve) => {
            resolveClaude = resolve;
        });

        let state = await collectAgentUsageSnapshot({
            now: 1000,
            collectors: {
                codex: async () => ({ provider: 'codex', status: 'unauthenticated', updatedAt: 1000, windows: [] }),
                antigravity: async () => ({
                    provider: 'antigravity',
                    status: 'ok',
                    updatedAt: 1000,
                    windows: [{ id: 'gemini-weekly', group: 'Gemini', label: 'Gemini', windowMinutes: 10080, usedPercent: 18, resetsAt: 9999999 }],
                }),
                claude: async () => ({ provider: 'claude', status: 'unauthenticated', updatedAt: 1000, windows: [] }),
            },
        });

        // Start a slow Claude-only patch while state is still at t=1000.
        const claudePatchPromise = collectAgentUsagePatch({
            previous: state,
            providers: ['claude'],
            now: 3000,
            collectors: {
                claude: () => claudePromise,
            },
        });

        // While Claude is in-flight, Codex usage history writes a newer account window at t=2000.
        const fakeUsage: CodexUsageSnapshot = {
            source: 'codex-session-jsonl',
            codexHome: '/tmp/codex',
            sessionsDir: '/tmp/codex/sessions',
            timeZone: 'Asia/Shanghai',
            scannedAt: 2000,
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
        const accountPatch = {
            scannedAt: 2000,
            codexAccountWindows: buildCodexAccountWindowsFromUsage([{ profileId: 'p1', usage: fakeUsage }], undefined, 'machine-1'),
        };
        state = mergeAgentUsageSnapshots(state, accountPatch);

        // Now resolve the delayed Claude patch and merge into LATEST state.
        resolveClaude({
            provider: 'claude',
            status: 'ok',
            planType: 'Max 20x',
            updatedAt: 3000,
            windows: [{ id: '5h', windowMinutes: 300, usedPercent: 10, resetsAt: 9999999, observedAt: 3000 }],
        });
        const claudePatch = await claudePatchPromise;
        state = mergeAgentUsageSnapshots(state, claudePatch);

        // Both Claude update AND Codex account window update survive; Antigravity is intact.
        expect(state.providers.claude?.status).toBe('ok');
        expect(state.providers.antigravity?.status).toBe('ok');
        expect(state.codexAccountWindows?.p1?.planType).toBe('Plus');
        expect(state.codexAccountWindows?.p1?.windows.map((w) => w.id)).toEqual(['weekly', '5h']);
    });
});
