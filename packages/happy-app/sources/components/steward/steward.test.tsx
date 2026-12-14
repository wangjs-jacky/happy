import * as React from 'react';
import { act } from 'react';
// @ts-expect-error renderer declarations are not installed
import TestRenderer from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_STEWARD_CONFIG,
    STEWARD_PROTOCOL_VERSION,
    createEmptyStewardUsageBucket,
    type StewardJudgmentRecord,
} from '@slopus/happy-wire';
import { StewardSuggestionCapsule } from './StewardSuggestionCapsule';
import { StewardContextMenuSection } from './StewardContextMenuSection';
import {
    applyStewardRecordUpdate,
    applyStewardSnapshot,
    getStewardMachineCache,
    resetStewardStore,
} from '@/sync/stewardStore';

vi.mock('react-native', () => ({
    Platform: { OS: 'web', select: (map: Record<string, unknown>) => map.web ?? map.default },
    Pressable: (props: any) => React.createElement('Pressable', props, props.children),
    Text: (props: any) => React.createElement('Text', props, props.children),
    TextInput: (props: any) => React.createElement('TextInput', props),
    View: (props: any) => React.createElement('View', props, props.children),
}));

vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({
        theme: {
            colors: {
                surface: '#fff',
                surfaceHigh: '#f8f3ea',
                surfacePressed: '#f0f0f2',
                surfaceSelected: '#eaeaea',
                divider: '#ebe3d6',
                accent: '#c96a3a',
                text: '#3d2e22',
                textSecondary: '#857566',
                textLink: '#3e84b0',
                textDestructive: '#ff3b30',
                shadow: { color: '#000', opacity: 0.1 },
            },
        },
    }),
    StyleSheet: {
        hairlineWidth: 1,
        create: (factory: any) => (typeof factory === 'function' ? factory({
            colors: {
                surface: '#fff',
                surfaceHigh: '#f8f3ea',
                surfacePressed: '#f0f0f2',
                surfaceSelected: '#eaeaea',
                divider: '#ebe3d6',
                accent: '#c96a3a',
                text: '#3d2e22',
                textSecondary: '#857566',
                textLink: '#3e84b0',
                textDestructive: '#ff3b30',
                shadow: { color: '#000', opacity: 0.1 },
            },
        }) : factory),
    },
}));

vi.mock('@expo/vector-icons', () => ({ Ionicons: (props: any) => React.createElement('Ionicons', props) }));
vi.mock('@/components/codingAgents/CodingAgentIcon', () => ({ CodingAgentIcon: (props: any) => React.createElement('CodingAgentIcon', props) }));
vi.mock('@/components/Switch', () => ({ Switch: (props: any) => React.createElement('Switch', props) }));
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}), mono: () => ({}) } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

let renderer: TestRenderer.ReactTestRenderer | null = null;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetStewardStore();
});

afterEach(() => {
    if (renderer) {
        act(() => renderer?.unmount());
        renderer = null;
    }
    vi.unstubAllGlobals();
});

describe('StewardSuggestionCapsule', () => {
    it('renders null (zero height) when no suggestion is active', () => {
        act(() => {
            renderer = TestRenderer.create(
                <StewardSuggestionCapsule suggestion={null} onAccept={vi.fn()} onDismiss={vi.fn()} />,
            );
        });
        expect(renderer!.toJSON()).toBeNull();
    });

    it('renders handoff suggestion with reason, CTA, and dismiss actions', () => {
        const onAccept = vi.fn();
        const onDismiss = vi.fn();
        act(() => {
            renderer = TestRenderer.create(
                <StewardSuggestionCapsule
                    suggestion={{
                        kind: 'handoff',
                        targetAgent: 'codex',
                        reason: '方案已成稿，要不要交给 Codex 独立审一轮？',
                        ctaLabel: '交接给 Codex',
                        prefillText: '请审阅上述方案',
                    }}
                    onAccept={onAccept}
                    onDismiss={onDismiss}
                />,
            );
        });
        expect(renderer!.root.findByProps({ testID: 'steward-suggestion-capsule' })).toBeTruthy();
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-suggestion-accept' }).props.onPress();
        });
        expect(onAccept).toHaveBeenCalledTimes(1);
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-suggestion-dismiss' }).props.onPress();
        });
        expect(onDismiss).toHaveBeenCalledTimes(1);
    });
});

