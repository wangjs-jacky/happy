import { create } from 'zustand';
import { getActiveAccountKey } from '@/auth/accountRuntime';
import { resolvePortableForkAgent, type PortableForkAgent } from '@/sync/portableForkRuntime';
import type { Session } from '@/sync/storageTypes';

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
    title: string;
    agent: PortableForkAgent;
    modelMode: string | null;
    effortLevel: string | null;
    fastMode: boolean;
    draftText: string;
    materializing: boolean;
    error: string | null;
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
};

export type SideChatDraftDefaults = {
    agent: PortableForkAgent;
    modelMode?: string | null;
    effortLevel?: string | null;
    fastMode?: boolean;
    title: string;
};

type SideChatWorkspaceStoreState = {
    accountKey: string | null;
    workspaces: Record<string, SideChatParentWorkspace>;
    ensureAccount: () => void;
    syncPersistedSideChats: (parentSessionId: string, sessions: readonly Session[], launcherTitle: string) => void;
    openLauncher: (parentSessionId: string, launcherTitle: string) => string;
    openNewDraft: (parentSessionId: string, defaults: SideChatDraftDefaults) => SideChatDraftTab;
    openSessionTab: (parentSessionId: string, session: Session) => SideChatSessionTab;
    openLinkedTab: (parentSessionId: string, linkedTitle: string) => string;
    setActiveTab: (parentSessionId: string, tabId: string) => void;
    updateDraft: (parentSessionId: string, tabId: string, patch: Partial<Pick<SideChatDraftTab, 'title' | 'agent' | 'modelMode' | 'effortLevel' | 'fastMode' | 'draftText' | 'materializing' | 'error'>>) => void;
    promoteDraftToSession: (parentSessionId: string, tabId: string, sessionId: string, title: string, agent: PortableForkAgent) => void;
    closeTab: (parentSessionId: string, tabId: string, launcherTitle: string) => { closedDraftKey?: string; closedSessionId?: string };
    setMaximized: (parentSessionId: string, maximized: boolean) => void;
    toggleMaximized: (parentSessionId: string) => void;
    getOrCreateAnnotationTarget: (parentSessionId: string, defaults: SideChatDraftDefaults) => { tabId: string; targetKey: string; targetTitle: string };
    resetForTest: () => void;
};

let nextTabSequence = 0;
function makeTabId(prefix: string): string {
    nextTabSequence += 1;
    return `${prefix}-${nextTabSequence}`;
}

