import type { PortableForkAgent } from '@/sync/portableForkRuntime';

export type PersistedSideChatDraft = {
    version: 1;
    id: string;
    parentRootId: string;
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
    pendingTargetAttached?: boolean;
    firstTurnAccepted?: boolean;
    spawnOutcomeUnknown?: boolean;
    createdAt: number;
};

const VALID_AGENTS = new Set<PortableForkAgent>(['claude', 'codex', 'gemini', 'antigravity', 'opencode']);

export function isPersistedSideChatDraft(value: unknown): value is PersistedSideChatDraft {
    if (!value || typeof value !== 'object') return false;
    const d = value as Partial<PersistedSideChatDraft>;
    return d.version === 1
        && typeof d.id === 'string' && d.id.length > 0
        && typeof d.parentRootId === 'string' && d.parentRootId.length > 0
        && typeof d.draftKey === 'string' && d.draftKey.startsWith('sidechat-draft:')
        && typeof d.launchRequestId === 'string' && d.launchRequestId.length > 0
        && typeof d.title === 'string'
        && typeof d.agent === 'string' && VALID_AGENTS.has(d.agent as PortableForkAgent)
        && (d.modelMode === null || typeof d.modelMode === 'string')
        && (d.effortLevel === null || typeof d.effortLevel === 'string')
        && typeof d.fastMode === 'boolean'
        && typeof d.draftText === 'string'
        && (d.pendingTargetSessionId === null || typeof d.pendingTargetSessionId === 'string')
        && (d.pendingTargetAttached === undefined || typeof d.pendingTargetAttached === 'boolean')
        && (d.firstTurnAccepted === undefined || typeof d.firstTurnAccepted === 'boolean')
        && (d.spawnOutcomeUnknown === undefined || typeof d.spawnOutcomeUnknown === 'boolean')
        && typeof d.createdAt === 'number' && Number.isFinite(d.createdAt);
}