describe('StewardContextMenuSection (+ menu integration)', () => {
    const sampleLog: StewardJudgmentRecord = {
        id: 'log-1',
        sessionId: 'sess-1',
        turnId: 'turn-3',
        createdAt: Date.now(),
        durationMs: 920,
        engine: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'low',
        outcome: 'suggested',
        summary: '方案成稿 → 建议交接给 Codex 审阅',
        feedback: null,
        feedbackNote: null,
        memoryKey: 'handoff-codex-review',
        usage: { inputTokens: 1500, cachedInputTokens: 500, outputTokens: 60, reported: true },
    };

    it('supports session mute, expands recent logs for thumbs up/down + note, and opens settings', () => {
        const onToggleSessionMute = vi.fn();
        const onRateLog = vi.fn();
        const onOpenSettings = vi.fn();
        const onBeforeAction = vi.fn();

        act(() => {
            renderer = TestRenderer.create(
                <StewardContextMenuSection
                    config={DEFAULT_STEWARD_CONFIG}
                    sessionMuted={false}
                    checking={false}
                    recentLogs={[sampleLog]}
                    onToggleSessionMute={onToggleSessionMute}
                    onRateLog={onRateLog}
                    onOpenSettings={onOpenSettings}
                    onBeforeAction={onBeforeAction}
                />,
            );
        });

        // Logs collapsed by default to keep + menu compact
        expect(renderer!.root.findAllByProps({ testID: 'steward-menu-logs-list' })).toHaveLength(0);

        // Expand recent logs
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-menu-toggle-logs' }).props.onPress();
        });
        expect(renderer!.root.findByProps({ testID: 'steward-log-item-log-1' })).toBeTruthy();

        // Thumbs up
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-log-up-log-1' }).props.onPress();
        });
        expect(onRateLog).toHaveBeenCalledWith('log-1', 'up');

        // Thumbs down + optional corrective note
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-log-down-log-1' }).props.onPress();
        });
        expect(onRateLog).toHaveBeenCalledWith('log-1', 'down');
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-log-note-input-log-1' }).props.onChangeText('前端别推 Codex');
        });
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-log-note-save-log-1' }).props.onPress();
        });
        expect(onRateLog).toHaveBeenLastCalledWith('log-1', 'down', '前端别推 Codex');

        // Open Settings dismisses + menu cleanly
        act(() => {
            renderer!.root.findByProps({ testID: 'steward-menu-open-settings' }).props.onPress();
        });
        expect(onBeforeAction).toHaveBeenCalledWith(true);
        expect(onOpenSettings).toHaveBeenCalledTimes(1);
    });
});

describe('stewardStore', () => {
    it('tracks snapshots, per-session mute, and live judgment record updates', () => {
        applyStewardSnapshot('m-1', {
            protocolVersion: STEWARD_PROTOCOL_VERSION,
            config: DEFAULT_STEWARD_CONFIG,
            sessionMuted: true,
            recentLogs: [],
            memories: [],
            stats: {
                today: createEmptyStewardUsageBucket(),
                last7d: createEmptyStewardUsageBucket(),
                all: createEmptyStewardUsageBucket(),
            },
        }, 'sess-a');

        expect(getStewardMachineCache('m-1')?.sessionMutedById['sess-a']).toBe(true);

        applyStewardRecordUpdate('m-1', {
            id: 'log-new',
            sessionId: 'sess-a',
            turnId: 't-1',
            createdAt: 1000,
            durationMs: 800,
            engine: 'codex',
            model: 'gpt-6.3-astra',
            effort: 'low',
            outcome: 'silent',
            summary: 'ok',
            usage: { inputTokens: 900, cachedInputTokens: 200, outputTokens: 25, reported: true },
        });
        expect(getStewardMachineCache('m-1')?.sessionLogsById['sess-a']).toHaveLength(1);
    });
});
