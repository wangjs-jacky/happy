// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

const mocks = vi.hoisted(() => ({
    accountKey: 'acct-test',
    sessions: {} as Record<string, Session>,
    sessionMessages: {} as Record<string, { messages: any[]; isLoaded?: boolean; hasMoreNewer?: boolean; isAtLatest?: boolean }>,
    materializeSideChatSession: vi.fn(),
    promoteSideChatSession: vi.fn(),
    archiveSideChatSession: vi.fn(),
    stageSessionMessage: vi.fn(),
    bringBackAdd: vi.fn(),
    updateSessionDraft: vi.fn(),
    jumpToLatestMessages: vi.fn(),
    ensureMessagesLoaded: vi.fn(),
    refreshSessions: vi.fn(),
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
vi.mock('@/sync/sync', () => ({
    sync: {
        jumpToLatestMessages: (...args: unknown[]) => mocks.jumpToLatestMessages(...args),
        ensureMessagesLoaded: (...args: unknown[]) => mocks.ensureMessagesLoaded(...args),
        refreshSessions: (...args: unknown[]) => mocks.refreshSessions(...args),
    },
}));
vi.mock('@/hooks/useCodexAccounts', () => ({
    useCodexAccounts: () => ({
        loading: false,
        error: null,
        bindings: [{ machineId: 'm-1', profileId: 'codex-prof-1' }],
        profiles: [],
    }),
}));
vi.mock('@/hooks/useMagpieModelCatalog', () => ({
    useMagpieModelCatalog: () => ({ catalog: null, loading: false }),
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
        listAnnotationStorageSessionIds: () => [],
        useMessageAnnotations: (sessionId: string) =>
            useSyncExternalStore(store.subscribe, useCallback(() => store.getSnapshot(sessionId), [sessionId])),
    };
});
vi.mock('@/components/annotations/MessageAnnotations', async () => {
    const { annotationDraftStore } = await import('@/components/annotations/annotationRuntime');
    return {
        formatAnnotatedMessageFromSnapshot: (_sessionId: string, text: string, annotations: any[]) => ({
            text,
            displayText: text,
            annotations,
            annotationReview: undefined,
        }),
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
vi.mock('./sideChatDraftPersistence', () => ({
    loadPersistedSideChatDrafts: () => [],
    savePersistedSideChatDrafts: () => {},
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
    mocks.jumpToLatestMessages.mockReset();
    mocks.ensureMessagesLoaded.mockReset();
    mocks.refreshSessions.mockReset();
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
            isLoaded: true,
            hasMoreNewer: false,
            isAtLatest: true,
            messages: [
                { kind: 'user-text', id: 'u1', localId: null, createdAt: 1, text: '先帮我修 fileIO.ts' },
                { kind: 'agent-text', id: 'a1', localId: null, createdAt: 2, text: '已改为 256KB 分片读取，不再超过 1MB 限制。' },
            ],
        };

        const render = () => (
            <SideChatWorkspace
                parentRootSessionId="parent-1"
                parentExecutionSessionId="parent-1"
                parentConversationSessionIds={['parent-1']}
                parentSession={parent}
                active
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

        // Open agent picker and switch to Codex (captures bound Codex profile R1-P1-5)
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
            parentRootSessionId: 'parent-1',
            sourceSessionId: 'parent-1',
            targetAgent: 'codex',
            targetModelMode: null,
            expectedCodexAccountProfileId: 'codex-prof-1',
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
        await act(async () => {
            (document.querySelector('[data-testid=sidechat-add-to-conversation]') as HTMLButtonElement).click();
        });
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

    it('gates launcher single-letter shortcuts on active prop (R1-P2-2)', () => {
        const parent = mocks.sessions['parent-1'];
        const render = (active: boolean) => (
            <SideChatWorkspace
                parentRootSessionId="parent-1"
                parentExecutionSessionId="parent-1"
                parentConversationSessionIds={['parent-1']}
                parentSession={parent}
                active={active}
                canShowFilePanel
                onOpenFiles={vi.fn()}
                onOpenCapabilities={vi.fn()}
                renderEmbeddedSession={(id) => <div>{id}</div>}
                onTransferAnnotationsToTarget={vi.fn()}
            />
        );

        // Hidden panel: pressing S must NOT create a draft
        act(() => root.render(render(false)));
        act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true })));
        expect(document.querySelector('[data-testid=sidechat-draft-view]')).toBeNull();

        // Visible active panel: pressing S opens a new draft
        act(() => root.render(render(true)));
        act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true })));
        expect(document.querySelector('[data-testid=sidechat-draft-view]')).not.toBeNull();
    });

    it('reuses existingTargetSessionId on retry after partial fork failure instead of spawning twice (R1-P1-2)', async () => {
        const parent = mocks.sessions['parent-1'];
        mocks.materializeSideChatSession
            .mockResolvedValueOnce({ type: 'error', message: 'attach failed', sessionId: 'side-partial-1' })
            .mockResolvedValueOnce({ type: 'success', sessionId: 'side-partial-1' });
        mocks.stageSessionMessage.mockResolvedValue(undefined);

        act(() => root.render(
            <SideChatWorkspace
                parentRootSessionId="parent-1"
                parentExecutionSessionId="parent-1"
                parentConversationSessionIds={['parent-1']}
                parentSession={parent}
                active
                canShowFilePanel
                onOpenFiles={vi.fn()}
                onOpenCapabilities={vi.fn()}
                renderEmbeddedSession={(id) => <div data-testid={`embedded-${id}`}>{id}</div>}
                onTransferAnnotationsToTarget={vi.fn()}
            />,
        ));
        act(() => (document.querySelector('[data-testid=sidechat-launcher-new]') as HTMLButtonElement).click());
        const input = document.querySelector('[data-testid=sidechat-draft-input]') as HTMLTextAreaElement;
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '检查断连');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await act(async () => {
            (document.querySelector('[data-testid=sidechat-draft-send]') as HTMLButtonElement).click();
        });
        expect(document.querySelector('[data-testid=sidechat-draft-error]')).not.toBeNull();

        // Second attempt must pass existingTargetSessionId='side-partial-1'
        await act(async () => {
            (document.querySelector('[data-testid=sidechat-draft-send]') as HTMLButtonElement).click();
        });
        expect(mocks.materializeSideChatSession).toHaveBeenNthCalledWith(2, expect.objectContaining({
            existingTargetSessionId: 'side-partial-1',
        }));
        expect(document.querySelector('[data-testid=embedded-side-partial-1]')).not.toBeNull();
    });

    it('supports roving tablist arrow-key navigation and restores keyboard focus on close (R1-P2-5)', async () => {
        const parent = mocks.sessions['parent-1'];
        act(() => root.render(
            <SideChatWorkspace
                parentRootSessionId="parent-1"
                parentExecutionSessionId="parent-1"
                parentConversationSessionIds={['parent-1']}
                parentSession={parent}
                active
                canShowFilePanel
                onOpenFiles={vi.fn()}
                onOpenCapabilities={vi.fn()}
                renderEmbeddedSession={(id) => <div>{id}</div>}
                onTransferAnnotationsToTarget={vi.fn()}
            />,
        ));

        act(() => (document.querySelector('[data-testid=sidechat-launcher-new]') as HTMLButtonElement).click());
        act(() => (document.querySelector('[data-testid=sidechat-add-tab]') as HTMLButtonElement).click());
        act(() => (document.querySelector('[data-testid=sidechat-launcher-new]') as HTMLButtonElement).click());

        const tabButtons = [...document.querySelectorAll('[role=tab]')] as HTMLButtonElement[];
        expect(tabButtons).toHaveLength(2);
        expect(tabButtons[1].tabIndex).toBe(0);
        expect(tabButtons[0].tabIndex).toBe(-1);

        // ArrowLeft moves selection and focus to tab 0
        act(() => {
            tabButtons[1].focus();
            tabButtons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        });
        expect(document.activeElement).toBe(tabButtons[0]);
        expect(tabButtons[0].getAttribute('aria-selected')).toBe('true');

        // Closing focused tab 0 moves keyboard focus to surviving tab 1
        const closeBtn = document.querySelector(`[data-testid="sidechat-tab-close-${tabButtons[0].dataset.testid!.replace('sidechat-tab-', '')}"]`) as HTMLButtonElement;
        await act(async () => {
            closeBtn.focus();
            closeBtn.click();
        });
        const remainingTabs = [...document.querySelectorAll('[role=tab]')] as HTMLButtonElement[];
        expect(remainingTabs).toHaveLength(1);
        expect(document.activeElement).toBe(remainingTabs[0]);
    });

    it('loads the latest side-chat page before summarizing when viewing stale history (R1-P2-8)', async () => {
        const parent = mocks.sessions['parent-1'];
        mocks.sessions['side-stale-1'] = {
            ...makeParentSession(),
            id: 'side-stale-1',
            metadata: {
                ...makeParentSession().metadata!,
                summary: { text: '长侧聊', updatedAt: 2000 },
                sideChat: { version: 1, parentSessionId: 'parent-1' },
            },
        };
        mocks.sessionMessages['side-stale-1'] = {
            isLoaded: true,
            hasMoreNewer: true,
            isAtLatest: false,
            messages: [
                { kind: 'agent-text', id: 'old-a', localId: null, createdAt: 1, text: '过时的旧回答。' },
            ],
        };
        mocks.jumpToLatestMessages.mockImplementation(async (id: string) => {
            mocks.sessionMessages[id] = {
                isLoaded: true,
                hasMoreNewer: false,
                isAtLatest: true,
                messages: [
                    { kind: 'agent-text', id: 'new-a', localId: null, createdAt: 100, text: '最新已验证的最终结论。' },
                ],
            };
        });

        act(() => root.render(
            <SideChatWorkspace
                parentRootSessionId="parent-1"
                parentExecutionSessionId="parent-1"
                parentConversationSessionIds={['parent-1']}
                parentSession={parent}
                active
                canShowFilePanel
                onOpenFiles={vi.fn()}
                onOpenCapabilities={vi.fn()}
                renderEmbeddedSession={(id) => <div data-testid={`embedded-${id}`}>{id}</div>}
                onTransferAnnotationsToTarget={vi.fn()}
            />,
        ));

        await act(async () => {
            (document.querySelector('[data-testid=sidechat-add-to-conversation]') as HTMLButtonElement).click();
        });

        expect(mocks.jumpToLatestMessages).toHaveBeenCalledWith('side-stale-1');
        expect(mocks.bringBackAdd).toHaveBeenCalledWith(
            'parent-1',
            expect.objectContaining({
                variants: expect.objectContaining({
                    compact: expect.stringContaining('最新已验证的最终结论'),
                }),
            }),
        );
    });
});
