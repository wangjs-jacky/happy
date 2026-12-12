import { getSideChatMetadata, type SideChatMetadata } from '@slopus/happy-wire';
import { assertAccountRuntime } from '@/auth/accountRuntime';
import { getSessionName } from '@/utils/sessionUtils';
import { isSessionArchived } from '@/utils/sessionLifecycle';
import { resolveConversationRootSessionId } from './conversationSession';
import { forkPortableSession } from './portableSessionFork';
import { resolvePortableForkAgent, type PortableForkAgent } from './portableForkRuntime';
import { sessionArchive, sessionKill, sessionRequestArchiveMetadata, sessionUpdateMetadata, type SpawnSessionResult } from './ops';
import { storage } from './storage';
import type { Session } from './storageTypes';

export { resolvePortableForkAgent };

/**
 * Lists all non-archived side chats belonging to a logical parent conversation
 * (resolving both parent and child conversation chains after in-chat agent switches).
 */
export function listSessionSideChats(
    sessions: Record<string, Session>,
    parentRootOrExecutionId: string,
    parentConversationIds?: readonly string[],
): Session[] {
    const resolvedParentRoot = resolveConversationRootSessionId(sessions, parentRootOrExecutionId) ?? parentRootOrExecutionId;
    const parentIds = new Set<string>([resolvedParentRoot, parentRootOrExecutionId, ...(parentConversationIds ?? [])]);
    const byChildRoot = new Map<string, Session>();

    for (const session of Object.values(sessions)) {
        if (!session || isSessionArchived(session)) continue;
        const childRootId = resolveConversationRootSessionId(sessions, session.id) ?? session.id;
        const childRoot = sessions[childRootId] ?? session;
        if (isSessionArchived(childRoot)) continue;
        const sideChat = getSideChatMetadata(childRoot.metadata) ?? getSideChatMetadata(session.metadata);
        if (!sideChat) continue;
        const linkedParentRoot = resolveConversationRootSessionId(sessions, sideChat.parentSessionId) ?? sideChat.parentSessionId;
        if (!parentIds.has(sideChat.parentSessionId) && !parentIds.has(linkedParentRoot)) continue;

        const activeId = childRoot.metadata?.conversationActiveSessionId ?? childRoot.id;
        const activeSession = sessions[activeId] ?? childRoot;
        if (isSessionArchived(activeSession)) continue;
        const projected: Session = activeSession.id === childRoot.id
            ? childRoot
            : {
                ...activeSession,
                id: childRoot.id,
                createdAt: childRoot.createdAt,
                metadata: activeSession.metadata
                    ? { ...activeSession.metadata, summary: childRoot.metadata?.summary, sideChat }
                    : childRoot.metadata,
            };
        byChildRoot.set(childRoot.id, projected);
    }

    return [...byChildRoot.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export async function materializeSideChatSession(input: {
    /** Logical conversation root ID stamped onto `sideChat.parentSessionId`. */
    parentRootSessionId: string;
    /** Active execution session ID used as the portable fork source. */
    sourceSessionId: string;
    targetAgent: PortableForkAgent;
    targetModelMode?: string | null;
    targetEffortLevel?: string | null;
    targetFastMode?: boolean;
    targetPermissionMode?: string | null;
    expectedCodexAccountProfileId?: string | null;
    magpieModel?: string | null;
    launchRequestId?: string;
    existingTargetSessionId?: string;
    originMessageId?: string;
}): Promise<SpawnSessionResult> {
    assertAccountRuntime();
    const sessions = storage.getState().sessions;
    const sourceSession = sessions[input.sourceSessionId];
    const rootSession = sessions[input.parentRootSessionId] ?? sourceSession;
    const metadata = sourceSession?.metadata;
    const sourceAgent = resolvePortableForkAgent(metadata?.flavor);
    if (!sourceSession || !metadata?.machineId || !metadata.path || !sourceAgent) {
        return {
            type: 'error',
            errorMessage: 'side-chat-source-unavailable',
        };
    }

    const sideChat: SideChatMetadata = {
        version: 1,
        parentSessionId: input.parentRootSessionId,
        originTitle: getSessionName(rootSession ?? sourceSession).slice(0, 200),
        ...(input.launchRequestId ? { launchRequestId: input.launchRequestId } : {}),
        ...(input.originMessageId ? { originMessageId: input.originMessageId } : {}),
    };

    return forkPortableSession(
        {
            kind: sourceAgent,
            sessionId: input.sourceSessionId,
            machineId: metadata.machineId,
            directory: metadata.path,
        },
        {
            targetAgent: input.targetAgent,
            targetModelMode: input.targetModelMode,
            targetEffortLevel: input.targetEffortLevel,
            targetFastMode: input.targetFastMode,
            targetPermissionMode: input.targetPermissionMode,
            expectedCodexAccountProfileId: input.expectedCodexAccountProfileId,
            magpieModel: input.magpieModel,
            existingTargetSessionId: input.existingTargetSessionId,
            sideChat,
            seedUiHandoff: false,
            instant: false,
        },
    );
}

/** Promote an ephemeral side chat into the top-level session sidebar (writes to its logical root). */
export async function promoteSideChatSession(sessionId: string): Promise<void> {
    assertAccountRuntime();
    const sessions = storage.getState().sessions;
    const rootId = resolveConversationRootSessionId(sessions, sessionId) ?? sessionId;
    const current = sessions[rootId] ?? sessions[sessionId];
    if (!current?.metadata) throw new Error('side-chat-unavailable');
    const existing = getSideChatMetadata(current.metadata);
    if (!existing || existing.promotedAt !== undefined) return;
    const promotedAt = Date.now();
    const updated = await sessionUpdateMetadata(current.id, current.metadata, current.metadataVersion, metadata => {
        const latest = getSideChatMetadata(metadata);
        if (!latest || latest.promotedAt !== undefined) return metadata;
        return {
            ...metadata,
            sideChat: {
                ...latest,
                promotedAt,
            },
        };
    });
    assertAccountRuntime();
    const live = storage.getState().sessions[current.id];
    if (live && live.metadataVersion <= updated.version) {
        storage.getState().applySessions([{ ...live, metadata: updated.metadata, metadataVersion: updated.version }]);
    }
}

/** Archive a live side chat using Paws's encrypted lifecycle metadata contract. */
export async function archiveSideChatSession(sessionId: string): Promise<void> {
    assertAccountRuntime();
    const sessions = storage.getState().sessions;
    const rootId = resolveConversationRootSessionId(sessions, sessionId) ?? sessionId;
    const root = sessions[rootId];
    const activeId = root?.metadata?.conversationActiveSessionId ?? rootId;
    const targets = [...new Set([activeId, rootId, sessionId])]
        .map(id => sessions[id])
        .filter((s): s is Session => Boolean(s && !isSessionArchived(s)));
    for (const session of targets) {
        await sessionRequestArchiveMetadata(session);
        assertAccountRuntime();
        const killResult = session.presence === 'online' && Boolean(session.metadata?.machineId)
            ? await sessionKill(session.id)
            : { success: false };
        if (!killResult.success) {
            const archiveResult = await sessionArchive(session.id);
            if (!archiveResult.success) {
                throw new Error(archiveResult.message || 'side-chat-archive-failed');
            }
        }
    }
}
