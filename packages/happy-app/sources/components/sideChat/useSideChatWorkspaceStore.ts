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
    type PersistedUtilityTab,
    type SideChatFirstTurnReceipt,
} from './sideChatDraftPersistence';
import {
    activateTabInTree,
    areSplitTreesEqual,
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
    /** Raw persisted layout deferred until live `sc-session-*` tabs hydrate so topology survives reload (V3R1-P1-1, V3R2-P1-1). */
    pendingPersistedLayout: SplitPaneNode | null;
    pendingPersistedFocusedPaneId: string | null;
    pendingPersistedMaximizedPaneId: string | null;
    focusedPaneId: string;
    maximizedPaneId: string | null;
    /** Persisted explicit dismissals of unpromoted live side chats so reload does not auto-reopen closed tabs (V3R2-P2-3). */
    dismissedSessionIds: string[];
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
    syncPersistedSideChats: (
        parentRootId: string,
        sessions: readonly Session[],
        launcherTitle: string,
        options?: { authoritative?: boolean },
    ) => void;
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
    focusPane: (parentRootId: string, paneId: string) => void;
    setPaneActiveTab: (parentRootId: string, paneId: string, tabId: string) => void;
    setActiveTab: (parentRootId: string, tabId: string) => void;
    revealMainPane: (parentRootId: string) => void;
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
        pendingPersistedLayout: null,
        pendingPersistedFocusedPaneId: null,
        pendingPersistedMaximizedPaneId: null,
        focusedPaneId: MAIN_SESSION_PANE_ID,
        maximizedPaneId: null,
        dismissedSessionIds: [],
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

function toPersistedUtilityTabs(tabs: readonly SideChatTab[]): PersistedUtilityTab[] {
    const result: PersistedUtilityTab[] = [];
    for (const tab of tabs) {
        if (tab.kind === 'launcher' || tab.kind === 'linked' || tab.kind === 'capabilities') {
            result.push({ id: tab.id, kind: tab.kind, title: tab.title });
        } else if (tab.kind === 'files') {
            result.push({ id: tab.id, kind: 'files', title: tab.title, mode: tab.mode });
        }
    }
    return result;
}

function persistWorkspaceLayout(
    parentRootId: string,
    layout: SplitPaneNode,
    tabs: readonly SideChatTab[],
    meta?: {
        focusedPaneId?: string | null;
        maximizedPaneId?: string | null;
        dismissedSessionIds?: readonly string[];
    },
): void {
    savePersistedSideChatLayout(parentRootId, {
        version: 2,
        layout,
        utilityTabs: toPersistedUtilityTabs(tabs),
        ...(meta?.focusedPaneId ? { focusedPaneId: meta.focusedPaneId } : {}),
        ...(meta?.maximizedPaneId ? { maximizedPaneId: meta.maximizedPaneId } : {}),
        ...(meta?.dismissedSessionIds && meta.dismissedSessionIds.length > 0
            ? { dismissedSessionIds: [...meta.dismissedSessionIds] }
            : {}),
    });
}

function persistWorkspaceState(parentRootId: string, ws: SideChatParentWorkspace): void {
    persistWorkspaceLayout(parentRootId, ws.pendingPersistedLayout ?? ws.layout, ws.tabs, {
        focusedPaneId: ws.focusedPaneId,
        maximizedPaneId: ws.maximizedPaneId,
        dismissedSessionIds: ws.dismissedSessionIds,
    });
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

function layoutReferencesUnloadedLiveTabs(layout: SplitPaneNode, tabs: readonly SideChatTab[]): boolean {
    const loadedIds = new Set(tabs.map(t => t.id));
    for (const leaf of listLeaves(layout)) {
        for (const id of leaf.tabIds) {
            if (id.startsWith('sc-session-') && !loadedIds.has(id)) return true;
        }
    }
    return false;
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
 * Repairs `focusedPaneId` whenever structural mutations collapse or remove a pane,
 * and initializes focus on the active side leaf rather than Main when a side pane
 * first appears so single-key launcher shortcuts work immediately (V3R1-P2-3, V3R1-P2-7).
 */
function repairFocusedPaneId(
    layout: SplitPaneNode,
    currentFocusedPaneId: string,
    activeSideTabId: string | null,
    preferSidePaneIfMain = false,
): string {
    const existing = findPaneById(layout, currentFocusedPaneId);
    if (existing && (!preferSidePaneIfMain || !existing.tabIds.includes(MAIN_SESSION_TAB_ID))) {
        return existing.id;
    }
    if (activeSideTabId) {
        const owner = findPaneByTabId(layout, activeSideTabId);
        if (owner) return owner.id;
    }
    const nonMain = listLeaves(layout).find(leaf => !leaf.tabIds.includes(MAIN_SESSION_TAB_ID));
    return nonMain?.id ?? listLeaves(layout)[0]?.id ?? MAIN_SESSION_PANE_ID;
}

/**
 * Derives the canonical active side-tab ID from surviving leaves after structural changes,
 * always preferring VISIBLE active leaf selections across panes before falling back to
 * inactive tabs hidden behind Main or another tab (V3R1-P1-2, V3R2-P1-2).
 */
function resolveSideTabFromLeaf(
    layout: SplitPaneNode,
    preferredPaneId: string | null,
    tabs: readonly SideChatTab[],
): string | null {
    const tabIds = new Set(tabs.map(t => t.id));
    // 1. Visible active side tab in the preferred leaf.
    const preferredPane = preferredPaneId ? findPaneById(layout, preferredPaneId) : null;
    if (preferredPane?.activeTabId && preferredPane.activeTabId !== MAIN_SESSION_TAB_ID && tabIds.has(preferredPane.activeTabId)) {
        return preferredPane.activeTabId;
    }
    // 2. Visible active side tab in any other leaf before checking inactive tabs (V3R2-P1-2).
    for (const leaf of listLeaves(layout)) {
        if (leaf.activeTabId && leaf.activeTabId !== MAIN_SESSION_TAB_ID && tabIds.has(leaf.activeTabId)) {
            return leaf.activeTabId;
        }
    }
    // 3. Inactive side tab in the preferred leaf, then any tab.
    if (preferredPane) {
        const firstSideInPane = preferredPane.tabIds.find(id => id !== MAIN_SESSION_TAB_ID && tabIds.has(id));
        if (firstSideInPane) return firstSideInPane;
    }
    return tabs[0]?.id ?? null;
}

/**
 * Clears maximize if explicit navigation targets a tab living inside a different, hidden pane (V3R1-P2-2).
 */
function resolveMaximizedAfterReveal(
    layout: SplitPaneNode,
    currentMaximizedPaneId: string | null,
    targetPaneId: string | undefined,
): { maximizedPaneId: string | null; maximized: boolean } {
    const surviving = resolveSurvivingMaximizedPane(layout, currentMaximizedPaneId);
    if (surviving && targetPaneId && surviving !== targetPaneId) {
        return { maximizedPaneId: null, maximized: false };
    }
    return { maximizedPaneId: surviving, maximized: surviving !== null };
}

/**
 * Hydrates persisted drafts, persisted utility tab descriptors, and deferred split layout
 * before any mutation can run (R2-P0-2, V3R1-P1-1).
 */
function ensureRestoredWorkspace(
    workspaces: Record<string, SideChatParentWorkspace>,
    parentRootId: string,
): SideChatParentWorkspace {
    const current = workspaces[parentRootId] ?? emptyWorkspace();
    if (current.restoredDrafts) return current;

    const persistedDrafts = loadPersistedSideChatDrafts(parentRootId);
    const persistedSnapshot = loadPersistedSideChatLayout(parentRootId);
    const tabs: SideChatTab[] = [...current.tabs];
    const existingIds = new Set(tabs.map(tab => tab.id));
    const existingKeys = new Set(
        tabs.filter((t): t is SideChatDraftTab => t.kind === 'sidechat-draft').map(t => t.draftKey),
    );
    for (const draft of persistedDrafts) {
        if (existingIds.has(draft.id) || existingKeys.has(draft.draftKey)) continue;
        existingIds.add(draft.id);
        existingKeys.add(draft.draftKey);
        tabs.push(fromPersistedDraft(draft));
    }
    if (persistedSnapshot?.utilityTabs.length) {
        for (const utility of persistedSnapshot.utilityTabs) {
            if (existingIds.has(utility.id)) continue;
            existingIds.add(utility.id);
            tabs.push(utility);
        }
    }

    const rawPersistedLayout = persistedSnapshot?.layout ?? null;
    const savedFocusedPaneId = persistedSnapshot?.focusedPaneId ?? null;
    const savedMaximizedPaneId = persistedSnapshot?.maximizedPaneId ?? null;
    const dismissedSessionIds = persistedSnapshot?.dismissedSessionIds ?? [];
    // Defer pruning live `sc-session-*` references until syncPersistedSideChats reconciles
    // live sessions so vertical splits, custom ratios, focus, maximize, and active tabs survive reload (V3R1-P1-1, V3R2-P1-1, V3R2-P2-4).
    const pendingPersistedLayout = rawPersistedLayout && layoutReferencesUnloadedLiveTabs(rawPersistedLayout, tabs)
        ? rawPersistedLayout
        : null;
    const layout = normalizeWorkspaceLayout(rawPersistedLayout ?? current.layout, tabs);
    const validatedSavedFocus = savedFocusedPaneId && findPaneById(layout, savedFocusedPaneId) ? savedFocusedPaneId : null;
    const layoutSelectedSideTab = resolveSideTabFromLeaf(layout, validatedSavedFocus, tabs);
    const activeTabId = current.activeTabId && tabs.some(tab => tab.id === current.activeTabId)
        ? current.activeTabId
        : (layoutSelectedSideTab ?? tabs[0]?.id ?? null);
    const focusedPaneId = validatedSavedFocus
        ?? repairFocusedPaneId(layout, current.focusedPaneId, activeTabId, !savedFocusedPaneId);
    const maximizedPaneId = resolveSurvivingMaximizedPane(layout, savedMaximizedPaneId ?? current.maximizedPaneId);

    return {
        ...current,
        tabs,
        activeTabId,
        layout,
        pendingPersistedLayout,
        pendingPersistedFocusedPaneId: pendingPersistedLayout ? savedFocusedPaneId : null,
        pendingPersistedMaximizedPaneId: pendingPersistedLayout ? savedMaximizedPaneId : null,
        focusedPaneId,
        maximizedPaneId,
        maximized: maximizedPaneId !== null,
        dismissedSessionIds,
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

    syncPersistedSideChats: (parentRootId, sessions, launcherTitle, options) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const previous = workspaces[parentRootId];
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const liveMap = new Map(sessions.map(session => [session.id, session]));
            const hydrated = new Set(current.hydratedPersistedIds);
            const dismissed = new Set(current.dismissedSessionIds);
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

            const pendingLayout = current.pendingPersistedLayout;
            const pendingLayoutTabIds = pendingLayout
                ? new Set(listLeaves(pendingLayout).flatMap(leaf => leaf.tabIds))
                : null;

            // Auto-open unpromoted persisted side chats (skipping explicitly dismissed sessions from
            // prior reloads, while restoring any promoted/unpromoted tab referenced by pendingLayout) (V3R1-P1-1, V3R2-P1-1, V3R2-P2-3).
            for (const session of sessions) {
                const launchId = session.metadata?.sideChat?.launchRequestId;
                const tabId = `sc-session-${session.id}`;
                const referencedByPendingLayout = Boolean(pendingLayoutTabIds?.has(tabId));
                if (
                    existingSessionIds.has(session.id)
                    || (!referencedByPendingLayout && (hydrated.has(session.id) || dismissed.has(session.id)))
                    || draftClaimedSessionIds.has(session.id)
                    || (launchId && draftClaimedLaunchIds.has(launchId))
                ) continue;
                hydrated.add(session.id);
                if (session.metadata?.sideChat?.promotedAt !== undefined && !referencedByPendingLayout) continue;
                tabs.push({
                    id: tabId,
                    kind: 'sidechat-session',
                    sessionId: session.id,
                    title: resolveSideChatSessionTitle(session),
                    agent: resolvePortableForkAgent(session.metadata?.flavor) ?? 'claude',
                });
            }

            if (pendingLayout && pendingLayoutTabIds) {
                // Drop any temporary fallback launcher synthesized before live sessions arrived
                // once at least one tab referenced by the persisted layout has hydrated.
                const hasRestoredReferencedTab = tabs.some(tab => pendingLayoutTabIds.has(tab.id));
                if (hasRestoredReferencedTab) {
                    tabs = tabs.filter(tab => tab.kind !== 'launcher' || pendingLayoutTabIds.has(tab.id));
                }
            }

            if (tabs.length === 0) {
                tabs = [{ id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle }];
            }

            // Preserve `pendingPersistedLayout` across successive partial hydration snapshots
            // until every saved live tab has hydrated or an authoritative reconciliation completes (V3R2-P1-1).
            const stillUnresolved = Boolean(
                pendingLayout
                && !options?.authoritative
                && layoutReferencesUnloadedLiveTabs(pendingLayout, tabs),
            );
            const layoutBase = pendingLayout ?? current.layout;
            const computedLayout = normalizeWorkspaceLayout(layoutBase, tabs);
            const nextLayout = areSplitTreesEqual(computedLayout, current.layout) ? current.layout : computedLayout;
            const nextPendingLayout = stillUnresolved ? pendingLayout : null;

            const savedFocusNowValid = current.pendingPersistedFocusedPaneId
                && findPaneById(nextLayout, current.pendingPersistedFocusedPaneId)
                ? current.pendingPersistedFocusedPaneId
                : null;
            const savedMaxNowValid = current.pendingPersistedMaximizedPaneId
                && findPaneById(nextLayout, current.pendingPersistedMaximizedPaneId)
                ? current.pendingPersistedMaximizedPaneId
                : null;
            const nextPendingFocused = nextPendingLayout ? current.pendingPersistedFocusedPaneId : null;
            const nextPendingMax = nextPendingLayout ? current.pendingPersistedMaximizedPaneId : null;

            const nextMaxPaneId = resolveSurvivingMaximizedPane(
                nextLayout,
                savedMaxNowValid ?? current.maximizedPaneId,
            );
            const nextMaximized = nextMaxPaneId !== null;
            const preferSideInit = (!previous || !previous.restoredDrafts) && !savedFocusNowValid && !current.pendingPersistedFocusedPaneId;
            const candidateFocusedPaneId = savedFocusNowValid ?? current.focusedPaneId;
            const layoutChanged = nextLayout !== current.layout;
            const activeStillExists = tabs.some(tab => tab.id === current.activeTabId);
            const activeTabId = (layoutChanged || !activeStillExists)
                ? (resolveSideTabFromLeaf(nextLayout, candidateFocusedPaneId, tabs) ?? tabs[0].id)
                : current.activeTabId;
            const nextFocusedPaneId = repairFocusedPaneId(nextLayout, candidateFocusedPaneId, activeTabId, preferSideInit);
            const nextHydrated = [...hydrated];
            const nextSeenLive = [...seenLive];

            const unchanged = accountKey === state.accountKey
                && previous !== undefined
                && previous.restoredDrafts
                && activeTabId === previous.activeTabId
                && nextLayout === previous.layout
                && nextPendingLayout === previous.pendingPersistedLayout
                && nextPendingFocused === previous.pendingPersistedFocusedPaneId
                && nextPendingMax === previous.pendingPersistedMaximizedPaneId
                && nextFocusedPaneId === previous.focusedPaneId
                && nextMaxPaneId === previous.maximizedPaneId
                && nextMaximized === previous.maximized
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
                        pendingPersistedLayout: nextPendingLayout,
                        pendingPersistedFocusedPaneId: nextPendingFocused,
                        pendingPersistedMaximizedPaneId: nextPendingMax,
                        focusedPaneId: nextFocusedPaneId,
                        maximizedPaneId: nextMaxPaneId,
                        maximized: nextMaximized,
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
            if (resolvedPaneId) {
                const pane = findPaneById(current.layout, resolvedPaneId);
                const existingInPane = pane
                    ? current.tabs.find(tab => tab.kind === 'launcher' && pane.tabIds.includes(tab.id))
                    : undefined;
                if (existingInPane) {
                    resultId = existingInPane.id;
                    const nextLayout = setPaneActiveTabInTree(current.layout, resolvedPaneId, existingInPane.id);
                    const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, resolvedPaneId);
                    const nextWs: SideChatParentWorkspace = {
                        ...current,
                        activeTabId: existingInPane.id,
                        layout: nextLayout,
                        focusedPaneId: resolvedPaneId,
                        ...maxState,
                    };
                    persistWorkspaceState(parentRootId, nextWs);
                    return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
                }
            } else {
                const existing = current.tabs.find(tab => tab.kind === 'launcher');
                if (existing) {
                    resultId = existing.id;
                    const nextLayout = activateTabInTree(current.layout, existing.id);
                    const owner = findPaneByTabId(nextLayout, existing.id);
                    const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, owner?.id);
                    const nextWs: SideChatParentWorkspace = {
                        ...current,
                        activeTabId: existing.id,
                        layout: nextLayout,
                        focusedPaneId: owner?.id ?? current.focusedPaneId,
                        ...maxState,
                    };
                    persistWorkspaceState(parentRootId, nextWs);
                    return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
                }
            }
            const tab: SideChatLauncherTab = { id: makeTabId('launcher'), kind: 'launcher', title: launcherTitle };
            resultId = tab.id;
            const nextTabs = [...current.tabs, tab];
            const opened = openTabInSplitTree(current.layout, tab.id, {
                targetPaneId: resolvedPaneId,
                mainTabId: MAIN_SESSION_TAB_ID,
                createId: makeNodeId,
            });
            const maxState = resolveMaximizedAfterReveal(opened.root, current.maximizedPaneId, opened.paneId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: tab.id,
                layout: opened.root,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId: opened.paneId,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, focusedPaneId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: draftTab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId,
                ...maxState,
            };
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
        });
        return draftTab;
    },

    openSessionTab: (parentRootId, session, targetPaneId) => {
        let resultTab: SideChatSessionTab | null = null;
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextDismissed = current.dismissedSessionIds.includes(session.id)
                ? current.dismissedSessionIds.filter(id => id !== session.id)
                : current.dismissedSessionIds;
            const existing = current.tabs.find(
                (tab): tab is SideChatSessionTab => tab.kind === 'sidechat-session' && tab.sessionId === session.id,
            );
            if (existing) {
                resultTab = existing;
                const nextLayout = activateTabInTree(current.layout, existing.id);
                const owner = findPaneByTabId(nextLayout, existing.id);
                const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, owner?.id);
                const nextWs: SideChatParentWorkspace = {
                    ...current,
                    activeTabId: existing.id,
                    layout: nextLayout,
                    focusedPaneId: owner?.id ?? current.focusedPaneId,
                    dismissedSessionIds: nextDismissed,
                    ...maxState,
                };
                persistWorkspaceState(parentRootId, nextWs);
                return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, focusedPaneId);
            const hydrated = current.hydratedPersistedIds.includes(session.id)
                ? current.hydratedPersistedIds
                : [...current.hydratedPersistedIds, session.id];
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: tab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId,
                dismissedSessionIds: nextDismissed,
                ...maxState,
                hydratedPersistedIds: hydrated,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
                const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, owner?.id);
                const nextWs: SideChatParentWorkspace = {
                    ...current,
                    activeTabId: existing.id,
                    layout: nextLayout,
                    focusedPaneId: owner?.id ?? current.focusedPaneId,
                    ...maxState,
                };
                persistWorkspaceState(parentRootId, nextWs);
                return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, focusedPaneId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: tab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
                    : current.tabs.map(t => t.id === existing.id && t.kind === 'files' ? { ...t, title, mode } : t);
                const nextLayout = activateTabInTree(current.layout, existing.id);
                const owner = findPaneByTabId(nextLayout, existing.id);
                const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, owner?.id);
                const nextWs: SideChatParentWorkspace = {
                    ...current,
                    tabs: nextTabs,
                    activeTabId: existing.id,
                    layout: nextLayout,
                    focusedPaneId: owner?.id ?? current.focusedPaneId,
                    ...maxState,
                };
                persistWorkspaceState(parentRootId, nextWs);
                return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, focusedPaneId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: tab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
                const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, owner?.id);
                const nextWs: SideChatParentWorkspace = {
                    ...current,
                    activeTabId: existing.id,
                    layout: nextLayout,
                    focusedPaneId: owner?.id ?? current.focusedPaneId,
                    ...maxState,
                };
                persistWorkspaceState(parentRootId, nextWs);
                return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, focusedPaneId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: tab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: tab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId: split.paneId,
                maximized: false,
                maximizedPaneId: null,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: draftTab.id,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId: split.paneId,
                maximized: false,
                maximizedPaneId: null,
            };
            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            persistWorkspaceState(parentRootId, nextWs);
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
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
            // Reveal destination pane when moving or self edge-splitting out of a maximized pane (V3R2-P2-2).
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, moved.paneId);
            const nextFocused = repairFocusedPaneId(nextLayout, moved.paneId, current.activeTabId);
            const nextActive = tabId !== MAIN_SESSION_TAB_ID && current.tabs.some(t => t.id === tabId)
                ? tabId
                : (resolveSideTabFromLeaf(nextLayout, nextFocused, current.tabs) ?? current.activeTabId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId: nextFocused,
                activeTabId: nextActive,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
            const nextWs: SideChatParentWorkspace = {
                ...current,
                layout: nextLayout,
                pendingPersistedLayout: persist ? null : current.pendingPersistedLayout,
                pendingPersistedFocusedPaneId: persist ? null : current.pendingPersistedFocusedPaneId,
                pendingPersistedMaximizedPaneId: persist ? null : current.pendingPersistedMaximizedPaneId,
            };
            if (persist) {
                persistWorkspaceState(parentRootId, nextWs);
            }
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
        });
    },

    resetSplitRatio: (parentRootId, splitId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const nextLayout = resetSplitBranchRatio(current.layout, splitId);
            const nextWs: SideChatParentWorkspace = {
                ...current,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
            };
            persistWorkspaceState(parentRootId, nextWs);
            if (nextLayout === current.layout && current.pendingPersistedLayout === null) return state;
            return { accountKey, workspaces: { ...workspaces, [parentRootId]: nextWs } };
        });
    },

    focusPane: (parentRootId, paneId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const pane = findPaneById(current.layout, paneId);
            if (!pane) return state;
            const visibleSideInPane = pane.activeTabId && pane.activeTabId !== MAIN_SESSION_TAB_ID && current.tabs.some(t => t.id === pane.activeTabId)
                ? pane.activeTabId
                : current.activeTabId;
            if (
                workspaces[parentRootId] === current
                && current.focusedPaneId === paneId
                && visibleSideInPane === current.activeTabId
            ) {
                return state;
            }
            const nextWs: SideChatParentWorkspace = {
                ...current,
                focusedPaneId: paneId,
                activeTabId: visibleSideInPane,
                pendingPersistedFocusedPaneId: current.pendingPersistedLayout ? paneId : null,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
                },
            };
        });
    },

    setPaneActiveTab: (parentRootId, paneId, tabId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            if (!findPaneById(current.layout, paneId)) return state;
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
            const layoutChanged = nextLayout !== current.layout;
            const nextWs: SideChatParentWorkspace = {
                ...current,
                layout: nextLayout,
                pendingPersistedLayout: layoutChanged ? null : current.pendingPersistedLayout,
                pendingPersistedFocusedPaneId: layoutChanged ? null : (current.pendingPersistedLayout ? paneId : null),
                pendingPersistedMaximizedPaneId: layoutChanged ? null : current.pendingPersistedMaximizedPaneId,
                focusedPaneId: paneId,
                activeTabId: nextActiveTabId,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
            // Reveal hidden target pane when another pane is currently maximized (V3R1-P2-2).
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, owner?.id);
            if (
                workspaces[parentRootId] === current
                && current.activeTabId === tabId
                && nextLayout === current.layout
                && nextFocused === current.focusedPaneId
                && maxState.maximizedPaneId === current.maximizedPaneId
                && maxState.maximized === current.maximized
            ) return state;
            const layoutChanged = nextLayout !== current.layout;
            const nextWs: SideChatParentWorkspace = {
                ...current,
                activeTabId: tabId,
                layout: nextLayout,
                pendingPersistedLayout: layoutChanged ? null : current.pendingPersistedLayout,
                pendingPersistedFocusedPaneId: layoutChanged ? null : (current.pendingPersistedLayout ? nextFocused : null),
                pendingPersistedMaximizedPaneId: layoutChanged ? null : (current.pendingPersistedLayout ? maxState.maximizedPaneId : null),
                focusedPaneId: nextFocused,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
                },
            };
        });
    },

    revealMainPane: (parentRootId) => {
        set((state) => {
            const { accountKey, workspaces } = resolveAccountWorkspaces(state);
            const current = ensureRestoredWorkspace(workspaces, parentRootId);
            const mainLeaf = findPaneByTabId(current.layout, MAIN_SESSION_TAB_ID);
            if (!mainLeaf) return state;
            const nextLayout = setPaneActiveTabInTree(current.layout, mainLeaf.id, MAIN_SESSION_TAB_ID);
            const maxState = resolveMaximizedAfterReveal(nextLayout, current.maximizedPaneId, mainLeaf.id);
            if (
                workspaces[parentRootId] === current
                && nextLayout === current.layout
                && current.focusedPaneId === mainLeaf.id
                && maxState.maximizedPaneId === current.maximizedPaneId
                && maxState.maximized === current.maximized
            ) {
                return state;
            }
            const layoutChanged = nextLayout !== current.layout;
            const nextWs: SideChatParentWorkspace = {
                ...current,
                layout: nextLayout,
                pendingPersistedLayout: layoutChanged ? null : current.pendingPersistedLayout,
                pendingPersistedFocusedPaneId: layoutChanged ? null : (current.pendingPersistedLayout ? mainLeaf.id : null),
                pendingPersistedMaximizedPaneId: layoutChanged ? null : (current.pendingPersistedLayout ? maxState.maximizedPaneId : null),
                focusedPaneId: mainLeaf.id,
                ...maxState,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
            const nextMaxPaneId = resolveSurvivingMaximizedPane(nextLayout, current.maximizedPaneId);
            const nextFocused = repairFocusedPaneId(nextLayout, current.focusedPaneId, nextActive);
            const nextDismissed = current.dismissedSessionIds.includes(sessionId)
                ? current.dismissedSessionIds.filter(id => id !== sessionId)
                : current.dismissedSessionIds;
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: nextActive,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId: nextFocused,
                maximizedPaneId: nextMaxPaneId,
                maximized: nextMaxPaneId !== null,
                dismissedSessionIds: nextDismissed,
                hydratedPersistedIds: hydrated,
            };

            savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            persistWorkspaceState(parentRootId, nextWs);

            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
            const ownerPaneBeforeClose = findPaneByTabId(current.layout, tabId);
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
            // Derive surviving activeTabId and focusedPaneId from the surviving leaf successor so
            // visible UI tab and implicit annotation routing always match (V3R1-P1-2, V3R1-P2-3).
            const survivingOwnerPane = ownerPaneBeforeClose ? findPaneById(nextLayout, ownerPaneBeforeClose.id) : null;
            const nextActive = current.activeTabId === tabId
                ? (resolveSideTabFromLeaf(nextLayout, survivingOwnerPane?.id ?? null, nextTabs)
                    ?? nextTabs[Math.max(0, Math.min(targetIndex - 1, nextTabs.length - 1))].id)
                : current.activeTabId;
            const nextFocused = repairFocusedPaneId(
                nextLayout,
                survivingOwnerPane?.id ?? current.focusedPaneId,
                nextActive,
            );
            const nextMaxPaneId = remaining.length === 0
                ? null
                : resolveSurvivingMaximizedPane(nextLayout, current.maximizedPaneId);
            const nextDismissed = closedSessionId && !current.dismissedSessionIds.includes(closedSessionId)
                ? [...current.dismissedSessionIds, closedSessionId]
                : current.dismissedSessionIds;
            const nextWs: SideChatParentWorkspace = {
                ...current,
                tabs: nextTabs,
                activeTabId: nextActive,
                layout: nextLayout,
                pendingPersistedLayout: null,
                pendingPersistedFocusedPaneId: null,
                pendingPersistedMaximizedPaneId: null,
                focusedPaneId: nextFocused,
                maximizedPaneId: nextMaxPaneId,
                maximized: nextMaxPaneId !== null,
                dismissedSessionIds: nextDismissed,
            };
            if (target.kind === 'sidechat-draft') {
                savePersistedSideChatDrafts(parentRootId, toPersistedDrafts(parentRootId, nextTabs));
            }
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
            const nextMaximized = targetPane !== null;
            if (workspaces[parentRootId] === current && current.maximized === nextMaximized && current.maximizedPaneId === targetPane) {
                return state;
            }
            const nextWs: SideChatParentWorkspace = {
                ...current,
                maximized: nextMaximized,
                maximizedPaneId: targetPane,
                pendingPersistedMaximizedPaneId: current.pendingPersistedLayout ? targetPane : null,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
            const nextWs: SideChatParentWorkspace = {
                ...current,
                maximized: nextMaximized,
                maximizedPaneId: validPaneId,
                pendingPersistedMaximizedPaneId: current.pendingPersistedLayout ? validPaneId : null,
            };
            persistWorkspaceState(parentRootId, nextWs);
            return {
                accountKey,
                workspaces: {
                    ...workspaces,
                    [parentRootId]: nextWs,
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
        const tabToTarget = (tab: SideChatTab | undefined): AnnotationTargetResolution | null => {
            if (!tab) return null;
            if (tab.kind === 'sidechat-draft' && !tab.materializing) {
                return { tabId: tab.id, targetKey: tab.draftKey, targetTitle: tab.title };
            }
            if (tab.kind === 'sidechat-session') {
                return {
                    tabId: tab.id,
                    targetKey: tab.sessionId,
                    targetTitle: tab.title,
                    targetSessionId: tab.sessionId,
                };
            }
            return null;
        };

        // 1. Prefer the VISIBLE active tab in the currently focused leaf (V3R1-P1-2).
        const focusedLeaf = current ? findPaneById(current.layout, current.focusedPaneId) : null;
        if (focusedLeaf?.activeTabId && focusedLeaf.activeTabId !== MAIN_SESSION_TAB_ID) {
            const focusedTarget = tabToTarget(current?.tabs.find(tab => tab.id === focusedLeaf.activeTabId));
            if (focusedTarget) {
                get().setActiveTab(parentRootId, focusedTarget.tabId);
                return focusedTarget;
            }
        }
        // 2. If another pane is maximized, prefer its visible active side tab.
        if (current?.maximizedPaneId) {
            const maxLeaf = findPaneById(current.layout, current.maximizedPaneId);
            if (maxLeaf?.activeTabId && maxLeaf.activeTabId !== MAIN_SESSION_TAB_ID) {
                const maxTarget = tabToTarget(current.tabs.find(tab => tab.id === maxLeaf.activeTabId));
                if (maxTarget) {
                    get().setActiveTab(parentRootId, maxTarget.tabId);
                    return maxTarget;
                }
            }
        }
        // 3. Prefer `activeTabId` ONLY when it is the VISIBLE active tab of its leaf,
        //    then check ALL other visible leaf selections BEFORE inactive hidden tabs (V3R2-P1-2).
        if (current?.activeTabId) {
            const ownerLeaf = findPaneByTabId(current.layout, current.activeTabId);
            if (ownerLeaf?.activeTabId === current.activeTabId) {
                const activeTarget = tabToTarget(current.tabs.find(tab => tab.id === current.activeTabId));
                if (activeTarget) {
                    get().setActiveTab(parentRootId, activeTarget.tabId);
                    return activeTarget;
                }
            }
        }
        if (current) {
            for (const leaf of listLeaves(current.layout)) {
                if (!leaf.activeTabId || leaf.activeTabId === MAIN_SESSION_TAB_ID) continue;
                const leafTarget = tabToTarget(current.tabs.find(tab => tab.id === leaf.activeTabId));
                if (leafTarget) {
                    get().setActiveTab(parentRootId, leafTarget.tabId);
                    return leafTarget;
                }
            }
        }
        // 4. Fall back to inactive activeTabId, then any existing draft or live side chat, then create a fresh draft.
        const inactiveActiveTarget = tabToTarget(current?.tabs.find(tab => tab.id === current.activeTabId));
        if (inactiveActiveTarget) {
            get().setActiveTab(parentRootId, inactiveActiveTarget.tabId);
            return inactiveActiveTarget;
        }
        // 3. Fall back to any existing draft or live side chat, then create a fresh draft.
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
