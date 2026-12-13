import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import { getActiveAccountKey } from '@/auth/accountRuntime';
import { resolvePortableForkAgent, type PortableForkAgent } from '@/sync/portableForkRuntime';
import type { Session } from '@/sync/storageTypes';
import {
    loadPersistedSideChatDrafts,
    loadPersistedSideChatLayout,
    savePersistedSideChatDrafts,
    savePersistedSideChatLayout,
    type PersistedSideChatDraft,
    type SideChatFirstTurnReceipt,
} from './sideChatDraftPersistence';
import {
    activateTabInTree,
    createInitialSplitTree,
    findPaneById,
    findPaneByTabId,
    listLeaves,
    MAIN_SESSION_PANE_ID,
    MAIN_SESSION_TAB_ID,
    moveTabInSplitTree,
    normalizeSplitTree,
    openTabInSplitTree,
    removeTabFromSplitTree,
    replaceTabIdInSplitTree,
    resetSplitBranchRatio,
    resizeSplitBranch,
    setPaneActiveTab as setPaneActiveTabInTree,
    splitPaneWithNewTab,
    type SplitDirection,
    type SplitDropZone,
    type SplitPaneNode,
    type SplitPlacement,
} from './splitPaneTree';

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

export type SideChatFilesTab = {
    id: string;
    kind: 'files';
    title: string;
    mode: 'changes' | 'allFiles';
};

