import { runtimeOnly } from '@/daemon/workerDescendants';
import { randomUUID } from 'node:crypto';
import { decodeBase64 } from '@/api/encryption';
import { reconnectReceiveCursor, type ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata, Session } from '@/api/types';
import { configuration } from '@/configuration';
import { createWorkerLifecycleSocket, readWorkerProcessIdentity } from '@/daemon/workerLifecycleSocket';
import { daemonWorkerWakeReady, notifyDaemonSessionStarted, notifyDaemonWorkerCheckpoint } from '@/daemon/controlClient';
import { readHibernatedWorkerMarker } from '@/daemon/hibernatedSessionWake';
import { EventRetriedIdleRollback } from '@/codex/idleRollback';
import { retireIdleCodexWorker as retireIdleWorker } from '@/codex/idleRetirement';
import { retainFailedAutomaticWake } from '@/codex/automaticWakeStartup';
import { hasLocalLedger } from './sessionLedger';

export function takeAcpWake(local: Metadata, state: AgentState | null, env = process.env): Session | undefined {
    if (!env.HAPPY_RECONNECT_WORKER_TOKEN && !env.HAPPY_RECONNECT_SESSION_ID && !env.HAPPY_RECONNECT_RECEIVE_SEQ) return;
    const snapshot: NodeJS.ProcessEnv = {};
    for (const key of Object.keys(env)) {
        if (key.startsWith('HAPPY_RECONNECT_')) {
            snapshot[key] = env[key];
            delete env[key];
        }
    }
    const metadata: Metadata = JSON.parse(snapshot.HAPPY_RECONNECT_METADATA_JSON ?? '{}');
    const marker = readHibernatedWorkerMarker(metadata, local.machineId!);
    const variant = snapshot.HAPPY_RECONNECT_ENCRYPTION_VARIANT;
    const id = snapshot.HAPPY_RECONNECT_SESSION_ID;
    const key = decodeBase64(snapshot.HAPPY_RECONNECT_ENCRYPTION_KEY ?? '');
    const metadataVersion = Number(snapshot.HAPPY_RECONNECT_METADATA_VERSION);
    const agentStateVersion = Number(snapshot.HAPPY_RECONNECT_AGENT_STATE_VERSION);
    if (!marker || local.flavor !== 'antigravity' || metadata.flavor !== local.flavor || local.startedBy !== 'daemon'
        || metadata.startedBy !== 'daemon' || local.path !== metadata.path || !hasLocalLedger(metadata.acpSessionId)
        || !id || (variant !== 'legacy' && variant !== 'dataKey') || key.length !== 32
        || ![metadataVersion, agentStateVersion].every(v => Number.isSafeInteger(v) && v >= 0)) {
        throw new Error('Unverified Antigravity wake checkpoint');
    }
    const session: Session = { id, seq: marker.resumeAfterSeq, metadata, encryptionKey: key,
        encryptionVariant: variant, metadataVersion, agentStateVersion, agentState: state };
    if (reconnectReceiveCursor(session, snapshot) !== session.seq) throw new Error('Acp cursor mismatch');
    return session;
}

export async function acknowledgeWake(session: ApiSessionClient, source: Metadata) {
    await session.updateMetadataAndAwait(current => {
        if (current.workerLifecycle?.token !== source.workerLifecycle?.token
            || current.hostPid !== source.hostPid || current.acpSessionId !== source.acpSessionId
            || !readHibernatedWorkerMarker(current, source.machineId!)) return current;
        return { ...current, hostPid: process.pid, workerLifecycle: undefined, lifecycleState: 'running', lifecycleStateSince: Date.now() };
    }, { timeoutMs: 10_000 });
    const next = session.getMetadata();
    if (next?.hostPid !== process.pid || next.workerLifecycle || next.acpSessionId !== source.acpSessionId
        || next.lifecycleState !== 'running') throw new Error('Antigravity wake superseded');
    const result = await notifyDaemonSessionStarted(session.sessionId, next, session.getResumeCheckpoint());
    if (result?.status !== 'ok') throw new Error('Daemon refused Antigravity wake');
    session.cancelWorkerHibernation();
}

