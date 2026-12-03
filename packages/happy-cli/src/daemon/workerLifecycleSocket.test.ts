import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile, readFile, lstat, chmod, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createWorkerLifecycleSocket, connectWorkerLifecycle, lifecycleDirectory, readWorkerProcessIdentity, readWorkerRecords,
    isWorkerLifetimeAlive, type WorkerIdentity, type WorkerLifecycleSnapshot } from './workerLifecycleSocket';

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });
async function home() { const path = await mkdtemp('/tmp/pwl-'); cleanup.push(() => rm(path, { recursive: true, force: true })); return path; }
async function waitClosed(client: Socket) {
    if (client.destroyed) return;
    let timeout!: ReturnType<typeof setTimeout>;
    try { await Promise.race([once(client, 'close'), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('socket did not close')), 1000); })]); }
    finally { clearTimeout(timeout); }
}
async function endpoint(extra: Record<string, unknown> = {}) {
    const happyHome = await home(); const retire = vi.fn(async () => true);
    const worker = await createWorkerLifecycleSocket({ happyHome, sessionId: 'session-one', idleMs: 0, retire, ...extra });
    cleanup.push(() => worker.dispose());
    return { happyHome, worker, retire };
}
async function raw(path: string) {
    const client = connect(path); client.on('error', () => {}); cleanup.push(() => { client.destroy(); });
    await once(client, 'connect'); client.resume(); return client;
}