export type SideChatCapabilitiesTab = {
    id: string;
    kind: 'capabilities';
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
    pendingTargetAttached: boolean;
    firstTurnAccepted: boolean;
    /** Immutable accepted-turn snapshot so post-acceptance edits/annotations survive recovery (V2R2-P1-2). */
    acceptedFirstTurn?: SideChatFirstTurnReceipt;
    /** Protocol version 2+ guarantees deterministic `sidechat-first-turn:<launchRequestId>` localId (V2R2-P1-8). */
    firstTurnProtocolVersion?: number;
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
    | SideChatFilesTab
    | SideChatCapabilitiesTab
    | SideChatDraftTab
    | SideChatSessionTab;

export type SideChatParentWorkspace = {
    tabs: SideChatTab[];
    activeTabId: string | null;
    maximized: boolean;
    /** Full-stage Orca recursive split tree (includes MAIN_SESSION_TAB_ID + side tabs). */
    layout: SplitPaneNode;
    focusedPaneId: string;
    maximizedPaneId: string | null;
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

export type AnnotationTargetResolution = {
    tabId: string;
    targetKey: string;
    targetTitle: string;
    targetSessionId?: string;
};

type SideChatWorkspaceStoreState = {
    accountKey: string | null;
    workspaces: Record<string, SideChatParentWorkspace>;
    ensureAccount: () => void;
    syncPersistedSideChats: (parentRootId: string, sessions: readonly Session[], launcherTitle: string) => void;
    openLauncher: (parentRootId: string, launcherTitle: string, targetPaneId?: string) => string;
    openNewDraft: (parentRootId: string, defaults: SideChatDraftDefaults, targetPaneId?: string) => SideChatDraftTab;
    openSessionTab: (parentRootId: string, session: Session, targetPaneId?: string) => SideChatSessionTab;
    openLinkedTab: (parentRootId: string, linkedTitle: string, targetPaneId?: string) => string;
    openFilesTab: (parentRootId: string, title: string, mode?: 'changes' | 'allFiles', targetPaneId?: string) => string;
    openCapabilitiesTab: (parentRootId: string, title: string, targetPaneId?: string) => string;
    splitPaneWithLauncher: (
        parentRootId: string,
        sourcePaneId: string,
        direction: SplitDirection,
        launcherTitle: string,
        placement?: SplitPlacement,
    ) => string;
    splitPaneWithNewDraft: (
        parentRootId: string,
        sourcePaneId: string,
        direction: SplitDirection,
        defaults: SideChatDraftDefaults,
        placement?: SplitPlacement,
    ) => SideChatDraftTab;
    moveTabToPane: (
        parentRootId: string,
        tabId: string,
        targetPaneId: string,
        zone: SplitDropZone,
        insertIndex?: number,
    ) => void;
    resizeSplit: (parentRootId: string, splitId: string, ratio: number, persist?: boolean) => void;
    resetSplitRatio: (parentRootId: string, splitId: string) => void;
    setPaneActiveTab: (parentRootId: string, paneId: string, tabId: string) => void;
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
            | 'pendingTargetAttached'
            | 'firstTurnAccepted'
            | 'acceptedFirstTurn'
            | 'firstTurnProtocolVersion'
            | 'spawnOutcomeUnknown'
            | 'materializing'
            | 'error'
        >>,
    ) => void;
    resetDraftLaunch: (parentRootId: string, tabId: string) => void;
    promoteDraftToSession: (parentRootId: string, tabId: string, sessionId: string, title: string, agent: PortableForkAgent) => string;
    closeTab: (parentRootId: string, tabId: string, launcherTitle: string) => { closedDraftKey?: string; closedSessionId?: string };
    setMaximized: (parentRootId: string, maximized: boolean) => void;
    setMaximizedPane: (parentRootId: string, paneId: string | null) => void;
    toggleMaximized: (parentRootId: string) => void;
    getOrCreateAnnotationTarget: (parentRootId: string, defaults: SideChatDraftDefaults) => AnnotationTargetResolution;
    resetForTest: () => void;
};

function makeTabId(prefix: string): string {
    return `${prefix}-${uuid()}`;
}

function makeNodeId(prefix: string): string {
    return `${prefix}-${uuid()}`;
}

function emptyWorkspace(): SideChatParentWorkspace {
    return {
        tabs: [],
        activeTabId: null,
        maximized: false,
        layout: createInitialSplitTree(MAIN_SESSION_TAB_ID),
        focusedPaneId: MAIN_SESSION_PANE_ID,
        maximizedPaneId: null,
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
            ...(tab.pendingTargetAttached ? { pendingTargetAttached: true } : {}),
            ...(tab.firstTurnAccepted ? { firstTurnAccepted: true } : {}),
            ...(tab.acceptedFirstTurn ? { acceptedFirstTurn: tab.acceptedFirstTurn } : {}),
            ...(tab.firstTurnProtocolVersion !== undefined ? { firstTurnProtocolVersion: tab.firstTurnProtocolVersion } : {}),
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
        pendingTargetAttached: Boolean(draft.pendingTargetAttached),
        firstTurnAccepted: Boolean(draft.firstTurnAccepted),
        acceptedFirstTurn: draft.acceptedFirstTurn,
        firstTurnProtocolVersion: draft.firstTurnProtocolVersion,
        spawnOutcomeUnknown: Boolean(draft.spawnOutcomeUnknown),
        materializing: false,
        error: null,
        createdAt: draft.createdAt,
    };
}

function normalizeWorkspaceLayout(
    layout: SplitPaneNode | null | undefined,
    tabs: readonly SideChatTab[],
): SplitPaneNode {
    return normalizeSplitTree(layout, tabs.map(t => t.id), {
        mainTabId: MAIN_SESSION_TAB_ID,
        createId: makeNodeId,
        autoSplitOnSideTabs: tabs.length > 0,
    });
}

function findLauncherToReplace(
    current: SideChatParentWorkspace,
    targetPaneId?: string,
): SideChatLauncherTab | null {
    if (targetPaneId) {
        const pane = findPaneById(current.layout, targetPaneId);
        if (pane) {
            const activeTab = current.tabs.find(tab => tab.id === pane.activeTabId);
            if (activeTab?.kind === 'launcher') return activeTab;
            const paneLauncher = current.tabs.find(tab => tab.kind === 'launcher' && pane.tabIds.includes(tab.id));
            if (paneLauncher && paneLauncher.kind === 'launcher') return paneLauncher;
        }
        return null;
    }
    const activeTab = current.tabs.find(tab => tab.id === current.activeTabId);
    if (activeTab?.kind === 'launcher') return activeTab;
    return current.tabs.find((tab): tab is SideChatLauncherTab => tab.kind === 'launcher') ?? null;
}

function resolveSurvivingMaximizedPane(layout: SplitPaneNode, maximizedPaneId: string | null): string | null {
    if (!maximizedPaneId) return null;
    return findPaneById(layout, maximizedPaneId) ? maximizedPaneId : null;
}

/**
 * Hydrates and merges any persisted drafts + split layout for `parentRootId` before any
 * mutation can run, preventing an early action (e.g. Move annotation before panel mount)
 * from overwriting previously saved drafts (R2-P0-2).
 */
function ensureRestoredWorkspace(
    workspaces: Record<string, SideChatParentWorkspace>,
    parentRootId: string,
): SideChatParentWorkspace {
    const current = workspaces[parentRootId] ?? emptyWorkspace();
    if (current.restoredDrafts) return current;
    const persisted = loadPersistedSideChatDrafts(parentRootId);
    const tabs: SideChatTab[] = [...current.tabs];
    const existingIds = new Set(tabs.map(tab => tab.id));
    const existingKeys = new Set(
        tabs.filter((t): t is SideChatDraftTab => t.kind === 'sidechat-draft').map(t => t.draftKey),
    );
    for (const draft of persisted) {
        if (existingIds.has(draft.id) || existingKeys.has(draft.draftKey)) continue;
        tabs.push(fromPersistedDraft(draft));
    }
    const activeTabId = current.activeTabId && tabs.some(tab => tab.id === current.activeTabId)
        ? current.activeTabId
        : (tabs[0]?.id ?? null);
    const persistedLayout = loadPersistedSideChatLayout(parentRootId);
    const layout = normalizeWorkspaceLayout(persistedLayout ?? current.layout, tabs);
    const activeOwner = activeTabId ? findPaneByTabId(layout, activeTabId) : null;
    return {
        ...current,
        tabs,
        activeTabId,
        layout,
        focusedPaneId: activeOwner?.id ?? listLeaves(layout)[0]?.id ?? MAIN_SESSION_PANE_ID,
        maximizedPaneId: resolveSurvivingMaximizedPane(layout, current.maximizedPaneId),
        restoredDrafts: true,
    };
}

function resolveAccountWorkspaces(state: SideChatWorkspaceStoreState): { accountKey: string | null; workspaces: Record<string, SideChatParentWorkspace> } {
    const currentKey = getActiveAccountKey();
    if (state.accountKey !== currentKey) {
        return { accountKey: currentKey, workspaces: {} };
    }
    return { accountKey: state.accountKey, workspaces: state.workspaces };
}

function resolveTargetSidePaneId(current: SideChatParentWorkspace, requestedPaneId?: string): string | undefined {
    if (requestedPaneId && findPaneById(current.layout, requestedPaneId)) return requestedPaneId;
    const focused = findPaneById(current.layout, current.focusedPaneId);
    if (focused && !focused.tabIds.includes(MAIN_SESSION_TAB_ID)) return focused.id;
    const nonMain = listLeaves(current.layout).find(leaf => !leaf.tabIds.includes(MAIN_SESSION_TAB_ID));
    return nonMain?.id;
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
            const previous = workspaces[parentRootId];
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const liveMap = new Map(sessions.map(session => [session.id, session]));
            const hydrated = new Set(current.hydratedPersistedIds);
            const seenLive = new Set(current.seenLiveIds);
            for (const session of sessions) seenLive.add(session.id);

            let tabs: SideChatTab[] = [...current.tabs];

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
            const nextLayout = normalizeWorkspaceLayout(current.layout, tabs);
            const nextMaxPaneId = resolveSurvivingMaximizedPane(nextLayout, current.maximizedPaneId);
            const nextHydrated = [...hydrated];
            const nextSeenLive = [...seenLive];

            const unchanged = accountKey === state.accountKey
                && previous !== undefined
                && previous.restoredDrafts
                && activeTabId === previous.activeTabId
                && nextLayout === previous.layout
                && nextMaxPaneId === previous.maximizedPaneId
                && nextHydrated.length === previous.hydratedPersistedIds.length
                && nextSeenLive.length === previous.seenLiveIds.length
                && tabs.length === previous.tabs.length
                && tabs.every((tab, index) => tab === previous.tabs[index]);

            if (unchanged) return state;

            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs,
                        activeTabId,
                        layout: nextLayout,
                        maximizedPaneId: nextMaxPaneId,
                        maximized: nextMaxPaneId !== null || current.maximized,
                        hydratedPersistedIds: nextHydrated,
                        seenLiveIds: nextSeenLive,
                        restoredDrafts: true,
                    },
                },
            };
        });
    },

    openLauncher: (parentRootId, launcherTitle, targetPaneId) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const resolvedPaneId = targetPaneId && findPaneById(current.layout, targetPaneId)
                ? targetPaneId
                : resolveTargetSidePaneId(current);
            // Reuse an existing launcher inside the target pane if present.
            if (resolvedPaneId) {
                const pane = findPaneById(current.layout, resolvedPaneId);
                const existingInPane = pane
                    ? current.tabs.find(tab => tab.kind === 'launcher' && pane.tabIds.includes(tab.id))
                    : undefined;
                if (existingInPane) {
                    resultId = existingInPane.id;
                    const nextLayout = setPaneActiveTabInTree(current.layout, resolvedPaneId, existingInPane.id);
                    return {
                        accountKey,
                        workspaces: {
                            ...workspaces,
                            [parentRootId]: {
                                ...current,
                                activeTabId: existingInPane.id,
                                layout: nextLayout,
                                focusedPaneId: resolvedPaneId,
                            },
                        },
                    };
                }
            } else {
                const existing = current.tabs.find(tab => tab.kind === 'launcher');
                if (existing) {
                    resultId = existing.id;
                    const nextLayout = activateTabInTree(current.layout, existing.id);
                    const owner = findPaneByTabId(nextLayout, existing.id);
                    return {
                        accountKey,
                        workspaces: {
                            ...workspaces,
                            [parentRootId]: {
                                ...current,
                                activeTabId: existing.id,
                                layout: nextLayout,
                                focusedPaneId: owner?.id ?? current.focusedPaneId,
                            },
                        },
                    };
                }
            }
            const tab: SideChatLauncherTab = { id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle };
            resultId = tab.id;
            const opened = openTabInSplitTree(current.layout, tab.id, {
                targetPaneId: resolvedPaneId,
                mainTabId: MAIN_SESSION_TAB_ID,
                createId: makeNodeId,
            });
            savePersistedSideChatLayout(parentRootId, opened.root);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: [...current.tabs, tab],
                        activeTabId: tab.id,
                        layout: opened.root,
                        focusedPaneId: opened.paneId,
                    },
                },
            };
        });
        return resultId;
    },

    openNewDraft: (parentRootId, defaults, targetPaneId) => {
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
            pendingTargetAttached: false,
            firstTurnAccepted: false,
            firstTurnProtocolVersion: 2,
            spawnOutcomeUnknown: false,
            materializing: false,
            error: null,
            createdAt: Date.now(),
        };
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const launcherToReplace = findLauncherToReplace(current, targetPaneId);
            const nextTabs = launcherToReplace
                ? [...current.tabs.filter(tab => tab.id !== launcherToReplace.id), draftTab]
                : [...current.tabs, draftTab];
            let nextLayout: SplitPaneNode;
            let focusedPaneId: string;
            if (launcherToReplace) {
                nextLayout = replaceTabIdInSplitTree(current.layout, launcherToReplace.id, draftTab.id);
                nextLayout = activateTabInTree(nextLayout, draftTab.id);
                focusedPaneId = findPaneByTabId(nextLayout, draftTab.id)?.id ?? current.focusedPaneId;
            } else {
                const opened = openTabInSplitTree(current.layout, draftTab.id, {
                    targetPaneId: targetPaneId ?? resolveTargetSidePaneId(current),
                    mainTabId: MAIN_SESSION_TAB_ID,
                    createId: makeNodeId,
                });
                nextLayout = opened.root;
                focusedPaneId = opened.paneId;
            }
            nextLayout = normalizeWorkspaceLayout(nextLayout, nextTabs);
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: draftTab.id,
                        layout: nextLayout,
                        focusedPaneId,
                    },
                },
            };
        });
        return draftTab;
    },

    openSessionTab: (parentRootId, session, targetPaneId) => {
        let resultTab: SideChatSessionTab | null = null;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const existing = current.tabs.find(
                (tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session' && tab.sessionId === session.id,
            );
            if (existing) {
                resultTab = existing;
                const nextLayout = activateTabInTree(current.layout, existing.id);
                const owner = findPaneByTabId(nextLayout, existing.id);
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: {
                            ...current,
                            activeTabId: existing.id,
                            layout: nextLayout,
                            focusedPaneId: owner?.id ?? current.focusedPaneId,
                        },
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
            const launcherToReplace = findLauncherToReplace(current, targetPaneId);
            const nextTabs = launcherToReplace
                ? [...current.tabs.filter(entry => entry.id !== launcherToReplace.id), tab]
                : [...current.tabs, tab];
            let nextLayout: SplitPaneNode;
            let focusedPaneId: string;
            if (launcherToReplace) {
                nextLayout = replaceTabIdInSplitTree(current.layout, launcherToReplace.id, tab.id);
                nextLayout = activateTabInTree(nextLayout, tab.id);
                focusedPaneId = findPaneByTabId(nextLayout, tab.id)?.id ?? current.focusedPaneId;
            } else {
                const opened = openTabInSplitTree(current.layout, tab.id, {
                    targetPaneId: targetPaneId ?? resolveTargetSidePaneId(current),
                    mainTabId: MAIN_SESSION_TAB_ID,
                    createId: makeNodeId,
                });
                nextLayout = opened.root;
                focusedPaneId = opened.paneId;
            }
            nextLayout = normalizeWorkspaceLayout(nextLayout, nextTabs);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            const hydrated = current.hydratedPersistedIds.includes(session.id)
                ? current.hydratedPersistedIds
                : [...current.hydratedPersistedIds, session.id];
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: tab.id,
                        layout: nextLayout,
                        focusedPaneId,
                        hydratedPersistedIds: hydrated,
                    },
                },
            };
        });
        return resultTab!;
    },

    openLinkedTab: (parentRootId, linkedTitle, targetPaneId) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const existing = current.tabs.find(tab => tab.kind === 'linked');
            if (existing) {
                resultId = existing.id;
                const nextLayout = activateTabInTree(current.layout, existing.id);
                const owner = findPaneByTabId(nextLayout, existing.id);
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: {
                            ...current,
                            activeTabId: existing.id,
                            layout: nextLayout,
                            focusedPaneId: owner?.id ?? current.focusedPaneId,
                        },
                    },
                };
            }
            const tab: SideChatLinkedTab = { id: makeTabId('linked'), kind: 'linked', title: linkedTitle };
            resultId = tab.id;
            const launcherToReplace = findLauncherToReplace(current, targetPaneId);
            const nextTabs = launcherToReplace
                ? [...current.tabs.filter(entry => entry.id !== launcherToReplace.id), tab]
                : [...current.tabs, tab];
            let nextLayout: SplitPaneNode;
            let focusedPaneId: string;
            if (launcherToReplace) {
                nextLayout = replaceTabIdInSplitTree(current.layout, launcherToReplace.id, tab.id);
                nextLayout = activateTabInTree(nextLayout, tab.id);
                focusedPaneId = findPaneByTabId(nextLayout, tab.id)?.id ?? current.focusedPaneId;
            } else {
                const opened = openTabInSplitTree(current.layout, tab.id, {
                    targetPaneId: targetPaneId ?? resolveTargetSidePaneId(current),
                    mainTabId: MAIN_SESSION_TAB_ID,
                    createId: makeNodeId,
                });
                nextLayout = opened.root;
                focusedPaneId = opened.paneId;
            }
            nextLayout = normalizeWorkspaceLayout(nextLayout, nextTabs);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: tab.id,
                        layout: nextLayout,
                        focusedPaneId,
                    },
                },
            };
        });
        return resultId;
    },

    openFilesTab: (parentRootId, title, mode = 'allFiles', targetPaneId) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const existing = current.tabs.find((tab): tab is SideChatFilesTab => tab.kind === 'files');
            if (existing) {
                resultId = existing.id;
                const nextTabs = existing.mode === mode
                    ? current.tabs
                    : current.tabs.map(t => t.id === existing.id && t.kind === 'files' ? { ...t, mode } : t);
                const nextLayout = activateTabInTree(current.layout, existing.id);
                const owner = findPaneByTabId(nextLayout, existing.id);
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: {
                            ...current,
                            tabs: nextTabs,
                            activeTabId: existing.id,
                            layout: nextLayout,
                            focusedPaneId: owner?.id ?? current.focusedPaneId,
                        },
                    },
                };
            }
            const tab: SideChatFilesTab = { id: makeTabId('files'), kind: 'files', title, mode };
            resultId = tab.id;
            const launcherToReplace = findLauncherToReplace(current, targetPaneId);
            const nextTabs = launcherToReplace
                ? [...current.tabs.filter(entry => entry.id !== launcherToReplace.id), tab]
                : [...current.tabs, tab];
            let nextLayout: SplitPaneNode;
            let focusedPaneId: string;
            if (launcherToReplace) {
                nextLayout = replaceTabIdInSplitTree(current.layout, launcherToReplace.id, tab.id);
                nextLayout = activateTabInTree(nextLayout, tab.id);
                focusedPaneId = findPaneByTabId(nextLayout, tab.id)?.id ?? current.focusedPaneId;
            } else {
                const opened = openTabInSplitTree(current.layout, tab.id, {
                    targetPaneId: targetPaneId ?? resolveTargetSidePaneId(current),
                    mainTabId: MAIN_SESSION_TAB_ID,
                    createId: makeNodeId,
                });
                nextLayout = opened.root;
                focusedPaneId = opened.paneId;
            }
            nextLayout = normalizeWorkspaceLayout(nextLayout, nextTabs);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: tab.id,
                        layout: nextLayout,
                        focusedPaneId,
                    },
                },
            };
        });
        return resultId;
    },

    openCapabilitiesTab: (parentRootId, title, targetPaneId) => {
        let resultId = '';
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const existing = current.tabs.find((tab): tab is SideChatCapabilitiesTab => tab.kind === 'capabilities');
            if (existing) {
                resultId = existing.id;
                const nextLayout = activateTabInTree(current.layout, existing.id);
                const owner = findPaneByTabId(nextLayout, existing.id);
                return {
                    accountKey,
                    workspaces: {
                        ...workspaces,
                        [parentRootId]: {
                            ...current,
                            activeTabId: existing.id,
                            layout: nextLayout,
                            focusedPaneId: owner?.id ?? current.focusedPaneId,
                        },
                    },
                };
            }
            const tab: SideChatCapabilitiesTab = { id: makeTabId('capabilities'), kind: 'capabilities', title };
            resultId = tab.id;
            const launcherToReplace = findLauncherToReplace(current, targetPaneId);
            const nextTabs = launcherToReplace
                ? [...current.tabs.filter(entry => entry.id !== launcherToReplace.id), tab]
                : [...current.tabs, tab];
            let nextLayout: SplitPaneNode;
            let focusedPaneId: string;
            if (launcherToReplace) {
                nextLayout = replaceTabIdInSplitTree(current.layout, launcherToReplace.id, tab.id);
                nextLayout = activateTabInTree(nextLayout, tab.id);
                focusedPaneId = findPaneByTabId(nextLayout, tab.id)?.id ?? current.focusedPaneId;
            } else {
                const opened = openTabInSplitTree(current.layout, tab.id, {
                    targetPaneId: targetPaneId ?? resolveTargetSidePaneId(current),
                    mainTabId: MAIN_SESSION_TAB_ID,
                    createId: makeNodeId,
                });
                nextLayout = opened.root;
                focusedPaneId = opened.paneId;
            }
            nextLayout = normalizeWorkspaceLayout(nextLayout, nextTabs);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: tab.id,
                        layout: nextLayout,
                        focusedPaneId,
                    },
                },
            };
        });
        return resultId;
    },

    splitPaneWithLauncher: (parentRootId, sourcePaneId, direction, launcherTitle, placement = 'after') => {
        const tab: SideChatLauncherTab = { id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle };
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextTabs = [...current.tabs, tab];
            const split = splitPaneWithNewTab(current.layout, sourcePaneId, direction, tab.id, {
                placement,
                ratio: 0.5,
                createId: makeNodeId,
            });
            const nextLayout = normalizeWorkspaceLayout(split.root, nextTabs);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: tab.id,
                        layout: nextLayout,
                        focusedPaneId: split.paneId,
                        maximized: false,
                        maximizedPaneId: null,
                    },
                },
            };
        });
        return tab.id;
    },

    splitPaneWithNewDraft: (parentRootId, sourcePaneId, direction, defaults, placement = 'after') => {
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
            pendingTargetAttached: false,
            firstTurnAccepted: false,
            firstTurnProtocolVersion: 2,
            spawnOutcomeUnknown: false,
            materializing: false,
            error: null,
            createdAt: Date.now(),
        };
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextTabs = [...current.tabs, draftTab];
            const split = splitPaneWithNewTab(current.layout, sourcePaneId, direction, draftTab.id, {
                placement,
                ratio: 0.5,
                createId: makeNodeId,
            });
            const nextLayout = normalizeWorkspaceLayout(split.root, nextTabs);
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: draftTab.id,
                        layout: nextLayout,
                        focusedPaneId: split.paneId,
                        maximized: false,
                        maximizedPaneId: null,
                    },
                },
            };
        });
        return draftTab;
    },

    moveTabToPane: (parentRootId, tabId, targetPaneId, zone, insertIndex) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const moved = moveTabInSplitTree(current.layout, tabId, targetPaneId, zone, {
                insertIndex,
                createId: makeNodeId,
            });
            if (!moved.moved && moved.root === current.layout) return state;
            const nextLayout = normalizeWorkspaceLayout(moved.root, current.tabs);
            const nextMaxPaneId = resolveSurvivingMaximizedPane(nextLayout, current.maximizedPaneId);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        layout: nextLayout,
                        focusedPaneId: moved.paneId,
                        activeTabId: tabId !== MAIN_SESSION_TAB_ID ? tabId : current.activeTabId,
                        maximizedPaneId: nextMaxPaneId,
                        maximized: nextMaxPaneId !== null,
                    },
                },
            };
        });
    },

    resizeSplit: (parentRootId, splitId, ratio, persist = false) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextLayout = resizeSplitBranch(current.layout, splitId, ratio);
            if (nextLayout === current.layout && !persist) return state;
            if (persist) {
                savePersistedSideChatLayout(parentRootId, nextLayout);
            }
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        layout: nextLayout,
                    },
                },
            };
        });
    },

    resetSplitRatio: (parentRootId, splitId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextLayout = resetSplitBranchRatio(current.layout, splitId);
            savePersistedSideChatLayout(parentRootId, nextLayout);
            if (nextLayout === current.layout) return state;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        layout: nextLayout,
                    },
                },
            };
        });
    },

    setPaneActiveTab: (parentRootId, paneId, tabId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextLayout = setPaneActiveTabInTree(current.layout, paneId, tabId);
            const nextActiveTabId = tabId !== MAIN_SESSION_TAB_ID && current.tabs.some(t => t.id === tabId)
                ? tabId
                : current.activeTabId;
            if (
                workspaces[parentRootId] === current
                && nextLayout === current.layout
                && current.focusedPaneId === paneId
                && nextActiveTabId === current.activeTabId
            ) {
                return state;
            }
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        layout: nextLayout,
                        focusedPaneId: paneId,
                        activeTabId: nextActiveTabId,
                    },
                },
            };
        });
    },

    setActiveTab: (parentRootId, tabId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            if (!current.tabs.some(tab => tab.id === tabId)) return state;
            const nextLayout = activateTabInTree(current.layout, tabId);
            const owner = findPaneByTabId(nextLayout, tabId);
            const nextFocused = owner?.id ?? current.focusedPaneId;
            if (
                workspaces[parentRootId] === current
                && current.activeTabId === tabId
                && nextLayout === current.layout
                && nextFocused === current.focusedPaneId
            ) return state;
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        activeTabId: tabId,
                        layout: nextLayout,
                        focusedPaneId: nextFocused,
                    },
                },
            };
        });
    },

    updateDraft: (parentRootId, tabId, patch) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            let changed = false;
            const tabs = current.tabs.map(tab => {
                if (tab.id !== tabId || tab.kind !== 'sidechat-draft') return tab;
                const locked = tab.materializing || Boolean(tab.pendingTargetSessionId) || tab.spawnOutcomeUnknown;
                const safePatch = locked
                    ? (() => {
                        const {
                            agent: _agent,
                            modelMode: _modelMode,
                            effortLevel: _effortLevel,
                            fastMode: _fastMode,
                            expectedCodexAccountProfileId: incomingProfile,
                            magpieModel: _magpieModel,
                            ...rest
                        } = patch;
                        return tab.expectedCodexAccountProfileId === undefined && incomingProfile !== undefined
                            ? { ...rest, expectedCodexAccountProfileId: incomingProfile }
                            : rest;
                    })()
                    : patch;
                if (Object.keys(safePatch).length === 0) return tab;
                changed = true;
                return { ...tab, ...safePatch };
            });
            if (!changed) return state;
            if (
                patch.draftText !== undefined
                || patch.agent !== undefined
                || patch.modelMode !== undefined
                || patch.effortLevel !== undefined
                || patch.fastMode !== undefined
                || patch.expectedCodexAccountProfileId !== undefined
                || patch.magpieModel !== undefined
                || patch.targetPermissionMode !== undefined
                || patch.pendingTargetSessionId !== undefined
                || patch.pendingTargetAttached !== undefined
                || patch.firstTurnAccepted !== undefined
                || patch.acceptedFirstTurn !== undefined
                || patch.firstTurnProtocolVersion !== undefined
                || patch.spawnOutcomeUnknown !== undefined
                || patch.title !== undefined
            ) {
                savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, tabs));
            }
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, tabs },
                },
            };
        });
    },

    resetDraftLaunch: (parentRootId, tabId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            let changed = false;
            const tabs = current.tabs.map(tab => {
                if (tab.id !== tabId || tab.kind !== 'sidechat-draft' || tab.materializing) return tab;
                changed = true;
                return {
                    ...tab,
                    launchRequestId: uuid(),
                    pendingTargetSessionId: null,
                    pendingTargetAttached: false,
                    firstTurnAccepted: false,
                    acceptedFirstTurn: undefined,
                    firstTurnProtocolVersion: 2,
                    spawnOutcomeUnknown: false,
                    error: null,
                };
            });
            if (!changed) return state;
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, tabs));
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, tabs },
                },
            };
        });
    },

    promoteDraftToSession: (parentRootId, tabId, sessionId, title, agent) => {
        const nextTabId = `sc-session-${sessionId}`;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const existingSessionTab = current.tabs.find(
                (tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session' && tab.sessionId === sessionId,
            );
            const promotedTab: SideChatSessionTab = {
                id: nextTabId,
                kind: 'sidechat-session',
                sessionId,
                title: existingSessionTab?.title || title,
                agent,
            };

            const nextTabs: SideChatTab[] = [];
            let inserted = false;
            for (const tab of current.tabs) {
                if (tab.id === tabId && tab.kind === 'sidechat-draft') {
                    nextTabs.push(promotedTab);
                    inserted = true;
                    continue;
                }
                if (tab.kind === 'sidechat-session' && tab.sessionId === sessionId) {
                    continue;
                }
                nextTabs.push(tab);
            }
            if (!inserted) {
                nextTabs.push(promotedTab);
            }

            const hydrated = current.hydratedPersistedIds.includes(sessionId)
                ? current.hydratedPersistedIds
                : [...current.hydratedPersistedIds, sessionId];
            const nextActive = (
                current.activeTabId === tabId
                || (existingSessionTab && current.activeTabId === existingSessionTab.id)
                || !nextTabs.some(tab => tab.id === current.activeTabId)
            )
                ? nextTabId
                : current.activeTabId;

            const replacedLayout = replaceTabIdInSplitTree(current.layout, tabId, nextTabId);
            const nextLayout = normalizeWorkspaceLayout(replacedLayout, nextTabs);

            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            savePersistedSideChatLayout(parentRootId, nextLayout);

            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: nextActive,
                        layout: nextLayout,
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
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const targetIndex = current.tabs.findIndex(tab => tab.id === tabId);
            if (targetIndex === -1) return state;
            const target = current.tabs[targetIndex];
            if (target.kind === 'sidechat-draft') closedDraftKey = target.draftKey;
            if (target.kind === 'sidechat-session') closedSessionId = target.sessionId;
            const remaining = current.tabs.filter(tab => tab.id !== tabId);
            let nextTabs: SideChatTab[];
            let nextLayout: SplitPaneNode;
            if (remaining.length > 0) {
                nextTabs = remaining;
                nextLayout = normalizeWorkspaceLayout(
                    removeTabFromSplitTree(current.layout, tabId, MAIN_SESSION_TAB_ID),
                    nextTabs,
                );
            } else {
                const fallbackLauncher: SideChatLauncherTab = {
                    id: makeTabId('launcher'),
                    kind: 'launcher',
                    title: launcherTitle,
                };
                nextTabs = [fallbackLauncher];
                nextLayout = normalizeWorkspaceLayout(
                    replaceTabIdInSplitTree(current.layout, tabId, fallbackLauncher.id),
                    nextTabs,
                );
            }
            const nextActive = current.activeTabId === tabId
                ? nextTabs[Math.max(0, Math.min(targetIndex - 1, nextTabs.length - 1))].id
                : current.activeTabId;
            const nextMaxPaneId = remaining.length === 0
                ? null
                : resolveSurvivingMaximizedPane(nextLayout, current.maximizedPaneId);
            if (target.kind === 'sidechat-draft') {
                savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            }
            savePersistedSideChatLayout(parentRootId, nextLayout);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: {
                        ...current,
                        tabs: nextTabs,
                        activeTabId: nextActive,
                        layout: nextLayout,
                        maximizedPaneId: nextMaxPaneId,
                        maximized: remaining.length === 0 ? false : (nextMaxPaneId !== null || current.maximized),
                    },
                },
            };
        });
        return { closedDraftKey, closedSessionId };
    },

    setMaximized: (parentRootId, maximized) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const targetPane = maximized
                ? (findPaneById(current.layout, current.focusedPaneId)?.id
                    ?? listLeaves(current.layout).find(l => !l.tabIds.includes(MAIN_SESSION_TAB_ID))?.id
                    ?? null)
                : null;
            if (workspaces[parentRootId] === current && current.maximized === maximized && current.maximizedPaneId === targetPane) {
                return state;
            }
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, maximized, maximizedPaneId: targetPane },
                },
            };
        });
    },

    setMaximizedPane: (parentRootId, paneId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const validPaneId = paneId && findPaneById(current.layout, paneId) ? paneId : null;
            const nextMaximized = validPaneId !== null;
            if (workspaces[parentRootId] === current && current.maximizedPaneId === validPaneId && current.maximized === nextMaximized) {
                return state;
            }
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: { ...current, maximized: nextMaximized, maximizedPaneId: validPaneId },
                },
            };
        });
    },

    toggleMaximized: (parentRootId) => {
        const current = get().workspaces[parentRootId];
        get().setMaximized(parentRootId, !(current?.maximized ?? false));
    },

    getOrCreateAnnotationTarget: (parentRootId, defaults) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const existing = workspaces[parentRootId];
            if (existing?.restoredDrafts && accountKey === state.accountKey) return state;
            const restored = ensureRestoredWorkspace(workspaces, parentRootId);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: restored,
                },
            };
        });
        const current = get().workspaces[parentRootId];
        const activeTab = current?.tabs.find(tab => tab.id === current.activeTabId);
        if (activeTab?.kind === 'sidechat-draft' && !activeTab.materializing) {
            return { tabId: activeTab.id, targetKey: activeTab.draftKey, targetTitle: activeTab.title };
        }
        if (activeTab?.kind === 'sidechat-session') {
            return {
                tabId: activeTab.id,
                targetKey: activeTab.sessionId,
                targetTitle: activeTab.title,
                targetSessionId: activeTab.sessionId,
            };
        }
        const existingDraft = current?.tabs.find((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft' && !tab.materializing);
        if (existingDraft) {
            get().setActiveTab(parentRootId, existingDraft.id);
            return { tabId: existingDraft.id, targetKey: existingDraft.draftKey, targetTitle: existingDraft.title };
        }
        const existingSession = current?.tabs.find((tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session');
        if (existingSession) {
            get().setActiveTab(parentRootId, existingSession.id);
            return {
                tabId: existingSession.id,
                targetKey: existingSession.sessionId,
                targetTitle: existingSession.title,
                targetSessionId: existingSession.sessionId,
            };
        }
        const created = get().openNewDraft(parentRootId, defaults);
        return { tabId: created.id, targetKey: created.draftKey, targetTitle: created.title };
    },

    resetForTest: () => {
        set({ accountKey: null, workspaces: {} });
    },
}));