function emptyWorkspace(): SideChatParentWorkspace {
    return {
        tabs: [],
        activeTabId: null,
        maximized: false,
        hydratedPersistedIds: [],
        seenLiveIds: [],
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

    syncPersistedSideChats: (parentSessionId, sessions, launcherTitle) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId] ?? emptyWorkspace();
            const liveMap = new Map(sessions.map(session => [session.id, session]));
            const hydrated = new Set(current.hydratedPersistedIds);
            const seenLive = new Set(current.seenLiveIds);
            for (const session of sessions) seenLive.add(session.id);

            let tabs = current.tabs
                // Keep freshly promoted tabs alive until they hydrate; only evict tabs
                // that were previously observed live and later archived/deleted.
                .filter(tab => tab.kind !== 'sidechat-session' || liveMap.has(tab.sessionId) || !seenLive.has(tab.sessionId))
                .map(tab => {
                    if (tab.kind !== 'sidechat-session') return tab;
                    const session = liveMap.get(tab.sessionId);
                    if (!session) return tab;
                    const nextTitle = resolveSideChatSessionTitle(session);
                    const nextAgent = resolvePortableForkAgent(session.metadata?.flavor) ?? tab.agent;
                    if (nextTitle === tab.title && nextAgent === tab.agent) return tab;
                    return { ...tab, title: nextTitle, agent: nextAgent };
                });

            const existingSessionIds = new Set(
                tabs.filter((tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session').map(tab => tab.sessionId),
            );

            // Only auto-open unpromoted persisted side chats that have not already been
            // hydrated (and potentially closed by the user) in this workspace lifecycle.
            for (const session of sessions) {
                if (existingSessionIds.has(session.id) || hydrated.has(session.id)) continue;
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
                && workspaces[parentSessionId] !== undefined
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
                    [parentSessionId]: {
                        ...current,
                        tabs,
                        activeTabId,
                        hydratedPersistedIds: nextHydrated,
                        seenLiveIds: nextSeenLive,
                    },
                },
            };
        });
    },

    openLauncher: (parentSessionId, launcherTitle) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId] ?? emptyWorkspace();
            const existing = current.tabs.find(tab => tab.kind === 'launcher');
            if (existing) {
                resultId = existing.id;
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentSessionId]: { ...current, activeTabId: existing.id },
                    },
                };
            }
            const tab: SideChatLauncherTab = { id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle };
            resultId = tab.id;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: {
                        ...current,
                        tabs: [...current.tabs, tab],
                        activeTabId: tab.id,
                    },
                },
            };
        });
        return resultId;
    },

    openNewDraft: (parentSessionId, defaults) => {
        const id = makeTabId('draft');
        const draftTab: SideChatDraftTab = {
            id,
            kind: 'sidechat-draft',
            draftKey: `sidechat-draft:${parentSessionId}:${id}`,
            title: defaults.title,
            agent: defaults.agent,
            modelMode: defaults.modelMode ?? null,
            effortLevel: defaults.effortLevel ?? null,
            fastMode: defaults.fastMode ?? false,
            draftText: '',
            materializing: false,
            error: null,
        };
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId] ?? emptyWorkspace();
            const baseTabs = current.tabs.filter(tab => tab.kind !== 'launcher');
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: {
                        ...current,
                        tabs: [...baseTabs, draftTab],
                        activeTabId: draftTab.id,
                    },
                },
            };
        });
        return draftTab;
    },

    openSessionTab: (parentSessionId, session) => {
        let resultTab: SideChatSessionTab | null = null;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId] ?? emptyWorkspace();
            const existing = current.tabs.find(
                (tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session' && tab.sessionId === session.id,
            );
            if (existing) {
                resultTab = existing;
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentSessionId]: { ...current, activeTabId: existing.id },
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
                    [parentSessionId]: {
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

    openLinkedTab: (parentSessionId, linkedTitle) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId] ?? emptyWorkspace();
            const existing = current.tabs.find(tab => tab.kind === 'linked');
            if (existing) {
                resultId = existing.id;
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentSessionId]: { ...current, activeTabId: existing.id },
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
                    [parentSessionId]: {
                        ...current,
                        tabs: [...baseTabs, tab],
                        activeTabId: tab.id,
                    },
                },
            };
        });
        return resultId;
    },

    setActiveTab: (parentSessionId, tabId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId];
            if (!current || !current.tabs.some(tab => tab.id === tabId)) return state;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: { ...current, activeTabId: tabId },
                },
            };
        });
    },

    updateDraft: (parentSessionId, tabId, patch) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId];
            if (!current) return state;
            const nextTabs = current.tabs.map(tab => {
                if (tab.id !== tabId || tab.kind !== 'sidechat-draft') return tab;
                return { ...tab, ...patch };
            });
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: { ...current, tabs: nextTabs },
                },
            };
        });
    },

    promoteDraftToSession: (parentSessionId, tabId, sessionId, title, agent) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId];
            if (!current) return state;
            const nextTabId = `sc-session-${sessionId}`;
            const nextTabs: SideChatTab[] = current.tabs.map(tab => {
                if (tab.id !== tabId) return tab;
                return {
                    id: nextTabId,
                    kind: 'sidechat-session',
                    sessionId,
                    title,
                    agent,
                };
            });
            const hydrated = current.hydratedPersistedIds.includes(sessionId)
                ? current.hydratedPersistedIds
                : [...current.hydratedPersistedIds, sessionId];
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: current.activeTabId === tabId ? nextTabId : current.activeTabId,
                        hydratedPersistedIds: hydrated,
                    },
                },
            };
        });
    },

    closeTab: (parentSessionId, tabId, launcherTitle) => {
        let closedDraftKey: string | undefined;
        let closedSessionId: string | undefined;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId];
            if (!current) return state;
            const target = current.tabs.find(tab => tab.id === tabId);
            if (!target) return state;
            if (target.kind === 'sidechat-draft') closedDraftKey = target.draftKey;
            if (target.kind === 'sidechat-session') closedSessionId = target.sessionId;
            const remaining = current.tabs.filter(tab => tab.id !== tabId);
            const nextTabs: SideChatTab[] = remaining.length > 0
                ? remaining
                : [{ id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle }];
            const nextActive = current.activeTabId === tabId
                ? nextTabs[Math.max(0, Math.min(current.tabs.findIndex(tab => tab.id === tabId) - 1, nextTabs.length - 1))].id
                : current.activeTabId;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: {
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

    setMaximized: (parentSessionId, maximized) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = workspaces[parentSessionId] ?? emptyWorkspace();
            if (current.maximized === maximized) return state;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentSessionId]: { ...current, maximized },
                },
            };
        });
    },

    toggleMaximized: (parentSessionId) => {
        const current = get().workspaces[parentSessionId];
        get().setMaximized(parentSessionId, !(current?.maximized ?? false));
    },

    getOrCreateAnnotationTarget: (parentSessionId, defaults) => {
        get().ensureAccount();
        const current = get().workspaces[parentSessionId];
        const activeTab = current?.tabs.find(tab => tab.id === current.activeTabId);
        if (activeTab?.kind === 'sidechat-draft') {
            return { tabId: activeTab.id, targetKey: activeTab.draftKey, targetTitle: activeTab.title };
        }
        if (activeTab?.kind === 'sidechat-session') {
            return { tabId: activeTab.id, targetKey: activeTab.sessionId, targetTitle: activeTab.title };
        }
        const existingDraft = current?.tabs.find((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft');
        if (existingDraft) {
            get().setActiveTab(parentSessionId, existingDraft.id);
            return { tabId: existingDraft.id, targetKey: existingDraft.draftKey, targetTitle: existingDraft.title };
        }
        const existingSession = current?.tabs.find((tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session');
        if (existingSession) {
            get().setActiveTab(parentSessionId, existingSession.id);
            return { tabId: existingSession.id, targetKey: existingSession.sessionId, targetTitle: existingSession.title };
        }
        const created = get().openNewDraft(parentSessionId, defaults);
        return { tabId: created.id, targetKey: created.draftKey, targetTitle: created.title };
    },

    resetForTest: () => {
        nextTabSequence = 0;
        set({ accountKey: null, workspaces: {} });
    },
}));
