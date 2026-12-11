import * as React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appThemes } from '@/themePacks';

// @ts-expect-error react-test-renderer has no published type declarations.
import TestRenderer from 'react-test-renderer';

const mocks = vi.hoisted(() => ({
    onOpenChange: vi.fn(),
    onOpenUsageDialog: vi.fn(),
    onManageAccounts: vi.fn(),
    refreshAll: vi.fn(),
    refreshProvider: vi.fn(),
    refreshCodexProfile: vi.fn(),
    togglePercentageDisplay: vi.fn(),
    setRosterMode: vi.fn(),
    triggerFocus: vi.fn(),
    firstActionFocus: vi.fn(),
    keydownListeners: [] as Array<(event: any) => void>,
    percentageDisplay: 'used' as 'used' | 'remaining',
    rosterMode: 'compact' as 'detailed' | 'compact',
}));

vi.mock('react-dom', () => ({
    createPortal: (node: React.ReactNode) => node,
}));
vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const Pressable = ReactModule.forwardRef<any, any>((props, ref) => {
        ReactModule.useImperativeHandle(ref, () => ({
            focus: props.testID === 'sidebar-usage-strip-trigger' || props.testID === 'sidebar-usage-rail-trigger'
                ? mocks.triggerFocus
                : mocks.firstActionFocus,
            getBoundingClientRect: () => ({ left: 10, right: 270, top: 820, bottom: 860, width: 260 }),
        }), [props.testID]);
        return ReactModule.createElement('Pressable', props, props.children);
    });
    return {
        ActivityIndicator: 'ActivityIndicator',
        Image: 'Image',
        Platform: { OS: 'web', select: (values: any) => values.web ?? values.default },
        Pressable,
        ScrollView: 'ScrollView',
        View: 'View',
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
            create: (factory: unknown) => typeof factory === 'function'
                ? (factory as (value: typeof theme) => object)(theme)
                : factory,
        },
        useUnistyles: () => ({ theme }),
    };
});
vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) => (
        params ? `${key}:${JSON.stringify(params)}` : key
    ),
}));
vi.mock('@/hooks/useAgentUsage', () => ({
    useAgentUsage: () => ({
        machines: [{ id: 'mac-1', active: true, metadata: { displayName: 'Mac mini' } }],
        selectedMachine: { id: 'mac-1', active: true, metadata: { displayName: 'Mac mini' } },
        selectedMachineId: 'mac-1',
        setSelectedMachineId: vi.fn(),
        providers: [
            {
                provider: 'codex',
                displayName: 'Codex',
                status: 'ok',
                planType: 'Pro',
                accountLabel: 'Codex · Pro',
                updatedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                windows: [
                    { id: 'weekly', windowMinutes: 10080, usedPercent: 56, resetsAt: Date.parse('2026-12-17T09:00:00.000Z') },
                    { id: '5h', windowMinutes: 300, usedPercent: 12, resetsAt: Date.parse('2026-12-11T14:00:00.000Z') },
                ],
                tightestWindow: { id: 'weekly', windowMinutes: 10080, usedPercent: 56, resetsAt: Date.parse('2026-12-17T09:00:00.000Z') },
                errorCode: null,
                awaitingInitialRead: false,
                codexAccounts: [],
            },
            {
                provider: 'antigravity',
                displayName: 'Antigravity',
                status: 'ok',
                planType: null,
                accountLabel: null,
                updatedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                windows: [
                    { id: 'gemini-weekly', group: 'Gemini', label: 'Gemini', windowMinutes: 10080, usedPercent: 18, resetsAt: Date.parse('2026-12-16T17:00:00.000Z') },
                    { id: 'gemini-5h', group: 'Gemini', label: 'Gemini', windowMinutes: 300, usedPercent: 3, resetsAt: Date.parse('2026-12-11T14:48:00.000Z') },
                ],
                tightestWindow: { id: 'gemini-weekly', group: 'Gemini', label: 'Gemini', windowMinutes: 10080, usedPercent: 18, resetsAt: Date.parse('2026-12-16T17:00:00.000Z') },
                errorCode: null,
                awaitingInitialRead: false,
            },
            {
                provider: 'claude',
                displayName: 'Claude',
                status: 'unauthenticated',
                planType: null,
                accountLabel: null,
                updatedAt: Date.parse('2026-12-11T09:59:00.000Z'),
                windows: [],
                tightestWindow: null,
                errorCode: 'not-signed-in',
                awaitingInitialRead: false,
            },
        ],
        codexAccounts: { profiles: [], bindings: [], loading: false, busy: false, error: null },
        activeCodexProfileId: null,
        setSelectedCodexProfileId: vi.fn(),
        percentageDisplay: mocks.percentageDisplay,
        togglePercentageDisplay: mocks.togglePercentageDisplay,
        rosterMode: mocks.rosterMode,
        setRosterMode: mocks.setRosterMode,
        isRefreshingAll: false,
        isProviderRefreshing: () => false,
        isCodexProfileRefreshing: () => false,
        refreshAll: mocks.refreshAll,
        refreshProvider: mocks.refreshProvider,
        refreshCodexProfile: mocks.refreshCodexProfile,
        now: Date.parse('2026-12-11T10:00:00.000Z'),
    }),
}));

import { SidebarUsageStrip } from './SidebarUsageStrip.web';

function textValue(node: { props: { children?: unknown } }): string {
    const children = node.props.children;
    if (Array.isArray(children)) {
        return children.map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item) : '')).join('');
    }
    return String(children ?? '');
}

