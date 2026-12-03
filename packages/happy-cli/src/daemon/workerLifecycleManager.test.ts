import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { WorkerLifecycleManager } from './workerLifecycleManager';
import { WorkerIdleLifecycle } from './workerLifecycle';
import type { WorkerIdentity, WorkerLifecycleSnapshot } from './workerLifecycleSocket';

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });
const record = (pid = 101): WorkerIdentity => ({ protocol: 1, pid, sessionId: `session-${pid}`, generation: randomUUID(),
    startedAt: 'Mon Nov 30 12:00:00 2026', commandDigest: '1'.repeat(64), socketPath: `/private/${pid}.sock` });
const idle = (identity: WorkerIdentity, idleSince = 1, revision = 1): WorkerLifecycleSnapshot => ({ ...identity, phase: 'idle', idleSince, revision });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function fixture(extra: Record<string, unknown> = {}) {
    const happyHome = await mkdtemp('/tmp/pwm-'); cleanup.push(() => rm(happyHome, { recursive: true, force: true }));
    const records = [record()]; let ready = false; let owned = true; let change!: () => void; let attached!: () => void;
    const watchReady = new Promise<void>(resolve => { attached = resolve; });
    const sockets: Array<{ record: WorkerIdentity; state(value: WorkerLifecycleSnapshot): void; close(): void; retire: ReturnType<typeof vi.fn>; reevaluate: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = [];
    const observed = vi.fn(); const disconnected = vi.fn();
    const dependencies = {
        records: vi.fn(async () => [...records]),
        identity: vi.fn(async () => ({ startedAt: records[0]?.startedAt, commandDigest: records[0]?.commandDigest,
            command: '/node /release/dist/codexWorkerEntry.mjs codex --started-by daemon' })),
        watch: vi.fn((_path: string, callback: () => void) => { change = callback; attached(); return { on: vi.fn(), close: vi.fn() }; }),
        connect: vi.fn((identity: WorkerIdentity, state: (value: WorkerLifecycleSnapshot) => void, closed: () => void) => {
            const socket = { record: identity, state, close: closed, retire: vi.fn(async () => false), reevaluate: vi.fn(async () => true), dispose: vi.fn(() => closed()) };
            sockets.push(socket); return socket;
        }),
        ...extra,
    };
    const manager = new WorkerLifecycleManager({ happyHome, idleLimit: 1, wakeReady: () => ready,
        owns: () => owned, observed, disconnected }, dependencies as never);
    cleanup.push(() => manager.dispose());
    return { manager, records, sockets, dependencies, observed, disconnected, watchReady,
        change: () => change(), ready: (value = true) => { ready = value; }, owned: (value: boolean) => { owned = value; } };
}

describe('event-driven worker discovery', () => {
    it('adopts only current owned process lifetimes and performs no interval discovery', async () => {
        const f = await fixture(); await f.manager.start();
        expect(f.sockets).toHaveLength(1);
        expect(f.dependencies.records).toHaveBeenCalledTimes(1);
        await flush(); expect(f.dependencies.records).toHaveBeenCalledTimes(1);
        f.sockets[0].state(idle(f.records[0])); expect(f.observed).toHaveBeenCalledTimes(1);
    });

    it('retains an initial socket snapshot delivered immediately during adoption', async () => {
        const retire = vi.fn(async () => false); const reevaluate = vi.fn(async () => true);
        const f = await fixture({ connect: vi.fn((identity: WorkerIdentity, observed: (value: WorkerLifecycleSnapshot) => void) => {
            observed(idle(identity)); return { retire, reevaluate, dispose: vi.fn() };
        }) });
        await f.manager.start(); expect(f.observed).toHaveBeenCalledTimes(1);
    });

    it('preserves digest mismatches, nonworkers and revoked ownership', async () => {
        for (const actual of [{ commandDigest: '2'.repeat(64), command: '/node /release/dist/codexWorkerEntry.mjs codex' },
            { commandDigest: '1'.repeat(64), command: '/node unrelated-service' }]) {
            const f = await fixture({ identity: vi.fn(async () => ({ startedAt: 'Mon Nov 30 12:00:00 2026', ...actual })) });
            await f.manager.start(); expect(f.sockets).toHaveLength(0);
        }
        const f = await fixture(); f.owned(false); await f.manager.start(); expect(f.sockets).toHaveLength(0);
    });

    it('drains publication events and explicit discoveries arriving during an incomplete scan', async () => {
        let publish!: (value: WorkerIdentity[]) => void;
        const first = new Promise<WorkerIdentity[]>(resolve => { publish = resolve; });
        let scans = 0; const published = record();
        const f = await fixture({ records: vi.fn(async () => ++scans === 1 ? first : [published]) });
        f.records[0] = published;
        const start = f.manager.start(); await f.watchReady;
        // A guard/registration action can arrive before the fs event for rename.
        const second = f.manager.discover(); publish([]); await Promise.all([start, second]);
        expect(f.dependencies.records).toHaveBeenCalledTimes(2); expect(f.sockets).toHaveLength(1);
    });

    it('reacts to a filesystem publication event with exactly one follow-up scan', async () => {
        const f = await fixture(); await f.manager.start();
        f.change(); await flush();
        expect(f.dependencies.records).toHaveBeenCalledTimes(2); expect(f.sockets).toHaveLength(1);
    });

    it('replaces a verified generation even if its old close event arrives after publication', async () => {
        const f = await fixture(); await f.manager.start(); const old = f.sockets[0];
        f.records[0] = { ...f.records[0], generation: randomUUID(), sessionId: 'replacement', commandDigest: '3'.repeat(64) };
        f.change(); await f.manager.discover();
        expect(f.sockets).toHaveLength(2);
        old.close(); f.sockets[1].state(idle(f.records[0]));
        expect(f.observed).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'replacement' }));
    });

    it('does not reconnect a closed generation in a retry loop and accepts a later publication', async () => {
        const f = await fixture(); await f.manager.start();
        f.sockets[0].close(); await flush();
        expect(f.dependencies.connect).toHaveBeenCalledTimes(1);
        f.change(); await f.manager.discover(); expect(f.dependencies.connect).toHaveBeenCalledTimes(1);
        f.records[0] = { ...f.records[0], generation: randomUUID() };
        f.change(); await f.manager.discover(); expect(f.dependencies.connect).toHaveBeenCalledTimes(2);
    });
});

