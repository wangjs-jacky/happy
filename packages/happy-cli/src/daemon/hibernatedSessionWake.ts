import { validAcpId } from '@/agent/acp/sessionLedger';
import axios from 'axios';
import { io } from 'socket.io-client';
import type { Metadata } from '@/api/types';
import { decodeBase64, decrypt } from '@/api/encryption';
import type { SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { logger } from '@/ui/logger';
import { isWorkerLifetimeAlive, isWorkerProcessIdentity, type WorkerProcessIdentity } from './workerLifecycleSocket';

export interface HibernatedWorkerMarker {
    state: 'hibernating' | 'hibernated';
    token: string;
    pid: number;
    since: number;
    reason: 'idle-timeout' | 'idle-limit' | 'orphan-guard';
    /** Last receive cursor before the old worker freezes incoming delivery. */
    resumeAfterSeq: number;
    processIdentity?: WorkerProcessIdentity;
}

type Encryption = { encryptionKey: Uint8Array; encryptionVariant: 'legacy' | 'dataKey'; metadataVersion?: number };
interface WakeSocket {
    connected: boolean;
    on(event: string, listener: (...args: any[]) => void): unknown;
    emit(event: string, ...args: unknown[]): unknown;
    connect(): unknown;
    disconnect(): unknown;
    removeAllListeners(): unknown;
}
type MessagePage = { messages: unknown[]; hasMore?: boolean };
type WakeOptions = {
    serverUrl: string;
    token: string;
    machineId: string;
    onReady?: () => void;
    /** Must revalidate the marker and original account before replacing the worker. */
    resume(sessionId: string, marker: HibernatedWorkerMarker): Promise<SpawnSessionResult>;
    isWorkerAlive?: (pid: number, processIdentity?: WorkerProcessIdentity) => boolean | Promise<boolean>;
    waitForExitMs?: number;
    socketFactory?: (url: string, options: Parameters<typeof io>[1]) => WakeSocket;
    fetchMessages?: (sessionId: string, afterSeq: number, signal: AbortSignal) => Promise<MessagePage>;
};
type Entry = {
    encryption: Encryption;
    metadata: Metadata;
    version: number;
    completedToken?: string;
    wakeRequestedToken?: string;
    exitedToken?: string;
    scannedConnection?: string;
    pending?: { token: string; promise: Promise<void> };
    waiter?: { token: string; pid: number; finish(exited: boolean): void };
};
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
const sameMarkerLifetime = (left: HibernatedWorkerMarker | undefined, right: HibernatedWorkerMarker | undefined): boolean =>
    left?.token === right?.token && left?.pid === right?.pid
    && left?.processIdentity?.startedAt === right?.processIdentity?.startedAt
    && left?.processIdentity?.commandDigest === right?.processIdentity?.commandDigest;

export function readHibernatedWorkerMarker(metadata: Metadata, machineId: string): HibernatedWorkerMarker | undefined {
    if (metadata.machineId !== machineId || !(metadata.flavor === 'codex' && metadata.codexThreadId || metadata.flavor === 'antigravity' && validAcpId(metadata.acpSessionId))
        || metadata.crossAgentRequestId || metadata.continuationOfSessionId
        || metadata.application || metadata.delegatedTask || (metadata as Metadata & { conversationDeletePlan?: unknown }).conversationDeletePlan
        || metadata.lifecycleState === 'archived' || metadata.lifecycleState === 'archiveRequested') return;
    const marker = object((metadata as Metadata & { workerLifecycle?: unknown }).workerLifecycle);
    if (!marker || !['hibernating', 'hibernated'].includes(String(marker.state))
        || typeof marker.token !== 'string' || !marker.token || marker.token.length > 256
        || !Number.isSafeInteger(marker.pid) || (marker.pid as number) <= 0
        || metadata.hostPid !== marker.pid || !Number.isFinite(marker.since) || (marker.since as number) < 0
        || !['idle-timeout', 'idle-limit', 'orphan-guard'].includes(String(marker.reason))
        || !Number.isSafeInteger(marker.resumeAfterSeq) || (marker.resumeAfterSeq as number) < 0) return;
    if (marker.processIdentity !== undefined && !isWorkerProcessIdentity(marker.processIdentity)) return;
    return marker as unknown as HibernatedWorkerMarker;
}

/** One private account subscription wakes retained workers for every existing client. */
export class HibernatedSessionWake {
    private entries = new Map<string, Entry>();
    private socket?: WakeSocket;
    private disposed = false;
    private connection = 0;
    private requests = new Set<AbortController>();
    private readonly fetchMessages: NonNullable<WakeOptions['fetchMessages']>;

    constructor(private readonly options: WakeOptions) {
        this.fetchMessages = options.fetchMessages ?? (async (sessionId, afterSeq, signal) => {
            const response = await axios.get<MessagePage>(`${options.serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
                params: { after_seq: afterSeq, limit: 100 }, headers: { Authorization: `Bearer ${options.token}` },
                timeout: 15_000, signal,
            });
            return response.data;
        });
    }

    start(): void {
        if (this.socket || this.disposed) return;
        const socket = (this.options.socketFactory ?? io)(this.options.serverUrl, {
            auth: { token: this.options.token, clientType: 'user-scoped', appState: 'background', happyClient: 'cli-hibernation-wake/1' },
            path: '/v1/updates', transports: ['websocket'], autoConnect: false,
        });
        this.socket = socket;
        socket.on('connect', () => {
            if (this.disposed) return;
            // This daemon subscription must never make the user appear present or suppress pushes.
            socket.emit('app-state', { state: 'background' });
            this.connection++;
            for (const [id, entry] of this.entries) this.catchUp(id, entry);
            this.options.onReady?.();
        });
        socket.on('update', update => this.onUpdate(update));
        socket.connect();
    }

    ready(): boolean { return !this.disposed && this.socket?.connected === true; }

    track(sessionId: string, encryption: Encryption, metadata: Metadata): void {
        if (this.disposed || !sessionId) return;
        const previous = this.entries.get(sessionId);
        const version = encryption.metadataVersion ?? previous?.version ?? 0;
        if (previous && version < previous.version) return;
        if (metadata.machineId !== this.options.machineId || (metadata.flavor !== 'codex' && metadata.flavor !== 'antigravity')) {
            this.forget(sessionId);
            return;
        }
        const previousMarker = previous && readHibernatedWorkerMarker(previous.metadata, this.options.machineId);
        const entry = previous ?? { encryption, metadata, version };
        entry.encryption = encryption;
        entry.metadata = metadata;
        entry.version = version;
        this.entries.set(sessionId, entry);
        const marker = readHibernatedWorkerMarker(metadata, this.options.machineId);
        if (!sameMarkerLifetime(previousMarker, marker)) {
            entry.waiter?.finish(false);
            entry.completedToken = undefined;
            entry.wakeRequestedToken = undefined;
            entry.exitedToken = undefined;
        }
        this.catchUp(sessionId, entry);
    }

    workerExited(sessionId: string, pid: number): void {
        const entry = this.entries.get(sessionId);
        const marker = entry && readHibernatedWorkerMarker(entry.metadata, this.options.machineId);
        if (!entry || !marker || marker.pid !== pid) return;
        entry.exitedToken = marker.token;
        if (entry.waiter?.pid === pid) entry.waiter.finish(true);
        if (entry.wakeRequestedToken === marker.token) {
            // An exit arriving after the handoff deadline still consumes the latched input event.
            void (entry.pending?.promise ?? Promise.resolve()).then(() => {
                if (entry.wakeRequestedToken === marker.token) this.wake(sessionId, entry, marker);
            });
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.socket?.removeAllListeners();
        this.socket?.disconnect();
        for (const controller of this.requests) controller.abort();
        this.requests.clear();
        for (const id of this.entries.keys()) this.forget(id);
    }

    private forget(sessionId: string): void {
        const entry = this.entries.get(sessionId);
        this.entries.delete(sessionId);
        entry?.waiter?.finish(false);
    }

    private current(sessionId: string, entry: Entry, marker: HibernatedWorkerMarker): boolean {
        if (this.disposed || this.entries.get(sessionId) !== entry) return false;
        const current = readHibernatedWorkerMarker(entry.metadata, this.options.machineId);
        return sameMarkerLifetime(current, marker);
    }

    private decryptValue(value: unknown, entry: Entry): unknown {
        if (typeof value !== 'string') return;
        try { return decrypt(entry.encryption.encryptionKey, entry.encryption.encryptionVariant, decodeBase64(value)); }
        catch { return; }
    }

    private hasUserInput(message: unknown, entry: Entry, marker: HibernatedWorkerMarker): boolean {
        const row = object(message); const content = object(row?.content);
        if (!row || !Number.isSafeInteger(row.seq) || (row.seq as number) <= marker.resumeAfterSeq || content?.t !== 'encrypted') return false;
        return object(this.decryptValue(content.c, entry))?.role === 'user';
    }

    private onUpdate(update: unknown): void {
        if (this.disposed) return;
        const body = object(object(update)?.body);
        if (!body) return;
        const id = body.t === 'update-session' ? body.id : body.sid;
        if (typeof id !== 'string') return;
        const entry = this.entries.get(id);
        if (!entry) return;
        if (body.t === 'delete-session') { this.forget(id); return; }
        if (body.t === 'update-session') {
            const envelope = object(body.metadata);
            if (!envelope || !Number.isSafeInteger(envelope.version) || (envelope.version as number) <= entry.version) return;
            const metadata = object(this.decryptValue(envelope.value, entry));
            if (metadata) this.track(id, { ...entry.encryption, metadataVersion: envelope.version as number }, metadata as Metadata);
        } else if (body.t === 'new-message') {
            const marker = readHibernatedWorkerMarker(entry.metadata, this.options.machineId);
            if (marker && this.hasUserInput(body.message, entry, marker)) this.wake(id, entry, marker);
        }
    }

    private catchUp(sessionId: string, entry: Entry): void {
        const marker = readHibernatedWorkerMarker(entry.metadata, this.options.machineId);
        if (!marker || !this.ready() || entry.completedToken === marker.token) return;
        const scan = `${this.connection}:${marker.token}`;
        if (entry.scannedConnection === scan) return;
        entry.scannedConnection = scan;
        const controller = new AbortController();
        this.requests.add(controller);
        void (async () => {
            let afterSeq = marker.resumeAfterSeq;
            // This consumes the finite backlog for this one event, never a timer or recurring query.
            while (this.current(sessionId, entry, marker) && !controller.signal.aborted) {
                const page = await this.fetchMessages(sessionId, afterSeq, controller.signal);
                if (!this.current(sessionId, entry, marker) || controller.signal.aborted || !Array.isArray(page.messages)) return;
                if (page.messages.some(message => this.hasUserInput(message, entry, marker))) {
                    this.wake(sessionId, entry, marker);
                    return;
                }
                const next = page.messages.reduce<number>((maximum, message) => {
                    const seq = object(message)?.seq;
                    return Number.isSafeInteger(seq) ? Math.max(maximum, seq as number) : maximum;
                }, afterSeq);
                if (!page.hasMore || next <= afterSeq) return;
                afterSeq = next;
            }
        })().catch(() => {
            if (!controller.signal.aborted) logger.debug('[HIBERNATION] Backlog wake check deferred until the next connection or input');
        }).finally(() => this.requests.delete(controller));
    }

    private waitForExit(sessionId: string, entry: Entry, marker: HibernatedWorkerMarker): Promise<boolean> {
        if (entry.exitedToken === marker.token) return Promise.resolve(true);
        return new Promise(resolve => {
            let settled = false;
            const finish = (exited: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(deadline);
                if (entry.waiter?.finish === finish) entry.waiter = undefined;
                resolve(exited);
            };
            const deadline = setTimeout(() => finish(false), this.options.waitForExitMs ?? 30_000);
            deadline.unref();
            entry.waiter = { token: marker.token, pid: marker.pid, finish };
            void (async () => {
                try {
                    const alive = await (this.options.isWorkerAlive ?? isWorkerLifetimeAlive)(marker.pid, marker.processIdentity);
                    if (settled) return;
                    if (!this.current(sessionId, entry, marker)) finish(false);
                    else if (!alive) finish(true);
                } catch { finish(false); }
            })();
            if (!this.current(sessionId, entry, marker)) finish(false);
        });
    }

    private wake(sessionId: string, entry: Entry, marker: HibernatedWorkerMarker): void {
        if (!this.current(sessionId, entry, marker)) return;
        entry.wakeRequestedToken = marker.token;
        if (entry.completedToken === marker.token || entry.pending?.token === marker.token) return;
        const pending = { token: marker.token, promise: Promise.resolve() };
        entry.pending = pending;
        let attempted = false;
        pending.promise = (async () => {
            if (!await this.waitForExit(sessionId, entry, marker) || !this.current(sessionId, entry, marker)) return;
            attempted = true;
            const result = await this.options.resume(sessionId, marker);
            if (result.type === 'success' && result.sessionId === sessionId && this.current(sessionId, entry, marker)) {
                entry.completedToken = marker.token;
            } else if (result.type !== 'success') {
                entry.wakeRequestedToken = undefined;
                logger.debug('[HIBERNATION] Worker wake deferred until the next connection or input');
            }
        })().catch(() => {
            if (attempted) entry.wakeRequestedToken = undefined;
            logger.debug('[HIBERNATION] Worker wake failed; original input remains on the relay');
        })
            .finally(() => { if (entry.pending === pending) entry.pending = undefined; });
    }
}
