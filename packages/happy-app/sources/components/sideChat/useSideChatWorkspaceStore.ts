import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import { getActiveAccountKey } from '@/auth/accountRuntime';
import { resolvePortableForkAgent, type PortableForkAgent } from '@/sync/portableForkRuntime';
import type { Session } from '@/sync/storageTypes';
import {
    loadPersistedSideChatDrafts,
    savePersistedSideChatDrafts,
    type PersistedSideChatDraft,
} from './sideChatDraftPersistence';

function resolveSideChatSessionTitle(session: Session): string {
    const summary = session.metadata?.summary?.text?.trim();
    if (summary) return summary;
    const name = session.metadata?.name?.trim();
    if (name) return name;
    const segments = session.metadata?.path?.split(/[/\\]/).filter(Boolean);
    return segments?.at(-1) || session.id;
}

export type SideChatLauncherTab = {
    id: string;
    kind: 'launcher';
    title: string;
};

export type SideChatLinkedTab = {
    id: string;
    kind: 'linked';
    title: string;
};

export type SideChatDraftTab = {
    id: string;
    kind: 'sidechat-draft';
    draftKey: string;
    launchRequestId: string;
    title: string;
    agent: PortableForkAgent;
    modelMode: string | null;
    effortLevel: string | null;
    fastMode: boolean;
    expectedCodexAccountProfileId?: string | null;
    magpieModel?: string | null;
    targetPermissionMode?: string | null;
    draftText: string;
    pendingTargetSessionId: string | null;
    spawnOutcomeUnknown: boolean;
    materializing: boolean;
    error: string | null;
    createdAt: number;
};

export type SideChatSessionTab = {
    id: string;
    kind: 'sidechat-session';
    sessionId: string;
    title: string;
    agent: PortableForkAgent;
};

export type SideChatTab =
    | SideChatLauncherTab
    | SideChatLinkedTab
    | SideChatDraftTab
    | SideChatSessionTab;

export type SideChatParentWorkspace = {
    tabs: SideChatTab[];
    activeTabId: string | null;
    maximized: boolean;
    hydratedPersistedIds: string[];
    seenLiveIds: string[];
    restoredDrafts: boolean;
};

export type SideChatDraftDefaults = {
    agent: PortableForkAgent;
    modelMode?: string | null;
    effortLevel?: string | null;
    fastMode?: boolean;
    expectedCodexAccountProfileId?: string | null;
    magpieModel?: string | null;
    targetPermissionMode?: string | null;
    title: string;
};

type SideChatWorkspaceStoreState = {
    accountKey: string | null;
    workspaces: Record<string, SideChatParentWorkspace>;
    ensureAccount: () => void;
    syncPersistedSideChats: (parentRootId: string, sessions: readonly Session[], launcherTitle: string) => void;
    openLauncher: (parentRootId: string, launcherTitle: string) => string;
    openNewDraft: (parentRootId: string, defaults: SideChatDraftDefaults) => SideChatDraftTab;
    openSessionTab: (parentRootId: string, session: Session) => SideChatSessionTab;
    openLinkedTab: (parentRootId: string, linkedTitle: string) => string;
    setActiveTab: (parentRootId: string, tabId: string) => void;
    updateDraft: (
        parentRootId: string,
        tabId: string,
        patch: Partial<Pick<
            SideChatDraftTab,
            | 'title'
            | 'agent'
            | 'modelMode'
            | 'effortLevel'
            | 'fastMode'
            | 'expectedCodexAccountProfileId'
            | 'magpieModel'
            | 'targetPermissionMode'
            | 'draftText'
            | 'pendingTargetSessionId'
            | 'spawnOutcomeUnknown'
            | 'materializing'
            | 'error'
        >>,
    ) => void;
    promoteDraftToSession: (parentRootId: string, tabId: string, sessionId: string, title: string, agent: PortableForkAgent) => string;
    closeTab: (parentRootId: string, tabId: string, launcherTitle: string) => { closedDraftKey?: string; closedSessionId?: string };
    setMaximized: (parentRootId: string, maximized: boolean) => void;
    toggleMaximized: (parentRootId: string) => void;
    getOrCreateAnnotationTarget: (parentRootId: string, defaults: SideChatDraftDefaults) => { tabId: string; targetKey: string; targetTitle: string };
    resetForTest: () => void;
};