export async function preserveAcpWake(session: ApiSessionClient, source: Metadata) {
    const identity = await readWorkerProcessIdentity(process.pid);
    await retainFailedAutomaticWake({ session, source, marker: source.workerLifecycle!, workerPid: process.pid,
        workerIdentity: identity ?? undefined, readyConsumed: true, checkpoint: async (metadata, seq) => {
            if (!await notifyDaemonWorkerCheckpoint(session.sessionId, metadata, { ...session.getResumeCheckpoint(), seq }))
                throw new Error('Antigravity checkpoint not retained');
        } });
}

export async function watchAcpIdle(session: ApiSessionClient, nativeId: string, idle: () => boolean, exit: () => void) {
    let frozen = false;
    let disposed = false;
    const eligible = () => {
        const m = session.getMetadata();
        return !disposed && !frozen && idle() && m?.flavor === 'antigravity' && m.startedBy === 'daemon'
            && m.hostPid === process.pid && !m.workerLifecycle && !m.application && !m.delegatedTask
            && !m.crossAgentRequestId && !m.continuationOfSessionId && m.lifecycleState === 'running'
            && !session.hasPendingWorkerActivity();
    };
    const refresh = () => endpoint?.state.update(eligible());
    const rollback = new EventRetriedIdleRollback(async () => {
        await session.updateMetadataAndAwait(m => ({ ...m,
            workerLifecycle: m.workerLifecycle?.pid === process.pid ? undefined : m.workerLifecycle,
        }), { timeoutMs: 10_000 });
        frozen = false;
        session.cancelWorkerHibernation();
        refresh();
    });
    const reconnect = () => { void rollback.connectionEvent().catch(() => {}); };
    const ms = Number(process.env.HAPPY_WORKER_IDLE_MS ?? 3_600_000);
    let endpoint: Awaited<ReturnType<typeof createWorkerLifecycleSocket>> | undefined;
    endpoint = await createWorkerLifecycleSocket({ happyHome: configuration.happyHomeDir, sessionId: session.sessionId,
        idleMs: Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647 ? ms : 3_600_000,
        reevaluate: () => { reconnect(); refresh(); },
        retire: reason => retireIdleWorker({
            idle: eligible, freeze: () => { frozen = true; session.beginWorkerHibernation(); },
            cancel: () => rollback.request(), cursor: () => session.getReceiveCursor(),
            prepare: async () => hasLocalLedger(nativeId) && await daemonWorkerWakeReady() && await runtimeOnly('antigravity'),
            persist: async resumeAfterSeq => {
                await session.flushOutboxAndAwait(10_000);
                const token = randomUUID();
                const { startedAt, commandDigest } = endpoint!.identity;
                await session.updateMetadataAndAwait(m => {
                    if (!idle() || m.startedBy !== 'daemon' || m.flavor !== 'antigravity' || m.hostPid !== process.pid || m.lifecycleState !== 'running' || m.application || m.delegatedTask
                        || m.workerLifecycle || m.crossAgentRequestId || m.continuationOfSessionId || session.hasPendingWorkerActivity()) return m;
                    return { ...m, acpSessionId: nativeId, workerLifecycle: { state: 'hibernating', token,
                        pid: process.pid, since: Date.now(), reason, resumeAfterSeq, processIdentity: { startedAt, commandDigest } } };
                }, { timeoutMs: 10_000 });
                if (session.getMetadata()?.workerLifecycle?.token !== token) throw new Error('Sleep refused');
            },
            retain: async () => {
                const result = await notifyDaemonSessionStarted(session.sessionId, session.getMetadata()!, session.getResumeCheckpoint());
                if (result?.status !== 'ok') throw new Error('Daemon refused sleep checkpoint');
            }, exit,
        }),
    });
    session.on('worker-activity', refresh);
    session.on('connected', reconnect);
    refresh();
    return { refresh, dispose: async () => {
        disposed = true;
        session.off('worker-activity', refresh);
        session.off('connected', reconnect);
        rollback.dispose();
        await endpoint?.dispose();
    } };
}