describe('durable worker process lifetime', () => {
    it('recognizes PID reuse without signalling the unrelated live process', async () => {
        const actual = await readWorkerProcessIdentity(process.pid);
        const signal = vi.spyOn(process, 'kill');
        try {
            await expect(isWorkerLifetimeAlive(process.pid, actual)).resolves.toBe(true);
            await expect(isWorkerLifetimeAlive(process.pid, { ...actual, commandDigest: '0'.repeat(64) })).resolves.toBe(false);
            await expect(isWorkerLifetimeAlive(process.pid, { ...actual, startedAt: 'Mon Nov 30 00:00:00 2026' })).resolves.toBe(false);
            expect(signal).not.toHaveBeenCalled();
        } finally { signal.mockRestore(); }
    });

    it('reports a confirmed missing process while preserving the legacy no-identity probe', async () => {
        const actual = await readWorkerProcessIdentity(process.pid);
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
        await once(child, 'exit');
        await expect(isWorkerLifetimeAlive(child.pid!, actual)).resolves.toBe(false);
        await expect(isWorkerLifetimeAlive(process.pid)).resolves.toBe(true);
        await expect(isWorkerLifetimeAlive(child.pid!)).resolves.toBe(false);
    });

    it('fails closed when the process table cannot be read', async () => {
        const actual = await readWorkerProcessIdentity(process.pid);
        const directory = await home();
        await writeFile(join(directory, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
        const originalPath = process.env.PATH;
        process.env.PATH = directory;
        try {
            await expect(isWorkerLifetimeAlive(process.pid, actual)).rejects.toThrow();
        } finally {
            if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
        }
    });
});

describe('private worker lifecycle socket', () => {
    it('publishes a private record bound to the actual process lifetime and initial snapshot', async () => {
        const { worker, happyHome } = await endpoint();
        const records = await readWorkerRecords(happyHome);
        expect(records).toEqual([worker.identity]);
        const actual = await readWorkerProcessIdentity(process.pid);
        expect(worker.identity.startedAt).toBe(actual.startedAt);
        expect(worker.identity.commandDigest).toBe(actual.commandDigest);
        expect((await lstat(lifecycleDirectory(happyHome))).mode & 0o777).toBe(0o700);
        expect((await lstat(worker.identity.socketPath)).mode & 0o777).toBe(0o600);
        expect((await lstat(join(lifecycleDirectory(happyHome), `${process.pid}.json`))).mode & 0o777).toBe(0o600);
        let received!: (value: WorkerLifecycleSnapshot) => void;
        const ready = new Promise<WorkerLifecycleSnapshot>(resolve => { received = resolve; });
        const client = connectWorkerLifecycle(worker.identity, value => received(value), () => {});
        cleanup.push(() => client.dispose());
        expect((await ready).phase).toBe('busy');
    });

    it.each(['null\n', '[]\n', '{malformed}\n', 'x'.repeat(16_385)])('closes malformed or oversized command input without retirement', async input => {
        const { worker, retire } = await endpoint();
        const client = await raw(worker.identity.socketPath); const closed = waitClosed(client);
        client.write(input); await closed;
        expect(retire).not.toHaveBeenCalled();
    });

    it('rejects wrong generations and noninteger retirement revisions', async () => {
        const { worker, retire } = await endpoint(); worker.state.update(true);
        for (const request of [
            { generation: randomUUID(), revision: worker.state.snapshot().revision },
            { generation: worker.identity.generation, revision: String(worker.state.snapshot().revision) },
        ]) {
            const client = await raw(worker.identity.socketPath); const closed = waitClosed(client);
            client.write(JSON.stringify({ protocol: 1, action: 'hibernate', reason: 'idle-limit', requestId: randomUUID(), ...request }) + '\n');
            await closed;
        }
        expect(retire).not.toHaveBeenCalled();
    });

    it('rechecks stale LRU revisions at the worker and retires only a current idle revision', async () => {
        const { worker, retire } = await endpoint();
        let last!: WorkerLifecycleSnapshot; let ready!: () => void;
        const connected = new Promise<void>(resolve => { ready = resolve; });
        const client = connectWorkerLifecycle(worker.identity, value => { last = value; ready(); }, () => {});
        cleanup.push(() => client.dispose()); await connected;
        worker.state.update(true); const stale = worker.snapshot();
        worker.state.update(false);
        expect(await client.retire(stale, 'idle-limit')).toBe(false);
        expect(retire).not.toHaveBeenCalled();
        worker.state.update(true);
        expect(await client.retire(worker.snapshot(), 'idle-limit')).toBe(true);
        expect(retire).toHaveBeenCalledTimes(1);
    });

    it('reevaluates eligibility after a failed timeout handoff and delivers updated state before its acknowledgement', async () => {
        let worker!: Awaited<ReturnType<typeof createWorkerLifecycleSocket>>;
        let calls = 0;
        ({ worker } = await endpoint({ reevaluate: () => { calls++; worker.state.update(true); }, retire: async () => false }));
        worker.state.update(true);
        await worker.state.request(worker.snapshot().revision, 'idle-timeout');
        expect(worker.snapshot().phase).toBe('busy');
        let last!: WorkerLifecycleSnapshot; let ready!: () => void;
        const connected = new Promise<void>(resolve => { ready = resolve; });
        const client = connectWorkerLifecycle(worker.identity, value => { last = value; ready(); }, () => {});
        cleanup.push(() => client.dispose()); await connected;
        expect(await client.reevaluate()).toBe(true);
        expect(calls).toBe(1); expect(last.phase).toBe('idle');
    });

    it('preserves an endpoint with a live listener even when the record claims a different generation', async () => {
        const { worker, happyHome } = await endpoint();
        const path = join(lifecycleDirectory(happyHome), `${process.pid}.json`);
        await writeFile(path, JSON.stringify({ ...worker.identity, startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: '0'.repeat(64) }), { mode: 0o600 });
        await expect(createWorkerLifecycleSocket({ happyHome, sessionId: 'new-session', idleMs: 0, retire: async () => true })).rejects.toThrow(/live|exists/);
        expect((await lstat(worker.identity.socketPath)).isSocket()).toBe(true);
    });

    it('removes only a same-user stale record without a listener when this PID now has a different lifetime', async () => {
        const happyHome = await home(); const directory = lifecycleDirectory(happyHome); await mkdir(directory, { mode: 0o700 });
        const old: WorkerIdentity = { protocol: 1, pid: process.pid, sessionId: 'old-session', generation: randomUUID(),
            startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: '0'.repeat(64), socketPath: join(directory, `${process.pid}.sock`) };
        await writeFile(join(directory, `${process.pid}.json`), JSON.stringify(old), { mode: 0o600 });
        const worker = await createWorkerLifecycleSocket({ happyHome, sessionId: 'new-session', idleMs: 0, retire: async () => true });
        cleanup.push(() => worker.dispose());
        expect((await readWorkerRecords(happyHome))[0].sessionId).toBe('new-session');
    });

    it('retains an already published record for this exact live lifetime', async () => {
        const happyHome = await home(); const directory = lifecycleDirectory(happyHome); await mkdir(directory, { mode: 0o700 });
        const actual = await readWorkerProcessIdentity(process.pid);
        const record: WorkerIdentity = { protocol: 1, pid: process.pid, sessionId: 'same-lifetime', generation: randomUUID(),
            startedAt: actual.startedAt, commandDigest: actual.commandDigest, socketPath: join(directory, `${process.pid}.sock`) };
        const path = join(directory, `${process.pid}.json`); await writeFile(path, JSON.stringify(record), { mode: 0o600 });
        await expect(createWorkerLifecycleSocket({ happyHome, sessionId: 'new-session', idleMs: 0, retire: async () => true })).rejects.toThrow(/exists/);
        expect(JSON.parse(await readFile(path, 'utf8')).generation).toBe(record.generation);
    });

    it('reclaims a verified stale socket inode after its listener has ended, without signalling a process', async () => {
        const happyHome = await home(); const directory = lifecycleDirectory(happyHome); await mkdir(directory, { mode: 0o700 });
        const socketPath = join(directory, `${process.pid}.sock`); const temporaryPath = join(directory, 'abandoned.sock');
        const server = createServer();
        await new Promise<void>(resolve => server.listen(temporaryPath, resolve));
        await chmod(temporaryPath, 0o600); await rename(temporaryPath, socketPath);
        await new Promise<void>(resolve => server.close(() => resolve()));
        expect((await lstat(socketPath)).isSocket()).toBe(true);
        await writeFile(join(directory, `${process.pid}.json`), JSON.stringify({ protocol: 1, pid: process.pid,
            sessionId: 'old-session', generation: randomUUID(), startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: '0'.repeat(64), socketPath }), { mode: 0o600 });
        const worker = await createWorkerLifecycleSocket({ happyHome, sessionId: 'new-session', idleMs: 0, retire: async () => true });
        cleanup.push(() => worker.dispose());
        expect((await readWorkerRecords(happyHome))[0].sessionId).toBe('new-session');
    });

    it('ignores malformed, oversized, path-spoofed, and publicly readable records', async () => {
        const { worker, happyHome } = await endpoint(); const directory = lifecycleDirectory(happyHome);
        for (const [name, content, mode] of [
            ['1.json', 'null', 0o600], ['2.json', '[]', 0o600], ['3.json', 'x'.repeat(8193), 0o600],
            ['4.json', JSON.stringify({ ...worker.identity, pid: 4, socketPath: '/tmp/foreign.sock' }), 0o600],
            ['5.json', JSON.stringify({ ...worker.identity, pid: 5, socketPath: join(directory, '5.sock') }), 0o644],
        ] as const) await writeFile(join(directory, name), content, { mode });
        expect(await readWorkerRecords(happyHome)).toEqual([worker.identity]);
        await chmod(directory, 0o755);
        expect(await readWorkerRecords(happyHome)).toEqual([]);
    });

    it('disconnects a mismatched snapshot rather than publishing unverified identity', async () => {
        const happyHome = await home(); const socketPath = join(happyHome, 'spoof.sock');
        const record: WorkerIdentity = { protocol: 1, pid: 999999, sessionId: 'expected', generation: randomUUID(),
            startedAt: 'Mon Nov 30 12:00:00 2026', commandDigest: '0'.repeat(64), socketPath };
        const server = createServer(client => client.end(JSON.stringify({ ...record, sessionId: 'foreign', phase: 'idle', revision: 1, idleSince: 1 }) + '\n'));
        await new Promise<void>(resolve => server.listen(socketPath, resolve));
        cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
        const observed = vi.fn(); let closed!: () => void;
        const finished = new Promise<void>(resolve => { closed = resolve; });
        const client = connectWorkerLifecycle(record, observed, closed); cleanup.push(() => client.dispose());
        await finished; expect(observed).not.toHaveBeenCalled();
    });

    it('does not accept retirement acknowledgements from a different protocol', async () => {
        const happyHome = await home(); const socketPath = join(happyHome, 'ack.sock');
        const record: WorkerIdentity = { protocol: 1, pid: 999999, sessionId: 'expected', generation: randomUUID(),
            startedAt: 'Mon Nov 30 12:00:00 2026', commandDigest: '0'.repeat(64), socketPath };
        const initial = { ...record, phase: 'idle' as const, revision: 1, idleSince: 1 };
        const server = createServer(client => {
            client.write(JSON.stringify(initial) + '\n');
            client.on('data', bytes => {
                const request = JSON.parse(bytes.toString().trim());
                client.write(JSON.stringify({ protocol: 2, requestId: request.requestId, accepted: true }) + '\n');
            });
        });
        await new Promise<void>(resolve => server.listen(socketPath, resolve));
        cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
        let received!: () => void; const ready = new Promise<void>(resolve => { received = resolve; });
        const client = connectWorkerLifecycle(record, () => received(), () => {}); cleanup.push(() => client.dispose()); await ready;
        expect(await client.retire(initial, 'idle-limit')).toBe(false);
    });
});
