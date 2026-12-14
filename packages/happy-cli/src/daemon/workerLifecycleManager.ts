import { watch, type FSWatcher } from 'node:fs';
import { mkdir, lstat } from 'node:fs/promises';
import { lifecycleDirectory, readWorkerRecords, readWorkerProcessIdentity, connectWorkerLifecycle,
    type WorkerIdentity, type WorkerLifecycleSnapshot } from './workerLifecycleSocket';
import { selectIdleWorkers } from './workerLifecycle';

type LifecycleConnection = { record: WorkerIdentity; socket?: ReturnType<typeof connectWorkerLifecycle>;
    state?: WorkerLifecycleSnapshot; evaluatedEpoch: number };
type ManagerDependencies = {
    records: typeof readWorkerRecords;
    identity: typeof readWorkerProcessIdentity;
    connect: typeof connectWorkerLifecycle;
    watch: (path: string, changed: () => void) => Pick<FSWatcher, 'on' | 'close'>;
};

/** One startup discovery + filesystem/socket events; no resource/status scan interval. */
export class WorkerLifecycleManager {
    private watcher?: Pick<FSWatcher, 'on' | 'close'>;
    private connections = new Map<number, LifecycleConnection>();
    private pending = new Set<string>();
    private closedGenerations = new Map<number, string>();
    private wakeEpoch = 0;
    private readonly dependencies: ManagerDependencies;
    private discovering?: Promise<void>;
    private discoveryAgain = false;
    private disposed = false;
    constructor(private readonly options: {
        happyHome: string; idleLimit: number;
        wakeReady: () => boolean;
        owns: (record: WorkerIdentity) => boolean;
        observed: (snapshot: WorkerLifecycleSnapshot) => void;
        disconnected: (record: WorkerIdentity) => void;
    }, dependencies: Partial<ManagerDependencies> = {}) {
        this.dependencies = { records: readWorkerRecords, identity: readWorkerProcessIdentity,
            connect: connectWorkerLifecycle, watch: (path, changed) => watch(path, { persistent: false }, changed), ...dependencies };
    }

    async start() {
        await mkdir(lifecycleDirectory(this.options.happyHome), { recursive: true, mode: 0o700 });
        const info = await lstat(lifecycleDirectory(this.options.happyHome));
        if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('Unsafe worker lifecycle directory');
        this.watcher = this.dependencies.watch(lifecycleDirectory(this.options.happyHome), () => {
            void this.discover().catch(() => {});
        });
        this.watcher.on('error', () => { this.watcher?.close(); });
        await this.discover();
    }

    discover(): Promise<void> {
        if (this.disposed) return Promise.resolve();
        this.discoveryAgain = true;
        if (this.discovering) return this.discovering;
        this.discovering = (async () => {
            do { this.discoveryAgain = false; await this.discoverOnce(); }
            while (this.discoveryAgain && !this.disposed);
        })().finally(() => {
            this.discovering = undefined;
            // A publication arriving as the previous scan settles still gets
            // one event-triggered follow-up; failed connections never retry.
            if (this.discoveryAgain && !this.disposed) void this.discover().catch(() => {});
        });
        return this.discovering;
    }

    private async discoverOnce() {
        for (const record of await this.dependencies.records(this.options.happyHome)) {
            if (this.disposed || this.connections.get(record.pid)?.record.generation === record.generation
                || this.closedGenerations.get(record.pid) === record.generation || !this.options.owns(record)) continue;
            const actual = await this.dependencies.identity(record.pid).catch(() => null);
            if (this.disposed || !actual || actual.startedAt !== record.startedAt || actual.commandDigest !== record.commandDigest
                || !/(?:\/codexWorkerEntry\.(?:mjs|cjs)|\/index\.(?:mjs|cjs))\s+(?:codex|acp\s+antigravity)(?:\s|$)/.test(actual.command)) continue;
            const previous = this.connections.get(record.pid);
            const entry: LifecycleConnection = { record, evaluatedEpoch: -1 };
            this.connections.set(record.pid, entry);
            previous?.socket?.dispose();
            const socket = this.dependencies.connect(record, state => {
                const entry = this.connections.get(record.pid);
                if (!entry || entry.record.generation !== record.generation || this.disposed) return;
                entry.state = state;
                this.options.observed(state);
                this.reconcile();
            }, () => {
                if (this.connections.get(record.pid)?.record.generation !== record.generation) return;
                this.connections.delete(record.pid);
                this.closedGenerations.set(record.pid, record.generation);
                if (!this.disposed) this.options.disconnected(record);
            });
            if (this.connections.get(record.pid) !== entry) { socket.dispose(); continue; }
            entry.socket = socket;
            if (this.options.wakeReady()) void this.reevaluate(entry);
        }
    }

    private async reevaluate(entry: LifecycleConnection) {
        if (!entry.socket || entry.evaluatedEpoch === this.wakeEpoch || this.disposed || !this.options.wakeReady()) return;
        entry.evaluatedEpoch = this.wakeEpoch;
        await entry.socket.reevaluate().catch(() => false);
        this.reconcile();
    }

    /** One notification from a newly connected wake broker, never a retry timer. */
    async wakeAvailable(): Promise<void> {
        if (this.disposed || !this.options.wakeReady()) return;
        this.wakeEpoch++;
        await Promise.all([...this.connections.values()].map(entry => this.reevaluate(entry)));
        this.reconcile();
    }

    reconcile() {
        if (this.disposed || !this.options.wakeReady()) return;
        const states = [...this.connections.values()].filter(entry => !!entry.socket && this.options.owns(entry.record))
            .map(entry => entry.state).filter((state): state is WorkerLifecycleSnapshot => !!state);
        for (const state of selectIdleWorkers(states, this.options.idleLimit)) {
            if (this.pending.has(state.generation)) continue;
            this.pending.add(state.generation);
            void this.connections.get(state.pid)!.socket!.retire(state, 'idle-limit')
                .catch(() => false).finally(() => this.pending.delete(state.generation));
        }
    }

    async retireOrphan(input: { protocol: number; sessionId: string; pid: number; startedAt: string; commandDigest: string; quietSince: number; observedAt: number }) {
        await this.discover();
        const entry = this.connections.get(input.pid); const state = entry?.state;
        if (!this.options.wakeReady() || input.protocol !== 1 || !state || !entry?.socket || !this.options.owns(entry.record)
            || state.sessionId !== input.sessionId || state.startedAt !== input.startedAt || state.commandDigest !== input.commandDigest
            || state.phase !== 'idle' || !state.idleSince || Date.now() - state.idleSince < 24 * 60 * 60 * 1000
            || !Number.isFinite(input.quietSince) || Date.now() - input.quietSince < 24 * 60 * 60 * 1000
            || !Number.isFinite(input.observedAt) || Math.abs(Date.now() - input.observedAt) > 60_000) return false;
        const actual = await this.dependencies.identity(input.pid).catch(() => null);
        if (!actual || actual.startedAt !== state.startedAt || actual.commandDigest !== state.commandDigest
            || !this.options.owns(entry.record)) return false;
        return entry.socket.retire(state, 'orphan-guard');
    }

    dispose() {
        this.disposed = true; this.watcher?.close();
        for (const entry of this.connections.values()) entry.socket?.dispose();
        this.connections.clear();
    }
}
