import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

const accountState = vi.hoisted(() => ({ key: 'acct-a' as string | null }));

vi.mock('@/auth/accountRuntime', () => ({
    getActiveAccountKey: () => accountState.key,
}));

import { useSideChatWorkspaceStore } from './useSideChatWorkspaceStore';

function makeSideSession(id: string, parentSessionId: string, promotedAt?: number): Session {
    return {
        id,
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/repo',
            host: 'mac',
            flavor: 'codex',
            summary: { text: `Side ${id}`, updatedAt: 1000 },
            sideChat: {
                version: 1,
                parentSessionId,
                ...(promotedAt !== undefined ? { promotedAt } : {}),
            },
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
    };
}

describe('useSideChatWorkspaceStore', () => {
    beforeEach(() => {
        accountState.key = 'acct-a';
        useSideChatWorkspaceStore.getState().resetForTest();
    });

    it('starts with launcher, creates lazy draft, promotes draft in-place, and closes cleanly', () => {
        const store = useSideChatWorkspaceStore.getState();
        store.syncPersistedSideChats('parent-1', [], '打开面板');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs).toHaveLength(1);
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0].kind).toBe('launcher');

        const draft = store.openNewDraft('parent-1', {
            agent: 'antigravity',
            modelMode: 'gemini-4-neon',
            title: '侧聊',
        });
        expect(draft.kind).toBe('sidechat-draft');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].activeTabId).toBe(draft.id);

        store.promoteDraftToSession('parent-1', draft.id, 'session-side-1', '解释双重编码', 'codex');
        const ws = useSideChatWorkspaceStore.getState().workspaces['parent-1'];
        expect(ws.tabs).toHaveLength(1);
        expect(ws.tabs[0]).toMatchObject({
            kind: 'sidechat-session',
            sessionId: 'session-side-1',
            title: '解释双重编码',
            agent: 'codex',
        });
        expect(ws.activeTabId).toBe(ws.tabs[0].id);

        const closed = store.closeTab('parent-1', ws.tabs[0].id, '打开面板');
        expect(closed.closedSessionId).toBe('session-side-1');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0].kind).toBe('launcher');
    });

    it('hydrates unpromoted persisted side chats once and respects user closing them', () => {
        const store = useSideChatWorkspaceStore.getState();
        const unpromoted = makeSideSession('s-unpromoted', 'parent-1');
        const promoted = makeSideSession('s-promoted', 'parent-1', 2000);

        store.syncPersistedSideChats('parent-1', [unpromoted, promoted], '打开面板');
        const tabs = useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs;
        expect(tabs.map(tab => tab.kind === 'sidechat-session' ? tab.sessionId : tab.kind)).toEqual(['s-unpromoted']);

        store.closeTab('parent-1', tabs[0].id, '打开面板');
        store.syncPersistedSideChats('parent-1', [unpromoted, promoted], '打开面板');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0].kind).toBe('launcher');
    });

    it('resets workspace state across account switches', () => {
        const store = useSideChatWorkspaceStore.getState();
        store.openNewDraft('parent-1', { agent: 'codex', title: '侧聊' });
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1']).toBeDefined();

        accountState.key = 'acct-b';
        store.ensureAccount();
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1']).toBeUndefined();
    });

    it('keeps a freshly promoted side-chat tab alive until hydrated, then evicts it if later archived', () => {
        const store = useSideChatWorkspaceStore.getState();
        const draft = store.openNewDraft('parent-1', { agent: 'codex', title: '侧聊' });
        store.promoteDraftToSession('parent-1', draft.id, 's-fresh', '刚创建的侧聊', 'codex');

        // Hydration has not arrived yet -> tab must NOT be evicted
        store.syncPersistedSideChats('parent-1', [], '打开面板');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0]).toMatchObject({
            kind: 'sidechat-session',
            sessionId: 's-fresh',
        });

        // Session hydrates -> updates title and records as seen
        store.syncPersistedSideChats('parent-1', [makeSideSession('s-fresh', 'parent-1')], '打开面板');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0].title).toBe('Side s-fresh');

        // Session later archived/removed -> tab is evicted cleanly
        store.syncPersistedSideChats('parent-1', [], '打开面板');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0].kind).toBe('launcher');
    });
});