describe('SidebarUsageStrip.web', () => {
    const originalWindow = (globalThis as any).window;
    const originalDocument = (globalThis as any).document;
    const originalConsoleError = console.error;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        mocks.keydownListeners = [];
        mocks.percentageDisplay = 'used';
        mocks.rosterMode = 'compact';
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        (globalThis as any).window = {
            innerWidth: 1280,
            innerHeight: 900,
            addEventListener: (event: string, listener: (e: any) => void) => {
                if (event === 'keydown') mocks.keydownListeners.push(listener);
            },
            removeEventListener: (event: string, listener: (e: any) => void) => {
                if (event === 'keydown') {
                    mocks.keydownListeners = mocks.keydownListeners.filter((item) => item !== listener);
                }
            },
        };
        (globalThis as any).document = { body: {} };
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
            if (values[0] === 'react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer') return;
            originalConsoleError(...values);
        });
    });

    afterEach(() => {
        (globalThis as any).window = originalWindow;
        (globalThis as any).document = originalDocument;
        consoleErrorSpy.mockRestore();
        vi.useRealTimers();
    });

    it('renders compact provider chips and refreshes without toggling the popover', () => {
        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(
                <SidebarUsageStrip
                    open={false}
                    onOpenChange={mocks.onOpenChange}
                    onOpenUsageDialog={mocks.onOpenUsageDialog}
                    onManageAccounts={mocks.onManageAccounts}
                />,
            );
        });

        const texts = renderer.root.findAllByType('Text').map(textValue);
        expect(texts).toContain('usage.usedLabel');
        expect(texts).toContain('56%');
        expect(texts).toContain('18%');

        const stopPropagation = vi.fn();
        act(() => {
            renderer.root.findByProps({ testID: 'sidebar-usage-strip-refresh' }).props.onPress({ stopPropagation });
        });
        expect(stopPropagation).toHaveBeenCalledOnce();
        expect(mocks.refreshAll).toHaveBeenCalledOnce();
        expect(mocks.onOpenChange).not.toHaveBeenCalled();

        // Uses ginghamDark semantic hover/pressed surface tokens.
        const trigger = renderer.root.findByProps({ testID: 'sidebar-usage-strip-trigger' });
        expect(trigger.props.style({ pressed: true })).toContainEqual(
            expect.objectContaining({ backgroundColor: appThemes.ginghamDark.colors.surfacePressed }),
        );

        act(() => renderer.unmount());
    });

    it('supports inline provider drill-down and two-step Escape before closing and restoring focus', () => {
        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(
                <SidebarUsageStrip
                    open
                    onOpenChange={mocks.onOpenChange}
                    onOpenUsageDialog={mocks.onOpenUsageDialog}
                    onManageAccounts={mocks.onManageAccounts}
                />,
            );
        });
        act(() => vi.runOnlyPendingTimers());
        expect(mocks.firstActionFocus).toHaveBeenCalledOnce();

        // Drill into Antigravity detail inside popover
        act(() => {
            renderer.root.findByProps({ testID: 'agent-usage-row-antigravity' }).props.onPress();
        });
        expect(renderer.root.findByProps({ testID: 'agent-usage-detail-antigravity' })).toBeTruthy();

        // First Escape returns to roster overview without closing popover
        const escapeEvent1 = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
        act(() => {
            mocks.keydownListeners.forEach((listener) => listener(escapeEvent1));
        });
        expect(mocks.onOpenChange).not.toHaveBeenCalled();
        expect(renderer.root.findByProps({ testID: 'agent-usage-roster' })).toBeTruthy();

        // Second Escape closes popover
        const escapeEvent2 = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
        act(() => {
            mocks.keydownListeners.forEach((listener) => listener(escapeEvent2));
        });
        expect(mocks.onOpenChange).toHaveBeenCalledWith(false);

        // Rerender closed and verify focus restores to trigger
        act(() => {
            renderer.update(
                <SidebarUsageStrip
                    open={false}
                    onOpenChange={mocks.onOpenChange}
                    onOpenUsageDialog={mocks.onOpenUsageDialog}
                    onManageAccounts={mocks.onManageAccounts}
                />,
            );
        });
        act(() => vi.runOnlyPendingTimers());
        expect(mocks.triggerFocus).toHaveBeenCalledOnce();

        act(() => renderer.unmount());
    });

    it('opens history dialog and account management from popover footer links', () => {
        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(
                <SidebarUsageStrip
                    open
                    onOpenChange={mocks.onOpenChange}
                    onOpenUsageDialog={mocks.onOpenUsageDialog}
                    onManageAccounts={mocks.onManageAccounts}
                />,
            );
        });

        act(() => {
            renderer.root.findByProps({ testID: 'agent-usage-open-history' }).props.onPress();
        });
        expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
        expect(mocks.onOpenUsageDialog).toHaveBeenCalledWith({ initialTab: 'history' });

        act(() => {
            renderer.root.findByProps({ testID: 'agent-usage-manage-accounts' }).props.onPress();
        });
        expect(mocks.onManageAccounts).toHaveBeenCalledOnce();

        act(() => renderer.unmount());
    });

    it('renders compact icon trigger in collapsed railMode', () => {
        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(
                <SidebarUsageStrip
                    railMode
                    open={false}
                    onOpenChange={mocks.onOpenChange}
                    onOpenUsageDialog={mocks.onOpenUsageDialog}
                    onManageAccounts={mocks.onManageAccounts}
                />,
            );
        });

        const trigger = renderer.root.findByProps({ testID: 'sidebar-usage-rail-trigger' });
        act(() => trigger.props.onPress());
        expect(mocks.onOpenChange).toHaveBeenCalledWith(true);

        act(() => renderer.unmount());
    });
});
