import { getSideChatMetadata, type SideChatMetadata } from '@slopus/happy-wire';
import { assertAccountRuntime } from '@/auth/accountRuntime';
import { getSessionName } from '@/utils/sessionUtils';
import { isSessionArchived } from '@/utils/sessionLifecycle';
import {
    createConversationSessionResolver,
    getConversationSessionChain,
    resolveConversationRootSessionId,
} from './conversationSession';
import { forkPortableSession } from './portableSessionFork';
import { resolvePortableForkAgent, type PortableForkAgent } from './portableForkRuntime';
import { sessionArchive, sessionKill, sessionRequestArchiveMetadata, sessionUpdateMetadata, type SpawnSessionResult } from './ops';
import { storage } from './storage';
import type { Session } from './storageTypes';

export { resolvePortableForkAgent };

/**
 * Lists all non-archived side chats belonging to a logical parent conversation.
 * Builds a single conversation index per snapshot (O(N)) and never projects
 * unverified/conflicting active worker pointers.
 */
export function listSessionSideChats(
    sessions: Record<string, Session>,
    parentRootOrExecutionId: string,
    parentConversationIds?: readonly string[],
    options?: { includePreparing?: boolean },
): Session[] {
    const values = Object.values(sessions);
    const resolver = createConversationSessionResolver(sessions, values);
    const resolvedParentRoot = resolver.resolveRoot(parentRootOrExecutionId) ?? parentRootOrExecutionId;
    const parentIds = new Set<string>([resolvedParentRoot, parentRootOrExecutionId, ...(parentConversationIds ?? [])]);
    const byChildRoot = new Map<string, Session>();

    for (const session of values) {
        if (!session || isSessionArchived(session)) continue;
        const verifiedRootId = resolver.resolveRoot(session.id);
        // Conflicting/unverified chain pointers must not project arbitrary active sessions.
        if (!verifiedRootId) continue;
        const childRoot = sessions[verifiedRootId];
        if (!childRoot || isSessionArchived(childRoot)) continue;
        const sideChat = getSideChatMetadata(childRoot.metadata);
        if (!sideChat) continue;
        // Hide unready/preparing side chats from other tabs until context & permission commit (R3-P0-4).
        if (sideChat.preparing === true && !options?.includePreparing) continue;
        const linkedParentRoot = resolver.resolveRoot(sideChat.parentSessionId) ?? sideChat.parentSessionId;
        if (!parentIds.has(sideChat.parentSessionId) && !parentIds.has(linkedParentRoot)) continue;

        const activeId = resolver.resolveActive(childRoot.id);
        if (!activeId) continue;
        // Verify complete chain only for the few matched side chats of this parent (keeps O(N) scaling).
        const chain = getConversationSessionChain(sessions, childRoot.id);
        if (!chain || !chain.includes(childRoot.id) || !chain.includes(activeId)) continue;
        const activeSession = sessions[activeId];
        if (!activeSession || isSessionArchived(activeSession)) continue;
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

/** Promote an ephemeral side chat into the top-level session sidebar (validates complete chain & side-chat ownership). */
export async function promoteSideChatSession(sessionId: string): Promise<void> {
    assertAccountRuntime();
    const sessions = storage.getState().sessions;
    const rootId = resolveConversationRootSessionId(sessions, sessionId);
    if (!rootId) throw new Error('side-chat-chain-unverified');
    const chain = getConversationSessionChain(sessions, rootId);
    if (!chain || !chain.includes(rootId) || !chain.includes(sessionId)) {
        throw new Error('side-chat-chain-unverified');
    }
    const current = sessions[rootId];
    if (!current?.metadata) throw new Error('side-chat-unavailable');
    const existing = getSideChatMetadata(current.metadata);
    if (!existing) throw new Error('not-a-side-chat');
    if (existing.preparing === true) throw new Error('side-chat-preparing');
    if (existing.promotedAt !== undefined) return;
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

/**
 * Archive a live side chat using Paws's encrypted lifecycle metadata contract.
 * Fails closed unless side-chat ownership and the complete committed conversation
 * chain are verified — never falls back to raw/conflicting active pointers.
 * Includes `archiveRequested` sessions so retries after failed kill/archive RPCs still complete (R3-P1-6).
 */
export async function archiveSideChatSession(sessionId: string): Promise<void> {
    assertAccountRuntime();
    const sessions = storage.getState().sessions;
    const rootId = resolveConversationRootSessionId(sessions, sessionId);
    if (!rootId) throw new Error('side-chat-chain-unverified');
    const root = sessions[rootId];
    if (!root?.metadata || !getSideChatMetadata(root.metadata)) {
        throw new Error('not-a-side-chat');
    }
    const chain = getConversationSessionChain(sessions, rootId);
    if (!chain || !chain.includes(rootId) || !chain.includes(sessionId)) {
        throw new Error('side-chat-chain-unverified');
    }
    const targets = chain
        .map(id => sessions[id])
        .filter((s): s is Session => Boolean(s && s.metadata?.lifecycleState !== 'archived'));
    for (const session of targets) {
        if (session.metadata?.lifecycleState !== 'archiveRequested') {
            await sessionRequestArchiveMetadata(session);
            assertAccountRuntime();
        }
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
