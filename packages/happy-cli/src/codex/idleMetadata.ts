import type { Metadata } from '@/api/types';

const hasContinuationBinding = (metadata: Metadata | null | undefined) => metadata != null
    && (metadata.crossAgentRequestId !== undefined || metadata.continuationOfSessionId !== undefined);

/** A continuation can still belong to a prepare/dispatch/root-commit handshake
 * after native history exists. This worker has no proof that handshake ended.
 * Retain every observed binding even if an older client drops unknown fields. */
export function createCodexIdleMetadataEligibility(initial: Metadata | null | undefined, launchRequestId?: string) {
    let continuationBound = launchRequestId !== undefined || hasContinuationBinding(initial);
    return (metadata: Metadata | null | undefined): boolean => {
        continuationBound ||= hasContinuationBinding(metadata);
        return !continuationBound && metadata?.startedBy === 'daemon' && !!metadata.codexThreadId
            && !metadata.application && !metadata.delegatedTask;
    };
}
