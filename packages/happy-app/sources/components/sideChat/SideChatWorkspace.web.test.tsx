// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

const mocks = vi.hoisted(() => ({
    accountKey: 'acct-test',
    sessions: {} as Record<string, Session>,
    sessionMessages: {} as Record<string, { messages: any[] }>,
    materializeSideChatSession: vi.fn(),
    promoteSideChatSession: vi.fn(),
    archiveSideChatSession: vi.fn(),
    stageSessionMessage: vi.fn(),
    bringBackAdd: vi.fn(),
    updateSessionDraft: vi.fn(),
}));

vi.mock('react-native', () => ({
    Platform: { OS: 'web', select: (values: Record<string, unknown>) => values.web ?? values.default },
}));
vi.mock('react-native-unistyles', async () => {
    const { appThemes } = await import('@/themePacks');
    return { useUnistyles: () => ({ theme: appThemes.ginghamDark }) };
});
vi.mock('@/auth/accountRuntime', () => ({
    getActiveAccountKey: () => mocks.accountKey,
    accountRuntimeCurrent: () => true,
    accountStorageId: () => 'test-storage',
}));
vi.mock('@/text', async () => {
    const { zhHans } = await import('@/text/translations/zh-Hans');
    return {
        t: (key: string, params?: unknown) => {
            const value = key.split('.').reduce((acc: any, part) => acc[part], zhHans);
            return typeof value === 'function' ? value(params) : value;
        },
    };
});
vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({
            sessions: mocks.sessions,
            sessionMessages: mocks.sessionMessages,
            updateSessionDraft: mocks.updateSessionDraft,
        }),
    },
    useAllSessions: () => Object.values(mocks.sessions),
    useMachine: () => null,
    useSetting: () => ({}),
}));
vi.mock('@/sync/sideChatSession', async () => {
    const { resolvePortableForkAgent } = await import('@/sync/portableForkRuntime');
    return {
        resolvePortableForkAgent,
        listSessionSideChats: (sessions: Record<string, Session>, parentSessionId: string) =>
            Object.values(sessions).filter(s => s.metadata?.sideChat?.parentSessionId === parentSessionId),
        materializeSideChatSession: (...args: unknown[]) => mocks.materializeSideChatSession(...args),
        promoteSideChatSession: (...args: unknown[]) => mocks.promoteSideChatSession(...args),
        archiveSideChatSession: (...args: unknown[]) => mocks.archiveSideChatSession(...args),
    };
});
vi.mock('@/sync/messageStagingQueueRuntime', () => ({
    stageSessionMessage: (...args: unknown[]) => mocks.stageSessionMessage(...args),
}));
vi.mock('@/components/annotations/annotationRuntime', async () => {
    const { createAnnotationDraftStore } = await import('@/components/annotations/annotationDraft');
    const { useCallback, useSyncExternalStore } = await import('react');
    let seq = 0;
    const store = createAnnotationDraftStore({ read: () => undefined, write: () => {}, newId: () => `ann-${++seq}` });
    return {
        annotationDraftStore: store,
        useMessageAnnotations: (sessionId: string) =>
            useSyncExternalStore(store.subscribe, useCallback(() => store.getSnapshot(sessionId), [sessionId])),
    };
});
vi.mock('@/components/annotations/MessageAnnotations', async () => {
    const { annotationDraftStore } = await import('@/components/annotations/annotationRuntime');
    return {
        prepareAnnotatedMessage: (sessionId: string, text: string) => {
            const annotations = annotationDraftStore.getSnapshot(sessionId);
            return {
                text,
                displayText: text,
                annotations,
                annotationReview: undefined,
                commit: () => annotationDraftStore.clearSubmitted(sessionId, annotations),
            };
        },
    };
});
vi.mock('@/components/annotations/annotationDrag', () => ({
    getActiveAnnotationDrag: () => null,
    subscribeAnnotationDragActive: () => () => {},
    registerAnnotationDropTarget: () => () => {},
}));
vi.mock('./bringBackRuntime', () => ({
    bringBackDraftStore: { add: (...args: unknown[]) => mocks.bringBackAdd(...args) },
}));

import { SideChatWorkspace } from './SideChatWorkspace.web';
import { useSideChatWorkspaceStore } from './useSideChatWorkspaceStore';

