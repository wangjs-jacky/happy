import { createServer, connect, type Socket } from 'node:net';
import { mkdir, lstat, chmod, writeFile, unlink, readdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { WorkerIdleLifecycle, type IdleSnapshot, type IdleRetirementReason } from './workerLifecycle';

const run = promisify(execFile);
export type WorkerProcessIdentity = { startedAt: string; commandDigest: string };
export function isWorkerProcessIdentity(value: unknown): value is WorkerProcessIdentity {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const identity = value as Partial<WorkerProcessIdentity>;
    return typeof identity.startedAt === 'string' && identity.startedAt.length <= 128
        && Number.isFinite(Date.parse(identity.startedAt)) && typeof identity.commandDigest === 'string'
        && /^[a-f0-9]{64}$/.test(identity.commandDigest);
}
export type WorkerIdentity = {
    protocol: 1; pid: number; sessionId: string; generation: string;
    startedAt: string; commandDigest: string; socketPath: string;
};
export type WorkerLifecycleSnapshot = WorkerIdentity & IdleSnapshot;
export const lifecycleDirectory = (happyHome: string) => join(happyHome, 'worker-lifecycle');

export async function readWorkerProcessIdentity(pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Worker lifetime cannot be verified');
    const { stdout } = await run('ps', ['-p', String(pid), '-o', 'lstart=,command='],
        { timeout: 3000, maxBuffer: 256 * 1024, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).catch(error => {
        // ps exits 1 with no output when this exact PID has no row. Tool,
        // permission, timeout and malformed-table failures are not absence.
        if (error.code === 1 && !String(error.stdout ?? '').trim() && !String(error.stderr ?? '').trim()) {
            throw Object.assign(new Error('Worker process is absent'), { code: 'ESRCH' });
        }
        throw error;
    });
    const match = /^\s*(\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+?)\s*$/.exec(stdout);
    if (!match) throw new Error('Worker lifetime cannot be verified');
    return { startedAt: match[1].replace(/\s+/g, ' '), commandDigest: createHash('sha256').update(match[2].trim()).digest('hex'), command: match[2].trim() };
}

/** Probe the recorded lifetime, not whichever unrelated process now owns the
 * numeric PID. Identity-aware checks never signal a process. */
export async function isWorkerLifetimeAlive(pid: number, processIdentity?: WorkerProcessIdentity): Promise<boolean> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Worker lifetime cannot be verified');
    if (processIdentity === undefined) {
        try { process.kill(pid, 0); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
    }
    if (!isWorkerProcessIdentity(processIdentity)) throw new Error('Invalid worker process identity');
    try {
        const actual = await readWorkerProcessIdentity(pid);
        return actual.startedAt === processIdentity.startedAt && actual.commandDigest === processIdentity.commandDigest;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
    }
}

async function clearStaleEndpoint(directory: string, identity: Awaited<ReturnType<typeof readWorkerProcessIdentity>>) {
    const socketPath = join(directory, `${process.pid}.sock`); const recordPath = join(directory, `${process.pid}.json`);
    const recordInfo = await lstat(recordPath).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    const socketInfo = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!recordInfo && !socketInfo) return;
    const exists = () => new Error('Worker lifecycle endpoint already exists or has a live listener');
    if (!recordInfo?.isFile() || recordInfo.isSymbolicLink() || recordInfo.uid !== process.getuid?.()
        || (recordInfo.mode & 0o077) || recordInfo.size > 8192
        || (socketInfo && (!socketInfo.isSocket() || socketInfo.uid !== recordInfo.uid || (socketInfo.mode & 0o077)))) throw exists();
    let old: WorkerIdentity; let bytes: string;
    try { bytes = await readFile(recordPath, 'utf8'); old = JSON.parse(bytes); } catch { throw exists(); }
    if (!old || old.protocol !== 1 || old.pid !== process.pid || old.socketPath !== socketPath
        || typeof old.generation !== 'string' || !old.generation || typeof old.startedAt !== 'string'
        || !Number.isFinite(Date.parse(old.startedAt)) || !/^[a-f0-9]{64}$/.test(old.commandDigest)
        || (old.startedAt === identity.startedAt && old.commandDigest === identity.commandDigest)) throw exists();
    // This PID is our live process, so a different recorded lifetime is stale.
    // A listener at the old name still belongs to a live owner and is preserved.
    if (socketInfo && await new Promise<boolean>(resolve => {
        const probe = connect(socketPath); let settled = false;
        const finish = (live: boolean) => { if (settled) return; settled = true; clearTimeout(timeout); probe.destroy(); resolve(live); };
        const timeout = setTimeout(() => finish(true), 1000);
        probe.once('connect', () => finish(true));
        probe.once('error', (error: NodeJS.ErrnoException) => finish(!['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '')));
    })) throw exists();
    const current = await lstat(recordPath);
    if (current.ino !== recordInfo.ino || current.uid !== recordInfo.uid || current.size !== recordInfo.size
        || await readFile(recordPath, 'utf8') !== bytes) throw exists();
    if (socketInfo) {
        const currentSocket = await lstat(socketPath).catch(() => null);
        if (!currentSocket || currentSocket.ino !== socketInfo.ino || currentSocket.uid !== socketInfo.uid || !currentSocket.isSocket()) throw exists();
        await unlink(socketPath);
    }
    await unlink(recordPath);
}

/** A private same-user endpoint. Unknown callers can request only an atomic idle check, never a kill. */
export async function createWorkerLifecycleSocket(options: {
    happyHome: string; sessionId: string; idleMs: number;
    retire: (reason: IdleRetirementReason) => Promise<boolean>;
    reevaluate?: () => void;
}) {
    const directory = lifecycleDirectory(options.happyHome);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new Error('Unsafe worker lifecycle directory');
    await chmod(directory, 0o700);
    const socketPath = join(directory, `${process.pid}.sock`);
    const recordPath = join(directory, `${process.pid}.json`);
    const processIdentity = await readWorkerProcessIdentity(process.pid);
    await clearStaleEndpoint(directory, processIdentity);
    const identity: WorkerIdentity = { protocol: 1, pid: process.pid, sessionId: options.sessionId,
        generation: randomUUID(), startedAt: processIdentity.startedAt, commandDigest: processIdentity.commandDigest, socketPath };
    const clients = new Set<Socket>();
    const send = (client: Socket, value: unknown) => { if (!client.destroyed) client.write(JSON.stringify(value) + '\n'); };
    const state = new WorkerIdleLifecycle({ idleMs: options.idleMs, retire: options.retire,
        changed: snapshot => { for (const client of clients) send(client, { ...identity, ...snapshot }); } });
    const snapshot = (): WorkerLifecycleSnapshot => ({ ...identity, ...state.snapshot() });
    const server = createServer(client => {
        clients.add(client); client.on('error', () => {}); client.on('close', () => clients.delete(client));
        send(client, snapshot());
        let buffer = '';
        client.on('data', chunk => {
            buffer += chunk.toString();
            if (buffer.length > 16_384) { client.destroy(); return; }
            for (;;) {
                const index = buffer.indexOf('\n'); if (index < 0) break;
                const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
                let request: Record<string, unknown>;
                try { request = JSON.parse(line); } catch { client.destroy(); return; }
                if (!request || typeof request !== 'object' || Array.isArray(request)) { client.destroy(); return; }
                if (request.protocol !== 1 || request.generation !== identity.generation) { client.destroy(); return; }
                if (request.action === 'inspect') send(client, snapshot());
                else if (request.action === 'reevaluate' && typeof request.requestId === 'string' && request.requestId.length <= 128) {
                    let accepted = false;
                    try { options.reevaluate?.(); accepted = Boolean(options.reevaluate); } catch { /* Keep the prior state. */ }
                    send(client, { protocol: 1, accepted, requestId: request.requestId });
                } else if (request.action === 'hibernate' && ['idle-timeout', 'idle-limit', 'orphan-guard'].includes(String(request.reason))
                    && Number.isSafeInteger(request.revision) && Number(request.revision) >= 0
                    && typeof request.requestId === 'string' && request.requestId.length <= 128) {
                    void state.request(request.revision as number, request.reason as IdleRetirementReason)
                        .then(accepted => send(client, { protocol: 1, accepted, requestId: request.requestId }));
                } else { client.destroy(); return; }
            }
        });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
    try {
        await chmod(socketPath, 0o600);
        await writeFile(recordPath, JSON.stringify(identity), { mode: 0o600, flag: 'wx' });
    } catch (error) {
        state.dispose(); for (const client of clients) client.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
        throw error;
    }
    let disposed = false;
    return {
        identity, state, snapshot,
        async dispose() {
            if (disposed) return; disposed = true;
            state.dispose(); for (const client of clients) client.destroy();
            await new Promise<void>(resolve => server.close(() => resolve()));
            // net.Server removes its own socket name. Never unlink a replacement
            // socket/record that appeared after this listener closed.
            try {
                const current = JSON.parse(await readFile(recordPath, 'utf8'));
                if (current?.generation === identity.generation) await unlink(recordPath);
            } catch { /* Unknown replacements are retained. */ }
        },
    };
}

export async function readWorkerRecords(happyHome: string): Promise<WorkerIdentity[]> {
    const directory = lifecycleDirectory(happyHome);
    const info = await lstat(directory).catch(() => null);
    if (!info || !info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) return [];
    const records: WorkerIdentity[] = [];
    for (const name of await readdir(directory)) {
        if (!/^\d+\.json$/.test(name)) continue;
        const path = join(directory, name); const stat = await lstat(path).catch(() => null);
        if (!stat?.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 8192) continue;
        try {
            const record = JSON.parse(await readFile(path, 'utf8')) as WorkerIdentity;
            if (record.protocol !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 0
                || record.pid.toString() + '.json' !== name || record.socketPath !== join(directory, `${record.pid}.sock`)
                || typeof record.sessionId !== 'string' || typeof record.generation !== 'string'
                || typeof record.startedAt !== 'string' || !/^[a-f0-9]{64}$/.test(record.commandDigest)) continue;
            records.push(record);
        } catch { /* Incomplete publication and unrecognized files are preserved. */ }
    }
    return records;
}

export function connectWorkerLifecycle(record: WorkerIdentity, onState: (snapshot: WorkerLifecycleSnapshot) => void,
    onClosed: () => void) {
    const client = connect(record.socketPath);
    let buffer = ''; const pending = new Map<string, (accepted: boolean) => void>();
    client.on('error', () => {});
    client.on('close', () => { for (const resolve of pending.values()) resolve(false); pending.clear(); onClosed(); });
    client.on('data', chunk => {
        buffer += chunk.toString(); if (buffer.length > 65_536) { client.destroy(); return; }
        for (;;) {
            const end = buffer.indexOf('\n'); if (end < 0) break;
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            let value: WorkerLifecycleSnapshot & { requestId?: string; accepted?: boolean };
            try { value = JSON.parse(line); } catch { client.destroy(); return; }
            if (!value || typeof value !== 'object' || Array.isArray(value)) { client.destroy(); return; }
            if (value.requestId) {
                if (value.protocol !== 1 || typeof value.requestId !== 'string' || typeof value.accepted !== 'boolean') { client.destroy(); return; }
                pending.get(value.requestId)?.(value.accepted === true); pending.delete(value.requestId); continue;
            }
            if (value.protocol !== 1 || value.generation !== record.generation || value.pid !== record.pid
                || value.sessionId !== record.sessionId || value.startedAt !== record.startedAt || value.commandDigest !== record.commandDigest
                || !['idle', 'busy', 'hibernating'].includes(value.phase) || !Number.isSafeInteger(value.revision)
                || (value.phase === 'idle' && !Number.isFinite(value.idleSince))) { client.destroy(); return; }
            onState(value);
        }
    });
    const request = (value: Record<string, unknown>): Promise<boolean> => {
        if (client.destroyed) return Promise.resolve(false);
        return new Promise(resolve => {
            const requestId = randomUUID();
            const timeout = setTimeout(() => { pending.delete(requestId); resolve(false); }, 15_000);
            pending.set(requestId, accepted => { clearTimeout(timeout); resolve(accepted); });
            client.write(JSON.stringify({ ...value, protocol: 1, generation: record.generation, requestId }) + '\n');
        });
    };
    return {
        retire(snapshot: WorkerLifecycleSnapshot, reason: IdleRetirementReason): Promise<boolean> {
            return request({ action: 'hibernate', revision: snapshot.revision, reason });
        },
        reevaluate(): Promise<boolean> { return request({ action: 'reevaluate' }); },
        dispose() { client.destroy(); },
    };
}
