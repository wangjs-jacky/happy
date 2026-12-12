import { getSideChatMetadata, type SideChatMetadata } from '@slopus/happy-wire';
import { assertAccountRuntime } from '@/auth/accountRuntime';
import { getSessionName } from '@/utils/sessionUtils';
import { isSessionArchived } from '@/utils/sessionLifecycle';
import { forkPortableSession } from './portableSessionFork';
import { resolvePortableForkAgent, type PortableForkAgent } from './portableForkRuntime';
import { sessionArchive, sessionKill, sessionRequestArchiveMetadata, sessionUpdateMetadata, type SpawnSessionResult } from './ops';
import { storage } from './storage';
import type { Session } from './storageTypes';

export { resolvePortableForkAgent };

export function listSessionSideChats(sessions: Record<string, Session>, parentSessionId: string): Session[] {
    return Object.values(sessions)
        .filter((session) => {
            if (!session || isSessionArchived(session)) return false;
            const sideChat = getSideChatMetadata(session.metadata);
            return sideChat !== null && sideChat.parentSessionId === parentSessionId;
        })
        .sort((a, b) => a.createdAt - b.createdAt);
}

export async function materializeSideChatSession(input: {
    parentSessionId: string;
    targetAgent: PortableForkAgent;
    targetModelMode?: string | null;
    targetEffortLevel?: string | null;
    targetFastMode?: boolean;
    originMessageId?: string;
}): Promise<SpawnSessionResult> {
    assertAccountRuntime();
    const parent = storage.getState().sessions[input.parentSessionId];
    const metadata = parent?.metadata;
    const sourceAgent = resolvePortableForkAgent(metadata?.flavor);
    if (!parent || !metadata?.machineId || !metadata.path || !sourceAgent) {
        return {
            type: 'error',
            errorMessage: 'side-chat-source-unavailable',
        };
    }

    const sideChat: SideChatMetadata = {
        version: 1,
        parentSessionId: input.parentSessionId,
        originTitle: getSessionName(parent).slice(0, 200),
        ...(input.originMessageId ? { originMessageId: input.originMessageId } : {}),
    };

    return forkPortableSession(
        {
            kind: sourceAgent,
            sessionId: input.parentSessionId,
            machineId: metadata.machineId,
            directory: metadata.path,
        },
        {
            targetAgent: input.targetAgent,
            targetModelMode: input.targetModelMode,
            targetEffortLevel: input.targetEffortLevel,
            targetFastMode: input.targetFastMode,
            sideChat,
            seedUiHandoff: false,
            instant: false,
        },
    );
}

/** Promote an ephemeral side chat into the top-level session sidebar. */
export async function promoteSideChatSession(sessionId: string): Promise<void> {
    assertAccountRuntime();
    const current = storage.getState().sessions[sessionId];
    if (!current?.metadata) throw new Error('side-chat-unavailable');
    const existing = getSideChatMetadata(current.metadata);
    if (!existing || existing.promotedAt !== undefined) return;
    const promotedAt = Date.now();
    const updated = await sessionUpdateMetadata(sessionId, current.metadata, current.metadataVersion, metadata => {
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
    const live = storage.getState().sessions[sessionId];
    if (live && live.metadataVersion <= updated.version) {
        storage.getState().applySessions([{ ...live, metadata: updated.metadata, metadataVersion: updated.version }]);
    }
}

/** Archive a live side chat using Paws's encrypted lifecycle metadata contract. */
export async function archiveSideChatSession(sessionId: string): Promise<void> {
    assertAccountRuntime();
    const session = storage.getState().sessions[sessionId];
    if (!session) return;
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
