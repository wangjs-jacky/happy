import type { Metadata } from '@/api/types';
import type { ApiSessionClient } from '@/api/apiSession';
import type { HibernatedWorkerMarker } from '@/daemon/hibernatedSessionWake';

/** Only the same failed startup may put its original checkpoint back. */
export function restoreAutomaticWakeMetadata(current: Metadata, source: Metadata, marker: HibernatedWorkerMarker,
    workerPid: number, readyConsumed: boolean): Metadata {
    if (current.flavor !== 'codex' || current.machineId !== source.machineId || current.codexThreadId !== source.codexThreadId
        || current.lifecycleState === 'archived' || current.lifecycleState === 'archiveRequested'
        || current.application || current.delegatedTask || (current as Metadata & { conversationDeletePlan?: unknown }).conversationDeletePlan
        || (current.hostPid !== workerPid && current.hostPid !== marker.pid)) return current;
    const observed = current.workerLifecycle;
    if (observed ? observed.token !== marker.token || observed.resumeAfterSeq !== marker.resumeAfterSeq
        : !readyConsumed || current.hostPid !== workerPid) return current;
    return { ...current, hostPid: workerPid, workerLifecycle: { ...marker, state: 'hibernated', pid: workerPid } };
}

export async function retainFailedAutomaticWake(options: {
    session: Pick<ApiSessionClient, 'getMetadata' | 'updateMetadataAndAwait'>;
    source: Metadata;
    marker: HibernatedWorkerMarker;
    workerPid: number;
    readyConsumed: boolean;
    /** This handoff must not resolve the daemon's processor-ready awaiter. */
    checkpoint(metadata: Metadata, receiveCursor: number): Promise<void>;
}): Promise<boolean> {
    await options.session.updateMetadataAndAwait(current => restoreAutomaticWakeMetadata(current, options.source,
        options.marker, options.workerPid, options.readyConsumed), { timeoutMs: 10_000 });
    const restored = options.session.getMetadata();
    if (!restored || restored.hostPid !== options.workerPid || restored.workerLifecycle?.pid !== options.workerPid
        || restored.workerLifecycle.token !== options.marker.token || restored.workerLifecycle.resumeAfterSeq !== options.marker.resumeAfterSeq
        || restored.lifecycleState === 'archived' || restored.lifecycleState === 'archiveRequested') return false;
    await options.checkpoint(restored, options.marker.resumeAfterSeq);
    return true;
}
