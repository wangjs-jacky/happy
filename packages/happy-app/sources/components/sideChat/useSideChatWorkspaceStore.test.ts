import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

const accountState = vi.hoisted(() => ({
    key: 'acct-a' as string | null,
    persisted: new Map<string, any[]>(),
    persistedLayouts: new Map<string, any>(),
}));

vi.mock('@/auth/accountRuntime', () => ({
    getActiveAccountKey: () => accountState.key,
}));
vi.mock('./sideChatDraftPersistence', () => ({
    loadPersistedSideChatDrafts: (parentRootId: string) => accountState.persisted.get(`${accountState.key}:${parentRootId}`) ?? [],
    savePersistedSideChatDrafts: (parentRootId: string, drafts: any[]) => {
        const key = `${accountState.key}:${parentRootId}`;
        if (drafts.length === 0) accountState.persisted.delete(key);
        else accountState.persisted.set(key, JSON.parse(JSON.stringify(drafts)));
    },
    loadPersistedSideChatLayout: (parentRootId: string) => accountState.persistedLayouts.get(`${accountState.key}:${parentRootId}`) ?? null,
    savePersistedSideChatLayout: (parentRootId: string, layout: any) => {
        const key = `${accountState.key}:${parentRootId}`;
        if (!layout) accountState.persistedLayouts.delete(key);
        else accountState.persistedLayouts.set(key, JSON.parse(JSON.stringify(layout)));
    },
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
        accountState.persisted.clear();
        accountState.persistedLayouts.clear();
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

    it('persists durable UUID drafts across reload without reusing keys (R1-P0-3)', () => {
        const store = useSideChatWorkspaceStore.getState();
        const draft = store.openNewDraft('parent-1', { agent: 'codex', title: '侧聊' });
        store.updateDraft('parent-1', draft.id, { draftText: '未发送的草稿内容' });
        const originalDraftKey = draft.draftKey;
        const originalDraftId = draft.id;

        // Simulate reload: reset in-memory store while persistence remains
        store.resetForTest();
        store.syncPersistedSideChats('parent-1', [], '打开面板');
        const restoredTabs = useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs;
        expect(restoredTabs).toHaveLength(1);
        expect(restoredTabs[0]).toMatchObject({
            kind: 'sidechat-draft',
            id: originalDraftId,
            draftKey: originalDraftKey,
            draftText: '未发送的草稿内容',
        });

        // Creating a second draft gets a distinct UUID key, never reusing the first key
        const second = store.openNewDraft('parent-1', { agent: 'claude', title: '侧聊 2' });
        expect(second.draftKey).not.toBe(originalDraftKey);
        expect(second.id).not.toBe(originalDraftId);
    });

    it('coalesces duplicate tabs atomically on draft promotion and preserves slot & selection (R1-P1-3)', () => {
        const store = useSideChatWorkspaceStore.getState();
        const draft = store.openNewDraft('parent-1', { agent: 'codex', title: '草稿 1' });
        const other = store.openNewDraft('parent-1', { agent: 'claude', title: '草稿 2' });
        // Simulate hydration auto-opening sc-session-s-race BEFORE promoteDraftToSession runs
        store.syncPersistedSideChats('parent-1', [makeSideSession('s-race', 'parent-1')], '打开面板');
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs.map(t => t.id)).toContain('sc-session-s-race');

        // Keep user focused on 'other' while draft promotes
        store.setActiveTab('parent-1', other.id);
        const promotedId = store.promoteDraftToSession('parent-1', draft.id, 's-race', '竞争侧聊', 'codex');
        expect(promotedId).toBe('sc-session-s-race');

        const ws = useSideChatWorkspaceStore.getState().workspaces['parent-1'];
        const matching = ws.tabs.filter(t => t.kind === 'sidechat-session' && t.sessionId === 's-race');
        expect(matching).toHaveLength(1);
        // Preserves draft's original slot (index 0) and user's active tab ('other')
        expect(ws.tabs[0].id).toBe('sc-session-s-race');
        expect(ws.activeTabId).toBe(other.id);
    });

    it('skips a materializing draft when resolving getOrCreateAnnotationTarget (R1-P1-4)', () => {
        const store = useSideChatWorkspaceStore.getState();
        const busyDraft = store.openNewDraft('parent-1', { agent: 'codex', title: '发送中草稿' });
        store.updateDraft('parent-1', busyDraft.id, { materializing: true });

        const target = store.getOrCreateAnnotationTarget('parent-1', { agent: 'codex', title: '新草稿' });
        expect(target.tabId).not.toBe(busyDraft.id);
        expect(target.targetKey).not.toBe(busyDraft.draftKey);
    });

    it('restores persisted drafts before an early getOrCreateAnnotationTarget or openNewDraft so Move never overwrites saved drafts (R2-P0-2)', () => {
        const store = useSideChatWorkspaceStore.getState();
        const saved = store.openNewDraft('parent-1', { agent: 'codex', title: '已有草稿' });
        store.updateDraft('parent-1', saved.id, { draftText: '重要未发送内容' });

        // Simulate reload: reset in-memory store, then immediately call Move (getOrCreateAnnotationTarget) BEFORE panel mount
        store.resetForTest();
        const target = store.getOrCreateAnnotationTarget('parent-1', { agent: 'claude', title: '新草稿' });
        expect(target.tabId).toBe(saved.id);
        expect(target.targetKey).toBe(saved.draftKey);
        expect(useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs).toHaveLength(1);

        // Calling openNewDraft before panel mount must ALSO merge saved draft rather than overwriting it
        store.resetForTest();
        const extra = store.openNewDraft('parent-1', { agent: 'claude', title: '第二草稿' });
        const tabs = useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs;
        expect(tabs.map(t => t.id)).toEqual([saved.id, extra.id]);
    });

    it('includes targetSessionId when getOrCreateAnnotationTarget resolves a live side-chat tab (R2-P2-1)', () => {
        const store = useSideChatWorkspaceStore.getState();
        const live = makeSideSession('side-live-7', 'parent-1');
        store.openSessionTab('parent-1', live);
        const target = store.getOrCreateAnnotationTarget('parent-1', { agent: 'codex', title: '新草稿' });
        expect(target).toMatchObject({
            tabId: 'sc-session-side-live-7',
            targetKey: 'side-live-7',
            targetSessionId: 'side-live-7',
        });
    });

    it('persists spawnOutcomeUnknown across reload and locks launch identity fields until explicit resetDraftLaunch (R3-P1-3)', () => {
        const store = useSideChatWorkspaceStore.getState();
        const draft = store.openNewDraft('parent-1', { agent: 'codex', title: '中段重载' });
        const originalLaunchId = draft.launchRequestId;
        store.updateDraft('parent-1', draft.id, { materializing: true, spawnOutcomeUnknown: true });

        // Simulate reload mid-spawn: restored draft keeps spawnOutcomeUnknown=true and refuses mutating agent
        store.resetForTest();
        store.syncPersistedSideChats('parent-1', [], '打开面板');
        const restored = useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0];
        expect(restored.kind).toBe('sidechat-draft');
        if (restored.kind !== 'sidechat-draft') throw new Error('expected draft');
        expect(restored.spawnOutcomeUnknown).toBe(true);
        expect(restored.launchRequestId).toBe(originalLaunchId);

        // Attempting to change agent while launch is locked must be ignored (no config mismatch trap)
        store.updateDraft('parent-1', restored.id, { agent: 'claude' });
        const stillLocked = useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0];
        expect(stillLocked.kind === 'sidechat-draft' && stillLocked.agent).toBe('codex');

        // Explicit resetDraftLaunch generates a fresh launchRequestId and unlocks agent changes
        store.resetDraftLaunch('parent-1', restored.id);
        store.updateDraft('parent-1', restored.id, { agent: 'claude' });
        const unlocked = useSideChatWorkspaceStore.getState().workspaces['parent-1'].tabs[0];
        expect(unlocked.kind === 'sidechat-draft' && unlocked.agent === 'claude' && unlocked.launchRequestId !== originalLaunchId).toBe(true);
    });
});
