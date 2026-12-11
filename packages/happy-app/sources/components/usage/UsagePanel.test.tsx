import * as React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsagePanel, type UsagePanelTab } from './UsagePanel';
import { appThemes } from '@/themePacks';

// react-test-renderer does not publish TypeScript declarations with the package.
// @ts-expect-error The test only needs the small create/unmount surface typed below.
import TestRenderer from 'react-test-renderer';

const mocks = vi.hoisted(() => ({
    scrollToEnd: vi.fn(),
    calculateTotals: vi.fn(),
    credentials: { token: 'test' } as { token: string } | null,
    currentMachineId: null as string | null,
    currentCodexProfileId: null as string | null,
    extraSessions: {} as Record<string, { metadata: { machineId: string } }>,
    getUsageForPeriod: vi.fn(),
    language: 'en',
    machineRPC: vi.fn(),
    percentageDisplay: 'used' as 'used' | 'remaining',
    rosterMode: 'compact' as 'detailed' | 'compact',
    codexRefresh: vi.fn(),
    codexBindings: [] as Array<{ machineId: string; profileId: string | null; version: number }>,
    codexProfiles: [] as Array<{
        id: string;
        displayName: string;
        status: 'available' | 'needs-refresh' | 'invalid';
        credentialVersion: number;
        createdAt: string;
        updatedAt: string;
        lastValidatedAt: string | null;
        quota: {
            state: 'unknown' | 'current' | 'stale' | 'reset';
            remainingPercent: number | null;
            weeklyResetsAt: string | null;
            observedAt: string | null;
        };
    }>,
    machines: [] as Array<{
        active?: boolean;
        activeAt?: number;
        daemonState: unknown;
        id?: string;
        metadata?: { host?: string; displayName?: string; cliAvailability?: Record<string, boolean> };
    }>,
}));

vi.mock('react-native', () => {
    class Value {
        value: number;
        constructor(value: number) { this.value = value; }
        setValue(value: number) { this.value = value; }
        stopAnimation() {}
        interpolate(config: object) { return { value: this, ...config }; }
    }
    const animation = (value: Value, options: { toValue: number }) => ({
        start: (done?: (result: { finished: boolean }) => void) => {
            value.setValue(options.toValue);
            done?.({ finished: true });
        },
        stop: () => {},
    });
    return {
        ActivityIndicator: 'ActivityIndicator',
        Image: 'Image',
        Platform: {
            OS: 'web',
            select: (values: Record<string, unknown>) => values.web ?? values.default,
        },
        Pressable: 'Pressable',
        ScrollView: 'ScrollView',
        View: 'View',
        AccessibilityInfo: {
            isReduceMotionEnabled: () => Promise.resolve(true),
            addEventListener: () => ({ remove: () => {} }),
        },
        Animated: { Value, View: 'AnimatedView', timing: animation, spring: animation },
    };
});
vi.mock('@/components/StyledText', () => ({ Text: 'Text' }));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('react-native-unistyles', async () => {
    const { appThemes: actualThemes } = await vi.importActual<typeof import('@/themePacks')>('@/themePacks');
    const theme = actualThemes.ginghamDark;
    return {
        StyleSheet: {
            hairlineWidth: 1,
            absoluteFillObject: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
            create: (factory: unknown) => typeof factory === 'function'
                ? (factory as (value: typeof theme) => object)(theme)
                : factory,
        },
        useUnistyles: () => ({ theme }),
    };
});
vi.mock('@/auth/AuthContext', () => ({
    useAuth: () => ({ credentials: mocks.credentials }),
}));
vi.mock('@/sync/storage', () => ({
    storage: (selector: (state: unknown) => unknown) => selector({
        currentViewingSessionId: mocks.currentMachineId ? 'current-session' : null,
        sessions: {
            ...mocks.extraSessions,
            ...(mocks.currentMachineId ? {
                'current-session': {
                    metadata: {
                        machineId: mocks.currentMachineId,
                        codexAccountProfileId: mocks.currentCodexProfileId,
                    },
                },
            } : {}),
        },
    }),
    useAllMachines: () => mocks.machines,
    useLocalSettingMutable: (key: string) => {
        const [val, setVal] = React.useState(
            key === 'usagePercentageDisplay' ? mocks.percentageDisplay : mocks.rosterMode,
        );
        return [val, (next: any) => {
            if (key === 'usagePercentageDisplay') mocks.percentageDisplay = next;
            if (key === 'usageRosterMode') mocks.rosterMode = next;
            setVal(next);
        }];
    },
}));
vi.mock('@/sync/apiUsage', () => ({
    getUsageForPeriod: mocks.getUsageForPeriod,
    calculateTotals: mocks.calculateTotals,
}));
vi.mock('@/sync/apiSocket', () => ({
    apiSocket: { machineRPC: mocks.machineRPC },
}));
vi.mock('@/hooks/useCodexAccounts', () => ({
    useCodexAccounts: () => ({
        profiles: mocks.codexProfiles,
        bindings: mocks.codexBindings,
        migration: 'none',
        loading: false,
        busy: false,
        error: null,
        refresh: mocks.codexRefresh,
        rename: vi.fn(),
        remove: vi.fn(),
        bind: vi.fn(),
    }),
}));
vi.mock('./UsageChart', () => ({ UsageChart: 'UsageChart' }));
vi.mock('./UsageBar', () => ({ UsageBar: 'UsageBar' }));
vi.mock('@/components/ItemGroup', () => ({ ItemGroup: 'ItemGroup' }));
vi.mock('@/components/Item', () => ({ Item: 'Item' }));
vi.mock('@/utils/errors', () => ({ HappyError: class HappyError extends Error {} }));
vi.mock('@/text', () => ({
    getCurrentLanguage: () => mocks.language,
    t: (key: string, values?: Record<string, unknown>) => {
        if (key === 'machine.codexUsageHeatmapDay' && mocks.language === 'zh-Hans' && values) {
            return `${values.date}：${values.tokens} token · ${values.sessions} 个会话`;
        }
        return values ? `${key}:${JSON.stringify(values)}` : key;
    },
}));