function makeTabId(prefix: string): string {
    return `${prefix}-${uuid()}`;
}

function emptyWorkspace(): SideChatParentWorkspace {
    return {
        tabs: [],
        activeTabId: null,
        maximized: false,
        hydratedPersistedIds: [],
        seenLiveIds: [],
        restoredDrafts: false,
    };
}

function toPersistedDrafts(parentRootId: string, tabs: readonly SideChatTab[]): PersistedSideChatDraft[] {
    return tabs
        .filter((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft')
        .map(tab => ({
            version: 1 as const,
            id: tab.id,
            parentRootId,
            draftKey: tab.draftKey,
            launchRequestId: tab.launchRequestId,
            title: tab.title,
            agent: tab.agent,
            modelMode: tab.modelMode,
            effortLevel: tab.effortLevel,
            fastMode: tab.fastMode,
            ...(tab.expectedCodexAccountProfileId !== undefined ? { expectedCodexAccountProfileId: tab.expectedCodexAccountProfileId } : {}),
            ...(tab.magpieModel !== undefined ? { magpieModel: tab.magpieModel } : {}),
            ...(tab.targetPermissionMode !== undefined ? { targetPermissionMode: tab.targetPermissionMode } : {}),
            draftText: tab.draftText,
            pendingTargetSessionId: tab.pendingTargetSessionId,
            ...(tab.spawnOutcomeUnknown ? { spawnOutcomeUnknown: true } : {}),
            createdAt: tab.createdAt,
        }));
}

function fromPersistedDraft(draft: PersistedSideChatDraft): SideChatDraftTab {
    return {
        id: draft.id,
        kind: 'sidechat-draft',
        draftKey: draft.draftKey,
        launchRequestId: draft.launchRequestId,
        title: draft.title,
        agent: draft.agent,
        modelMode: draft.modelMode,
        effortLevel: draft.effortLevel,
        fastMode: draft.fastMode,
        expectedCodexAccountProfileId: draft.expectedCodexAccountProfileId,
        magpieModel: draft.magpieModel,
        targetPermissionMode: draft.targetPermissionMode,
        draftText: draft.draftText,
        pendingTargetSessionId: draft.pendingTargetSessionId,
        spawnOutcomeUnknown: Boolean(draft.spawnOutcomeUnknown),
        materializing: false,
        error: null,
        createdAt: draft.createdAt,
    };
}

function resolveAccountWorkspaces(state: SideChatWorkspaceStoreState): { accountKey: string | null; workspaces: Record<string, SideChatParentWorkspace> } {
    const currentKey = getActiveAccountKey();
    if (state.accountKey !== currentKey) {
        return { accountKey: currentKey, workspaces: {} };
    }
    return { accountKey: state.accountKey, workspaces: state.workspaces };
}

export const useSideChatWorkspaceStore = create<SideChatWorkspaceStoreState>((set, get) => ({
    accountKey: null,
    workspaces: {},

    ensureAccount: () => {
        const currentKey = getActiveAccountKey();
        if (get().accountKey !== currentKey) {
            set({ accountKey: currentKey, workspaces: {} });
        }
    },

    syncPersistedSideChats: (parentRootId, sessions, launcherTitle) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId] ?? emptyWorkspace();
            const liveMap = new Map(sessions.map(session => [session.id, session]));
            const hydrated = new Set(current.hydratedPersistedIds);
            const seenLive = new Set(current.seenLiveIds);
            for (const session of sessions) seenLive.add(session.id);

            let tabs: SideChatTab[] = [...current.tabs];
            let restoredDrafts = current.restoredDrafts;
            if (!restoredDrafts) {
                restoredDrafts = true;
                const persisted = loadPersistedSideChatDrafts(parentRootId);
                const existingIds = new Set(tabs.map(tab => tab.id));
                const existingKeys = new Set(tabs.filter((t): t is SideChatDraftTab => t.kind === 'sidechat-draft').map(t => t.draftKey));
                for (const draft of persisted) {
                    if (existingIds.has(draft.id) || existingKeys.has(draft.draftKey)) continue;
                    tabs.push(fromPersistedDraft(draft));
                }
            }

            // Reconcile any draft whose pending launchRequestId or pendingTargetSessionId already landed live.
            const liveByLaunchId = new Map<string, Session>();
            for (const session of sessions) {
                const reqId = session.metadata?.sideChat?.launchRequestId;
                if (reqId) liveByLaunchId.set(reqId, session);
            }

            tabs = tabs
                .filter(tab => tab.kind !== 'sidechat-session' || liveMap.has(tab.sessionId) || !seenLive.has(tab.sessionId))
                .map(tab => {
                    if (tab.kind === 'sidechat-session') {
                        const session = liveMap.get(tab.sessionId);
                        if (!session) return tab;
                        const nextTitle = resolveSideChatSessionTitle(session);
                        const nextAgent = resolvePortableForkAgent(session.metadata?.flavor) ?? tab.agent;
                        if (nextTitle === tab.title && nextAgent === tab.agent) return tab;
                        return { ...tab, title: nextTitle, agent: nextAgent };
                    }
                    if (tab.kind === 'sidechat-draft' && tab.spawnOutcomeUnknown && !tab.pendingTargetSessionId) {
                        const matched = liveByLaunchId.get(tab.launchRequestId);
                        if (matched) {
                            return { ...tab, pendingTargetSessionId: matched.id, spawnOutcomeUnknown: false };
                        }
                    }
                    return tab;
                });

            const existingSessionIds = new Set(
                tabs.filter((tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session').map(tab => tab.sessionId),
            );
            const draftClaimedSessionIds = new Set(
                tabs
                    .filter((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft')
                    .map(tab => tab.pendingTargetSessionId)
                    .filter((id): id is string => Boolean(id)),
            );
            const draftClaimedLaunchIds = new Set(
                tabs
                    .filter((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft')
                    .map(tab => tab.launchRequestId),
            );

            // Auto-open unpromoted persisted side chats that have not already been hydrated or claimed by an in-flight draft.
            for (const session of sessions) {
                const launchId = session.metadata?.sideChat?.launchRequestId;
                if (
                    existingSessionIds.has(session.id)
                    || hydrated.has(session.id)
                    || draftClaimedSessionIds.has(session.id)
                    || (launchId && draftClaimedLaunchIds.has(launchId))
                ) continue;
                hydrated.add(session.id);
                if (session.metadata?.sideChat?.promotedAt !== undefined) continue;
                tabs.push({
                    id: `sc-session-${session.id}`,
                    kind: 'sidechat-session',
                    sessionId: session.id,
                    title: resolveSideChatSessionTitle(session),
                    agent: resolvePortableForkAgent(session.metadata?.flavor) ?? 'claude',
                });
            }

            if (tabs.length === 0) {
                tabs = [{ id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle }];
            }

            const activeStillExists = tabs.some(tab => tab.id === current.activeTabId);
            const activeTabId = activeStillExists ? current.activeTabId : tabs[0].id;
            const nextHydrated = [...hydrated];
            const nextSeenLive = [...seenLive];

            const unchanged = accountKey === state.accountKey
                && workspaces[parentRootId] !== undefined
                && restoredDrafts === current.restoredDrafts
                && activeTabId === current.activeTabId
                && nextHydrated.length === current.hydratedPersistedIds.length
                && nextSeenLive.length === current.seenLiveIds.length
                && tabs.length === current.tabs.length
                && tabs.every((tab, index) => tab === current.tabs[index]);

            if (unchanged) return state;

            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs,
                        activeTabId,
                        hydratedPersistedIds: nextHydrated,
                        seenLiveIds: nextSeenLive,
                        restoredDrafts,
                    },
                },
            };
        });
    },

    openLauncher: (parentRootId, launcherTitle) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId] ?? emptyWorkspace();
            const existing = current.tabs.find(tab => tab.kind === 'launcher');
            if (existing) {
                resultId = existing.id;
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: { ...current, activeTabId: existing.id },
                    },
                };
            }
            const tab: SideChatLauncherTab = { id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle };
            resultId = tab.id;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: [...current.tabs, tab],
                        activeTabId: tab.id,
                    },
                },
            };
        });
        return resultId;
    },

    openNewDraft: (parentRootId, defaults) => {
        const id = makeTabId('draft');
        const draftTab: SideChatDraftTab = {
            id,
            kind: 'sidechat-draft',
            draftKey: `sidechat-draft:${parentRootId}:${id}`,
            launchRequestId: uuid(),
            title: defaults.title,
            agent: defaults.agent,
            modelMode: defaults.modelMode ?? null,
            effortLevel: defaults.effortLevel ?? null,
            fastMode: defaults.fastMode ?? false,
            expectedCodexAccountProfileId: defaults.expectedCodexAccountProfileId,
            magpieModel: defaults.magpieModel,
            targetPermissionMode: defaults.targetPermissionMode,
            draftText: '',
            pendingTargetSessionId: null,
            spawnOutcomeUnknown: false,
            materializing: false,
            error: null,
            createdAt: Date.now(),
        };
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId] ?? emptyWorkspace();
            const baseTabs = current.tabs.filter(tab => tab.kind !== 'launcher');
            const nextTabs = [...baseTabs, draftTab];
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: draftTab.id,
                    },
                },
            };
        });
        return draftTab;
    },

    openSessionTab: (parentRootId, session) => {
        let resultTab: SideChatSessionTab | null = null;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId] ?? emptyWorkspace();
            const existing = current.tabs.find(
                (tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session' && tab.sessionId === session.id,
            );
            if (existing) {
                resultTab = existing;
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: { ...current, activeTabId: existing.id },
                    },
                };
            }
            const tab: SideChatSessionTab = {
                id: `sc-session-${session.id}`,
                kind: 'sidechat-session',
                sessionId: session.id,
                title: resolveSideChatSessionTitle(session),
                agent: resolvePortableForkAgent(session.metadata?.flavor) ?? 'claude',
            };
            resultTab = tab;
            const baseTabs = current.tabs.filter(entry => entry.kind !== 'launcher');
            const hydrated = current.hydratedPersistedIds.includes(session.id)
                ? current.hydratedPersistedIds
                : [...current.hydratedPersistedIds, session.id];
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: [...baseTabs, tab],
                        activeTabId: tab.id,
                        hydratedPersistedIds: hydrated,
                    },
                },
            };
        });
        return resultTab!;
    },

    openLinkedTab: (parentRootId, linkedTitle) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId] ?? emptyWorkspace();
            const existing = current.tabs.find(tab => tab.kind === 'linked');
            if (existing) {
                resultId = existing.id;
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: { ...current, activeTabId: existing.id },
                    },
                };
            }
            const tab: SideChatLinkedTab = { id: makeTabId('linked'), kind: 'linked', title: linkedTitle };
            resultId = tab.id;
            const baseTabs = current.tabs.filter(entry => entry.kind !== 'launcher');
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: [...baseTabs, tab],
                        activeTabId: tab.id,
                    },
                },
            };
        });
        return resultId;
    },

    setActiveTab: (parentRootId, tabId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId];
            if (!current || !current.tabs.some(tab => tab.id === tabId)) return state;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, activeTabId: tabId },
                },
            };
        });
    },

    updateDraft: (parentRootId, tabId, patch) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId];
            if (!current) return state;
            let changed = false;
            const nextTabs = current.tabs.map(tab => {
                if (tab.id !== tabId || tab.kind !== 'sidechat-draft') return tab;
                changed = true;
                return { ...tab, ...patch };
            });
            if (!changed) return state;
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, tabs: nextTabs },
                },
            };
        });
    },

    promoteDraftToSession: (parentRootId, tabId, sessionId, title, agent) => {
        const nextTabId = `sc-session-${sessionId}`;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId];
            if (!current) return state;
            // Coalesce any auto-opened tab for the same sessionId atomically so we never render duplicate keys.
            const nextTabs: SideChatTab[] = [];
            let inserted = false;
            for (const tab of current.tabs) {
                if (tab.kind === 'sidechat-session' && tab.sessionId === sessionId) {
                    continue;
                }
                if (tab.id === tabId) {
                    nextTabs.push({
                        id: nextTabId,
                        kind: 'sidechat-session',
                        sessionId,
                        title,
                        agent,
                    });
                    inserted = true;
                } else {
                    nextTabs.push(tab);
                }
            }
            if (!inserted) {
                nextTabs.push({
                    id: nextTabId,
                    kind: 'sidechat-session',
                    sessionId,
                    title,
                    agent,
                });
            }
            const hydrated = current.hydratedPersistedIds.includes(sessionId)
                ? current.hydratedPersistedIds
                : [...current.hydratedPersistedIds, sessionId];
            const activeTabId = current.activeTabId === tabId || current.activeTabId === nextTabId
                ? nextTabId
                : current.activeTabId;
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId,
                        hydratedPersistedIds: hydrated,
                    },
                },
            };
        });
        return nextTabId;
    },

    closeTab: (parentRootId, tabId, launcherTitle) => {
        let closedDraftKey: string | undefined;
        let closedSessionId: string | undefined;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId];
            if (!current) return state;
            const targetIndex = current.tabs.findIndex(tab => tab.id === tabId);
            if (targetIndex < 0) return state;
            const target = current.tabs[targetIndex];
            if (target.kind === 'sidechat-draft') closedDraftKey = target.draftKey;
            if (target.kind === 'sidechat-session') closedSessionId = target.sessionId;
            const remaining = current.tabs.filter(tab => tab.id !== tabId);
            const nextTabs: SideChatTab[] = remaining.length > 0
                ? remaining
                : [{ id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle }];
            const nextActive = current.activeTabId === tabId
                ? nextTabs[Math.max(0, Math.min(targetIndex - 1, nextTabs.length - 1))].id
                : current.activeTabId;
            if (target.kind === 'sidechat-draft') {
                savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            }
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: nextActive,
                        maximized: remaining.length === 0 ? false : current.maximized,
                    },
                },
            };
        });
        return { closedDraftKey, closedSessionId };
    },

    setMaximized: (parentRootId, maximized) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentRootId] ?? emptyWorkspace();
            if (current.maximized === maximized) return state;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, maximized },
                },
            };
        });
    },

    toggleMaximized: (parentRootId) => {
        const current = get().workspaces[parentRootId];
        get().setMaximized(parentRootId, !(current?.maximized ?? false));
    },

    getOrCreateAnnotationTarget: (parentRootId, defaults) => {
        get().ensureAccount();
        const current = get().workspaces[parentRootId];
        const activeTab = current?.tabs.find(tab => tab.id === current.activeTabId);
        // Never drop into a draft that is actively materializing its first turn!
        if (activeTab?.kind === 'sidechat-draft' && !activeTab.materializing) {
            return { tabId: activeTab.id, targetKey: activeTab.draftKey, targetTitle: activeTab.title };
        }
        if (activeTab?.kind === 'sidechat-session') {
            return { tabId: activeTab.id, targetKey: activeTab.sessionId, targetTitle: activeTab.title };
        }
        const existingDraft = current?.tabs.find((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft' && !tab.materializing);
        if (existingDraft) {
            get().setActiveTab(parentRootId, existingDraft.id);
            return { tabId: existingDraft.id, targetKey: existingDraft.draftKey, targetTitle: existingDraft.title };
        }
        const existingSession = current?.tabs.find((tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session');
        if (existingSession) {
            get().setActiveTab(parentRootId, existingSession.id);
            return { tabId: existingSession.id, targetKey: existingSession.sessionId, targetTitle: existingSession.title };
        }
        const created = get().openNewDraft(parentRootId, defaults);
        return { tabId: created.id, targetKey: created.draftKey, targetTitle: created.title };
    },

    resetForTest: () => {
        set({ accountKey: null, workspaces: {} });
    },
}));