function makeParentSession(): Session {
    return {
        id: 'parent-1',
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/repo',
            host: 'mac',
            machineId: 'm-1',
            flavor: 'antigravity',
            summary: { text: '排查 Socket 断连', updatedAt: 1000 },
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
    };
}

let root: Root;
let mount: HTMLDivElement;

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    useSideChatWorkspaceStore.getState().resetForTest();
    mocks.sessions = { 'parent-1': makeParentSession() };
    mocks.sessionMessages = {};
    mocks.materializeSideChatSession.mockReset();
    mocks.promoteSideChatSession.mockReset();
    mocks.archiveSideChatSession.mockReset();
    mocks.stageSessionMessage.mockReset();
    mocks.bringBackAdd.mockReset();
});

afterEach(() => {
    act(() => root.unmount());
    mount.remove();
});

describe('SideChatWorkspace.web', () => {
    it('supports launcher -> lazy draft -> switch agent -> materialize -> promote to live session -> bring summary back', async () => {
        const parent = mocks.sessions['parent-1'];
        mocks.materializeSideChatSession.mockResolvedValue({ type: 'success', sessionId: 'side-live-1' });
        mocks.stageSessionMessage.mockResolvedValue(undefined);
        mocks.sessionMessages['side-live-1'] = {
            messages: [
                { kind: 'user-text', id: 'u1', localId: null, createdAt: 1, text: '先帮我修 fileIO.ts' },
                { kind: 'agent-text', id: 'a1', localId: null, createdAt: 2, text: '已改为 256KB 分片读取，不再超过 1MB 限制。' },
            ],
        };

        const render = () => (
            <SideChatWorkspace
                parentSessionId="parent-1"
                parentSession={parent}
                canShowFilePanel
                onOpenFiles={vi.fn()}
                onOpenCapabilities={vi.fn()}
                renderEmbeddedSession={(id) => <div data-testid={`embedded-${id}`}>embedded:{id}</div>}
                onTransferAnnotationsToTarget={vi.fn()}
            />
        );

        act(() => root.render(render()));
        expect(document.querySelector('[data-testid=sidechat-launcher]')).not.toBeNull();
        expect(mocks.materializeSideChatSession).not.toHaveBeenCalled();

        // Click "侧聊" -> opens lazy draft without spawning any session
        act(() => (document.querySelector('[data-testid=sidechat-launcher-new]') as HTMLButtonElement).click());
        expect(document.querySelector('[data-testid=sidechat-draft-view]')).not.toBeNull();
        expect(mocks.materializeSideChatSession).not.toHaveBeenCalled();

        // Open agent picker and switch to Codex
        act(() => (document.querySelector('[data-testid=sidechat-agent-picker-trigger]') as HTMLButtonElement).click());
        expect(document.querySelector('[data-testid=sidechat-agent-picker]')).not.toBeNull();
        act(() => (document.querySelector('[data-testid=sidechat-agent-option-codex]') as HTMLButtonElement).click());
        act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(document.querySelector('[data-testid=sidechat-agent-picker]')).toBeNull();

        // Type first message & send
        const input = document.querySelector('[data-testid=sidechat-draft-input]') as HTMLTextAreaElement;
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '先帮我把 fileIO 改成分片读取');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            (document.querySelector('[data-testid=sidechat-draft-send]') as HTMLButtonElement).click();
        });

        expect(mocks.materializeSideChatSession).toHaveBeenCalledWith(expect.objectContaining({
            parentSessionId: 'parent-1',
            targetAgent: 'codex',
            targetModelMode: null,
        }));
        expect(mocks.stageSessionMessage).toHaveBeenCalledWith(
            'side-live-1',
            '先帮我把 fileIO 改成分片读取',
            undefined,
            'queue',
            undefined,
        );

        // Live embedded session is mounted in-place
        expect(document.querySelector('[data-testid=embedded-side-live-1]')).not.toBeNull();

        // Click "添加到对话" -> adds bring-back summary snippet to parent composer
        act(() => (document.querySelector('[data-testid=sidechat-add-to-conversation]') as HTMLButtonElement).click());
        expect(mocks.bringBackAdd).toHaveBeenCalledWith(
            'parent-1',
            expect.objectContaining({
                sourceSessionId: 'side-live-1',
                kind: 'summary',
                variants: expect.objectContaining({
                    compact: expect.stringContaining('256KB'),
                }),
            }),
        );
    });
});