const emptyTotals = {
    totalTokens: 0,
    totalCost: 0,
    tokensByModel: {},
    costByModel: {},
};

async function renderUsagePanel(props?: { sessionId?: string; initialTab?: UsagePanelTab; initialProvider?: 'codex' | 'antigravity' | 'claude' | null }) {
    let renderer: any;
    await act(async () => {
        renderer = TestRenderer.create(<UsagePanel {...props} />, {
            createNodeMock: (element: { props: { testID?: string } }) =>
                element.props.testID === 'codex-usage-heatmap-scroll'
                    ? { scrollToEnd: mocks.scrollToEnd }
                    : null,
        });
    });
    await act(async () => {
        await Promise.resolve();
    });
    return renderer;
}

function findPressableByTestID(renderer: any, testID: string) {
    const match = renderer.root
        .findAllByType('Pressable')
        .find((node: any) => node.props.testID === testID);
    if (!match) {
        throw new Error(`Pressable with testID="${testID}" not found`);
    }
    return match;
}

function textValue(node: { props: { children?: unknown } }): string {
    const children = node.props.children;
    if (Array.isArray(children)) {
        return children.map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item) : '')).join('');
    }
    return String(children ?? '');
}

describe('UsagePanel', () => {
    const originalConsoleError = console.error;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        mocks.credentials = { token: 'test' };
        mocks.currentMachineId = null;
        mocks.extraSessions = {};
        mocks.currentCodexProfileId = null;
        mocks.language = 'en';
        mocks.machines = [];
        mocks.codexProfiles = [];
        mocks.codexBindings = [];
        mocks.percentageDisplay = 'used';
        mocks.rosterMode = 'compact';
        mocks.getUsageForPeriod.mockReset();
        mocks.calculateTotals.mockReset();
        mocks.machineRPC.mockReset();
        mocks.codexRefresh.mockReset();
        mocks.machineRPC.mockResolvedValue({ type: 'success' });
        mocks.codexRefresh.mockResolvedValue(true);
        mocks.calculateTotals.mockReturnValue(emptyTotals);
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
            if (values[0] === 'react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer') return;
            originalConsoleError(...values);
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        consoleErrorSpy.mockRestore();
    });

    it('renders the unified multi-agent roster on overview and toggles used/remaining display', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-11T10:00:00.000Z'));
        mocks.getUsageForPeriod.mockResolvedValue({ usage: [] });
        mocks.machines = [{
            id: 'mac-1',
            active: true,
            daemonState: {
                agentUsage: {
                    version: 1,
                    scannedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                    providers: {
                        codex: {
                            provider: 'codex',
                            status: 'ok',
                            planType: 'Pro',
                            updatedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                            windows: [
                                { id: 'weekly', windowMinutes: 10080, usedPercent: 56, resetsAt: Date.parse('2026-12-17T09:00:00.000Z') },
                                { id: '5h', windowMinutes: 300, usedPercent: 14, resetsAt: Date.parse('2026-12-11T14:00:00.000Z') },
                            ],
                        },
                        antigravity: {
                            provider: 'antigravity',
                            status: 'ok',
                            updatedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                            windows: [
                                { id: 'gemini-weekly', group: 'Gemini', label: 'Gemini', windowMinutes: 10080, usedPercent: 19, resetsAt: Date.parse('2026-12-16T17:00:00.000Z') },
                                { id: 'gemini-5h', group: 'Gemini', label: 'Gemini', windowMinutes: 300, usedPercent: 3, resetsAt: Date.parse('2026-12-11T14:48:00.000Z') },
                            ],
                        },
                        claude: {
                            provider: 'claude',
                            status: 'unauthenticated',
                            updatedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                            windows: [],
                            errorCode: 'not-signed-in',
                        },
                    },
                },
            },
        }];

        const renderer = await renderUsagePanel();
        expect(renderer.root.findByProps({ testID: 'agent-usage-roster' })).toBeTruthy();

        let texts = renderer.root.findAllByType('Text').map(textValue);
        expect(texts).toContain('56%');
        expect(texts).toContain('19%');

        // Toggle from used → remaining
        act(() => findPressableByTestID(renderer, 'agent-usage-display-toggle').props.onPress());
        texts = renderer.root.findAllByType('Text').map(textValue);
        expect(texts).toContain('44%');
        expect(texts).toContain('81%');

        // Drill down into Antigravity detail view
        act(() => findPressableByTestID(renderer, 'agent-usage-row-antigravity').props.onPress());
        expect(renderer.root.findByProps({ testID: 'agent-usage-detail-antigravity' })).toBeTruthy();
        texts = renderer.root.findAllByType('Text').map(textValue);
        expect(texts).toContain('97%'); // 100 - 3% remaining for 5h

        // Navigate back to roster
        act(() => findPressableByTestID(renderer, 'agent-usage-detail-back').props.onPress());
        expect(renderer.root.findByProps({ testID: 'agent-usage-roster' })).toBeTruthy();

        act(() => renderer.unmount());
    });

    it('switches Codex account quota in detail while preserving current machine local activity in history', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-09-14T10:00:00.000Z'));
        mocks.getUsageForPeriod.mockResolvedValue({ usage: [] });
        mocks.percentageDisplay = 'remaining';
        mocks.codexProfiles = [
            {
                id: '00000000-0000-4000-8000-000000000001', displayName: 'Codex · 5C7D', status: 'available', credentialVersion: 1,
                createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', lastValidatedAt: '2026-09-01T00:00:00.000Z',
                quota: { state: 'current', remainingPercent: 77, weeklyResetsAt: '2026-09-19T09:15:00.000Z', observedAt: '2026-09-14T09:00:00.000Z' },
            },
            {
                id: '00000000-0000-4000-8000-000000000002', displayName: 'Codex · 8A6C', status: 'available', credentialVersion: 1,
                createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', lastValidatedAt: '2026-09-01T00:00:00.000Z',
                quota: { state: 'current', remainingPercent: 98, weeklyResetsAt: '2026-09-19T08:15:00.000Z', observedAt: '2026-09-14T09:05:00.000Z' },
            },
        ];
        mocks.currentMachineId = 'current-machine';
        mocks.currentCodexProfileId = mocks.codexProfiles[1].id;
        const day = (date: string, totalTokens: number) => ({
            date, inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
            totalTokens, tokenCountEvents: 1, sessions: 1, totalOnlyTokens: 0,
        });
        mocks.machines = [{
            id: 'current-machine',
            active: true,
            daemonState: {
                codexUsage: { source: 'codex-session-jsonl', scannedAt: Date.UTC(2026, 8, 14), days: [day('2026-09-14', 300)] },
                codexAccountUsage: [
                    { profileId: mocks.codexProfiles[0].id, usage: { source: 'codex-session-jsonl', scannedAt: Date.UTC(2026, 8, 14), days: [day('2026-09-14', 100)] } },
                    { profileId: mocks.codexProfiles[1].id, usage: { source: 'codex-session-jsonl', scannedAt: Date.UTC(2026, 8, 14), days: [day('2026-09-14', 900)] } },
                ],
            },
        }];

        const renderer = await renderUsagePanel({ initialProvider: 'codex' });
        expect(renderer.root.findAllByType('Text').map(textValue)).toContain('98%');

        const firstAccount = renderer.root.findByProps({ testID: `codex-usage-scope-${mocks.codexProfiles[0].id}` });
        act(() => firstAccount.props.onPress());
        expect(renderer.root.findAllByType('Text').map(textValue)).toContain('77%');

        // Switch to History & Stats tab — local machine heatmap remains 300 tokens regardless of chosen profile.
        act(() => renderer.root.findByProps({ testID: 'usage-panel-tab-history' }).props.onPress());
        expect(renderer.root.findByProps({ testID: 'codex-usage-day-2026-09-14' }).props.accessibilityLabel).toContain('"tokens":"300"');

        act(() => renderer.unmount());
    });

    it('uses semantic ginghamDark surface states for Codex account scope chips', async () => {
        mocks.getUsageForPeriod.mockResolvedValue({ usage: [] });
        mocks.codexProfiles = [{
            id: '00000000-0000-4000-8000-000000000001', displayName: 'Codex · 5C7D', status: 'available', credentialVersion: 1,
            createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', lastValidatedAt: null,
            quota: { state: 'unknown', remainingPercent: null, weeklyResetsAt: null, observedAt: null },
        }];

        const renderer = await renderUsagePanel({ initialProvider: 'codex' });
        const selectedAccount = findPressableByTestID(renderer, `codex-usage-scope-${mocks.codexProfiles[0].id}`);

        expect(typeof selectedAccount.props.style).toBe('function');
        expect(selectedAccount.props.style({ pressed: false })).toContainEqual(expect.objectContaining({ backgroundColor: appThemes.ginghamDark.colors.surface }));
        expect(selectedAccount.props.style({ pressed: true })).toContainEqual(expect.objectContaining({ backgroundColor: appThemes.ginghamDark.colors.surfacePressed }));
        expect(selectedAccount.props.style({ pressed: false })).toContainEqual(expect.objectContaining({ backgroundColor: appThemes.ginghamDark.colors.surfaceSelected }));

        act(() => renderer.unmount());
    });

    it('does not leak unattributed local JSONL log rate limits as a Codex account balance', async () => {
        mocks.getUsageForPeriod.mockResolvedValue({ usage: [] });
        mocks.machines = [{
            daemonState: {
                codexUsage: {
                    source: 'codex-session-jsonl',
                    scannedAt: 200,
                    latestEvent: {
                        rateLimits: {
                            planType: 'pro',
                            primary: { usedPercent: 49, windowMinutes: 10080 },
                        },
                    },
                },
            },
        }];

        const renderer = await renderUsagePanel();
        const texts = renderer.root.findAllByType('Text').map(textValue);

        expect(texts).not.toContain('51%');
        expect(texts).not.toContain('49%');

        act(() => renderer.unmount());
    });

    it.each([
        ['current', 'current', true, '100'],
        ['missing', 'missing', false, null],
        ['ambiguous', null, true, null],
    ] as const)('isolates local history with %s machine context', async (_, currentId, active, expected) => {
        mocks.getUsageForPeriod.mockResolvedValue({ usage: [] });
        mocks.currentMachineId = currentId;
        mocks.machines = ['current', 'other'].map((id, index) => ({
            id,
            active,
            daemonState: {
                codexUsage: {
                    source: 'codex-session-jsonl',
                    scannedAt: Date.UTC(2026, 8, 14),
                    days: [{ date: '2026-09-14', totalTokens: (index + 1) * 100, sessions: 1 }],
                },
            },
        }));
        const renderer = await renderUsagePanel({ initialTab: 'history' });
        const cells = renderer.root.findAllByProps({ testID: 'codex-usage-day-2026-09-14' });
        if (expected) {
            expect(cells).toHaveLength(1);
            expect(cells[0].props.accessibilityLabel).toContain(`"tokens":"${expected}"`);
            expect(mocks.machineRPC).toHaveBeenCalledWith(
                'current',
                'refresh-codex-usage',
                {},
                expect.objectContaining({ timeoutMs: expect.any(Number) }),
            );
        } else {
            expect(cells).toHaveLength(0);
            expect(mocks.machineRPC).not.toHaveBeenCalled();
        }
        act(() => renderer.unmount());
    });

    it('uses explicit session context and resets selected day when changing machines', async () => {
        mocks.getUsageForPeriod.mockResolvedValue({ usage: [] });
        mocks.currentMachineId = 'current';
        mocks.extraSessions = { explicit: { metadata: { machineId: 'other' } } };
        mocks.machines = ['current', 'other'].map((id, index) => ({
            id,
            active: true,
            daemonState: {
                codexUsage: {
                    source: 'codex-session-jsonl',
                    scannedAt: Date.UTC(2026, 8, 14),
                    days: [{ date: '2026-09-14', totalTokens: (index + 1) * 100, sessions: 1 }],
                },
            },
        }));
        const renderer = await renderUsagePanel({ initialTab: 'history' });
        act(() => renderer.root.findByProps({ testID: 'codex-usage-day-2026-09-13' }).props.onPress());
        mocks.machineRPC.mockClear();
        await act(async () => renderer.update(<UsagePanel sessionId="explicit" initialTab="history" />));
        const day = renderer.root.findByProps({ testID: 'codex-usage-day-2026-09-14' });
        expect(day.props.accessibilityLabel).toContain('"tokens":"200"');
        expect(day.props.accessibilityState.selected).toBe(true);
        expect(mocks.machineRPC).toHaveBeenCalledWith(
            'other',
            'refresh-codex-usage',
            {},
            expect.objectContaining({ timeoutMs: expect.any(Number) }),
        );
        act(() => renderer.unmount());
    });

    it('uses selected-tab semantics for API token and cost charts in history tab', async () => {
        const usage = [{
            timestamp: 1,
            tokens: { 'test-model': 12 },
            cost: { 'test-model': 0.01 },
            reportCount: 1,
        }];
        mocks.getUsageForPeriod.mockResolvedValue({ usage });
        mocks.calculateTotals.mockReturnValue({
            totalTokens: 12,
            totalCost: 0.01,
            tokensByModel: { 'test-model': 12 },
            costByModel: { 'test-model': 0.01 },
        });
        const renderer = await renderUsagePanel({ initialTab: 'history' });

        const metricTabs = renderer.root.findAllByType('Pressable')
            .filter((node: any) => node.props.accessibilityRole === 'tab')
            .filter((node: any) => {
                const text = node.findAllByType('Text').map(textValue);
                return text.includes('usage.tokens') || text.includes('usage.cost');
            });

        expect(metricTabs.map((node: any) => node.props['aria-selected'])).toEqual([true, false]);

        act(() => metricTabs[1].props.onPress());
        const updatedMetricTabs = renderer.root.findAllByType('Pressable')
            .filter((node: any) => node.props.accessibilityRole === 'tab')
            .filter((node: any) => {
                const text = node.findAllByType('Text').map(textValue);
                return text.includes('usage.tokens') || text.includes('usage.cost');
            });
        expect(updatedMetricTabs.map((node: any) => node.props['aria-selected'])).toEqual([false, true]);

        act(() => renderer.unmount());
    });

    it('ignores an older API usage request that resolves after the latest session request', async () => {
        let resolveFirst!: (value: { usage: unknown[] }) => void;
        let resolveSecond!: (value: { usage: unknown[] }) => void;
        const firstRequest = new Promise<{ usage: unknown[] }>((resolve) => {
            resolveFirst = resolve;
        });
        const secondRequest = new Promise<{ usage: unknown[] }>((resolve) => {
            resolveSecond = resolve;
        });
        mocks.getUsageForPeriod.mockImplementation((_credentials: unknown, _period: unknown, sessionId: string) => (
            sessionId === 'first' ? firstRequest : secondRequest
        ));

        let renderer: any;
        await act(async () => {
            renderer = TestRenderer.create(<UsagePanel sessionId="first" initialTab="history" />);
        });
        await act(async () => {
            renderer.update(<UsagePanel sessionId="second" initialTab="history" />);
        });

        const latestUsage = [{
            timestamp: 2,
            tokens: { latest: 5 },
            cost: { latest: 0.02 },
            reportCount: 1,
        }];
        await act(async () => {
            resolveSecond({ usage: latestUsage });
            await Promise.resolve();
        });
        expect(renderer.root.findByType('UsageChart').props.data).toEqual(latestUsage);

        const staleUsage = [{
            timestamp: 1,
            tokens: { stale: 9 },
            cost: { stale: 0.09 },
            reportCount: 1,
        }];
        await act(async () => {
            resolveFirst({ usage: staleUsage });
            await Promise.resolve();
        });
        expect(renderer.root.findByType('UsageChart').props.data).toEqual(latestUsage);

        act(() => renderer.unmount());
    });
});
