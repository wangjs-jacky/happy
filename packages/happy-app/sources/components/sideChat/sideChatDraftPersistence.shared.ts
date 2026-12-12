import type { PortableForkAgent } from '@/sync/portableForkRuntime';

export type SideChatSubmittedAnnotationRef = {
    id: string;
    revision: number;
};

/**
 * Immutable receipt binding a deterministic first-turn submission ID to the exact
 * text and annotation revisions that were accepted by the staging queue (V2R2-P1-2).
 */
export type SideChatFirstTurnReceipt = {
    version: 2;
    submissionId: string;
    targetSessionId: string;
    submittedText: string;
    submittedAnnotations: SideChatSubmittedAnnotationRef[];
    acceptedAt: number;
};

export function isSideChatFirstTurnReceipt(value: unknown): value is SideChatFirstTurnReceipt {
    if (!value || typeof value !== 'object') return false;
    const r = value as Partial<SideChatFirstTurnReceipt>;
    return r.version === 2
        && typeof r.submissionId === 'string' && r.submissionId.length > 0
        && typeof r.targetSessionId === 'string' && r.targetSessionId.length > 0
        && typeof r.submittedText === 'string'
        && Array.isArray(r.submittedAnnotations)
        && r.submittedAnnotations.every(
            item => Boolean(item)
                && typeof item === 'object'
                && typeof item.id === 'string' && item.id.length > 0
                && typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 0,
        )
        && typeof r.acceptedAt === 'number' && Number.isFinite(r.acceptedAt);
}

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
    /** Immutable accepted-turn receipt so post-acceptance edits/annotations are never wiped (V2R2-P1-2). */
    acceptedFirstTurn?: SideChatFirstTurnReceipt;
    /** Protocol version 2+ guarantees deterministic `sidechat-first-turn:<launchRequestId>` localId (V2R2-P1-8). */
    firstTurnProtocolVersion?: number;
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
        && (d.acceptedFirstTurn === undefined || isSideChatFirstTurnReceipt(d.acceptedFirstTurn))
        && (d.firstTurnProtocolVersion === undefined || (typeof d.firstTurnProtocolVersion === 'number' && Number.isSafeInteger(d.firstTurnProtocolVersion) && d.firstTurnProtocolVersion >= 1))
        && (d.spawnOutcomeUnknown === undefined || typeof d.spawnOutcomeUnknown === 'boolean')
        && typeof d.createdAt === 'number' && Number.isFinite(d.createdAt);
}