describe('worker-owned retirement and wake readiness', () => {
    it('reevaluates each connection once per explicit broker-ready event before final reconciliation', async () => {
        const f = await fixture(); await f.manager.start(); const socket = f.sockets[0];
        f.ready(); await f.manager.wakeAvailable();
        expect(socket.reevaluate).toHaveBeenCalledTimes(1);
        f.manager.reconcile(); f.manager.reconcile(); expect(socket.reevaluate).toHaveBeenCalledTimes(1);
        await f.manager.wakeAvailable(); expect(socket.reevaluate).toHaveBeenCalledTimes(2);
    });

    it('reevaluates a newly discovered worker when the wake broker was already ready', async () => {
        const f = await fixture(); f.ready(); await f.manager.start(); await flush();
        expect(f.sockets[0].reevaluate).toHaveBeenCalledTimes(1);
    });

    it('does not retire while wake is unavailable or after ownership is revoked', async () => {
        const f = await fixture(); f.records.push(record(102)); await f.manager.start();
        f.sockets[0].state(idle(f.records[0])); f.sockets[1].state(idle(f.records[1], 2));
        expect(f.sockets[0].retire).not.toHaveBeenCalled();
        f.ready(); f.owned(false); f.manager.reconcile();
        expect(f.sockets[0].retire).not.toHaveBeenCalled();
    });

    it('passes the observed revision to the worker so an intervening busy state rejects stale LRU retirement', async () => {
        const f = await fixture(); f.records.push(record(102)); f.ready(); await f.manager.start();
        const nativeRetire = vi.fn(async () => true); const local = new WorkerIdleLifecycle({ idleMs: 0, retire: nativeRetire });
        local.update(true); const selected = { ...f.records[0], ...local.snapshot() }; local.update(false);
        f.sockets[0].retire.mockImplementation(snapshot => local.request(snapshot.revision, 'idle-limit'));
        f.sockets[0].state(selected); f.sockets[1].state(idle(f.records[1], Date.now() + 1)); await flush();
        expect(f.sockets[0].retire).toHaveBeenCalledWith(selected, 'idle-limit');
        expect(nativeRetire).not.toHaveBeenCalled(); local.dispose();
    });

    it('orphan requests require current identity and 24-hour idle evidence', async () => {
        const f = await fixture(); f.ready(); await f.manager.start();
        f.sockets[0].state(idle(f.records[0], Date.now() - 25 * 60 * 60 * 1000));
        const input = { protocol: 1, sessionId: f.records[0].sessionId, pid: f.records[0].pid,
            startedAt: f.records[0].startedAt, commandDigest: f.records[0].commandDigest, quietSince: 1, observedAt: Date.now() };
        f.sockets[0].retire.mockResolvedValue(true);
        expect(await f.manager.retireOrphan(input)).toBe(true);
        expect(f.sockets[0].retire).toHaveBeenLastCalledWith(expect.objectContaining({ pid: 101 }), 'orphan-guard');
        f.dependencies.identity.mockResolvedValue({ startedAt: input.startedAt, commandDigest: '9'.repeat(64), command: 'foreign' });
        expect(await f.manager.retireOrphan(input)).toBe(false);
        f.sockets[0].state(idle(f.records[0], Date.now()));
        expect(await f.manager.retireOrphan(input)).toBe(false);
    });
});
