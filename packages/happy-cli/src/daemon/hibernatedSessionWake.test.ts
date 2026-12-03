import { EventEmitter } from 'node:events';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { encrypt, encodeBase64 } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { HibernatedSessionWake, readHibernatedWorkerMarker, type HibernatedWorkerMarker } from './hibernatedSessionWake';
import { readWorkerProcessIdentity, type WorkerProcessIdentity } from './workerLifecycleSocket';

class FakeSocket extends EventEmitter {
    connected = false;
    appStates: unknown[] = [];
    constructor() { super(); this.on('app-state', state => this.appStates.push(state)); }
    connect() { this.connected = true; this.emit('connect'); return this; }
    disconnect() { this.connected = false; this.emit('disconnect'); return this; }
}
const key = new Uint8Array(32).fill(7);
const encryption = { encryptionKey: key, encryptionVariant: 'legacy' as const, metadataVersion: 1 };
const marker = (token = 'sleep-1', pid = 123) => ({ state: 'hibernating' as const, token, pid, since: 1,
    reason: 'idle-timeout' as const, resumeAfterSeq: 9 });
const metadata = (sleep = marker()) => ({ machineId: 'machine', flavor: 'codex', path: '/project', host: 'mac',
    hostPid: sleep.pid, codexThreadId: 'thread', workerLifecycle: sleep }) as Metadata;
const user = (seq = 10, role = 'user') => ({ seq, content: { t: 'encrypted', c: encodeBase64(encrypt(key, 'legacy', { role, content: { type: 'text', text: 'private' } })) } });
const emitMessage = (socket: FakeSocket, sid = 'session', seq = 10, role = 'user') => socket.emit('update', { body: { t: 'new-message', sid, message: user(seq, role) } });
const resources: HibernatedSessionWake[] = [];
afterEach(() => { for (const resource of resources.splice(0)) resource.dispose(); });

function fixture(options: { alive?: boolean; messages?: unknown[]; resume?: () => Promise<any>;
    isWorkerAlive?: (pid: number, identity?: WorkerProcessIdentity) => boolean | Promise<boolean> } = {}) {
    const socket = new FakeSocket();
    const fetchMessages = vi.fn(async () => ({ messages: options.messages ?? [], hasMore: false }));
    const resume = vi.fn(async (_sessionId: string, _marker: HibernatedWorkerMarker) => options.resume
        ? options.resume() : { type: 'success' as const, sessionId: 'session' });
    const socketFactory = vi.fn(() => socket);
    const onReady = vi.fn();
    const wake = new HibernatedSessionWake({ serverUrl: 'http://relay', token: 'synthetic-test', machineId: 'machine',
        resume, socketFactory, onReady, fetchMessages, isWorkerAlive: options.isWorkerAlive ?? (() => options.alive ?? false), waitForExitMs: 100 });
    resources.push(wake);
    wake.track('session', encryption, metadata());
    wake.start();
    return { wake, socket, fetchMessages, resume, socketFactory, onReady };
}

describe('event-driven hibernated session wake', () => {
    it('wakes a durable marker whose original lifetime ended even though its PID is occupied again', async () => {
        const socket = new FakeSocket();
        const actual = await readWorkerProcessIdentity(process.pid);
        const original = { ...marker('reused', process.pid), processIdentity: { startedAt: actual.startedAt, commandDigest: '0'.repeat(64) } };
        const retained = { ...metadata(), hostPid: process.pid, workerLifecycle: original } as Metadata;
        const resume = vi.fn(async () => ({ type: 'success' as const, sessionId: 'session' }));
        const wake = new HibernatedSessionWake({ serverUrl: 'http://relay', token: 'synthetic', machineId: 'machine',
            socketFactory: () => socket, fetchMessages: async () => ({ messages: [], hasMore: false }), resume });
        resources.push(wake); wake.track('session', encryption, retained); wake.start();
        const signal = vi.spyOn(process, 'kill');
        try {
            emitMessage(socket);
            await vi.waitFor(() => expect(resume).toHaveBeenCalledExactlyOnceWith('session', original));
            expect(signal).not.toHaveBeenCalled();
        } finally { signal.mockRestore(); }
    });

    it('awaits an asynchronous lifetime probe and refuses an unreadable process table', async () => {
        const probe = vi.fn(async () => false);
        const first = fixture({ isWorkerAlive: probe });
        emitMessage(first.socket);
        await vi.waitFor(() => expect(first.resume).toHaveBeenCalledTimes(1));
        const second = fixture({ isWorkerAlive: async () => { throw new Error('process table unreadable'); } });
        emitMessage(second.socket);
        for (let turn = 0; turn < 8; turn++) await Promise.resolve();
        expect(second.resume).not.toHaveBeenCalled();
    });

    it.each(['dispose', 'replace'] as const)('ignores an asynchronous lifetime result after %s', async action => {
        let finish!: (alive: boolean) => void;
        const { wake, socket, resume } = fixture({ isWorkerAlive: () => new Promise(resolve => { finish = resolve; }) });
        emitMessage(socket);
        if (action === 'dispose') wake.dispose();
        else wake.track('session', { ...encryption, metadataVersion: 2 }, metadata(marker('replacement')));
        finish(false);
        for (let turn = 0; turn < 8; turn++) await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
    });

    it('ignores an old probe when the same sleep token and PID acquire a different durable lifetime', async () => {
        let finish!: (alive: boolean) => void;
        let probes = 0;
        const { wake, socket, resume } = fixture({ isWorkerAlive: () => ++probes === 1
            ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(false) });
        const firstIdentity = { startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: 'a'.repeat(64) };
        const secondIdentity = { startedAt: 'Tue Dec 1 00:00:00 2026', commandDigest: 'b'.repeat(64) };
        wake.track('session', { ...encryption, metadataVersion: 2 }, { ...metadata(), workerLifecycle: { ...marker(), processIdentity: firstIdentity } });
        emitMessage(socket);
        wake.track('session', { ...encryption, metadataVersion: 3 }, { ...metadata(), workerLifecycle: { ...marker(), processIdentity: secondIdentity } });
        finish(false);
        for (let turn = 0; turn < 12; turn++) await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
        emitMessage(socket, 'session', 11);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    });

    it('does not transfer an old exit receipt to a replacement PID with the same sleep token', async () => {
        const { wake, socket, resume } = fixture({ alive: true });
        wake.workerExited('session', 123);
        wake.track('session', { ...encryption, metadataVersion: 2 }, metadata(marker('sleep-1', 124)));
        emitMessage(socket);
        for (let turn = 0; turn < 8; turn++) await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
        wake.workerExited('session', 124);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    });

    it.each([null, [], {}, { startedAt: 'Mon Nov 30 00:00:00 2026' }, { commandDigest: '0'.repeat(64) },
        { startedAt: 'invalid', commandDigest: '0'.repeat(64) }, { startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: 'bad' }])
        ('rejects a malformed persisted process identity %j', processIdentity => {
            expect(readHibernatedWorkerMarker({ ...metadata(), workerLifecycle: { ...marker(), processIdentity } } as Metadata, 'machine')).toBeUndefined();
        });

    it('uses one account listener and resumes on encrypted user input without client changes', async () => {
        const { wake, socket, resume, fetchMessages } = fixture();
        expect(wake.ready()).toBe(true);
        expect(fetchMessages).toHaveBeenCalledTimes(1);
        emitMessage(socket);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        expect(resume).toHaveBeenCalledWith('session', marker());
        emitMessage(socket, 'session', 11);
        await Promise.resolve();
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('advertises background focus before routing pushes and on every reconnect', () => {
        const { socket, socketFactory, onReady } = fixture();
        expect(socketFactory).toHaveBeenCalledWith('http://relay', expect.objectContaining({
            auth: expect.objectContaining({ clientType: 'user-scoped', appState: 'background' }),
        }));
        expect(socket.appStates).toEqual([{ state: 'background' }]);
        expect(onReady).toHaveBeenCalledTimes(1);
        socket.disconnect(); socket.connect();
        expect(socket.appStates).toEqual([{ state: 'background' }, { state: 'background' }]);
        expect(onReady).toHaveBeenCalledTimes(2);
    });

    it('catches a user message accepted before the sleep marker and waits for actual worker exit', async () => {
        const { wake, resume } = fixture({ alive: true, messages: [user()] });
        await Promise.resolve(); await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
        wake.workerExited('session', 999);
        expect(resume).not.toHaveBeenCalled();
        wake.workerExited('session', 123);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    });

    it('catches a marker first observed through encrypted metadata updates', async () => {
        const { wake, socket, fetchMessages, resume } = fixture();
        wake.track('session', { ...encryption, metadataVersion: 2 }, { ...metadata(), workerLifecycle: undefined } as Metadata);
        socket.emit('update', { body: { t: 'update-session', id: 'session', metadata: { version: 3,
            value: encodeBase64(encrypt(key, 'legacy', metadata(marker('later')))) } } });
        emitMessage(socket);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        expect(resume.mock.calls[0][1].token).toBe('later');
        expect(fetchMessages).toHaveBeenCalledTimes(2);
    });

    it('performs one catch-up per reconnect and retries failures only on subsequent events', async () => {
        const { wake, socket, fetchMessages, resume } = fixture({ resume: async () => ({ type: 'error', errorMessage: 'offline' }) });
        emitMessage(socket);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        socket.disconnect(); expect(wake.ready()).toBe(false);
        socket.connect();
        expect(fetchMessages).toHaveBeenCalledTimes(2);
        emitMessage(socket, 'session', 11);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
    });

    it.each(['returned', 'thrown'] as const)('does not retry a %s native resume failure on an exit receipt or the same sleep marker', async failure => {
        let attempts = 0;
        const { wake, socket, resume, fetchMessages } = fixture({ resume: async () => {
            if (++attempts === 1) {
                if (failure === 'thrown') throw new Error('native resume failed before readiness');
                return { type: 'error', errorMessage: 'native resume failed before readiness' };
            }
            return { type: 'success', sessionId: 'session' };
        } });
        emitMessage(socket);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        for (let turn = 0; turn < 6; turn++) await Promise.resolve();
        wake.workerExited('session', 123);
        wake.track('session', { ...encryption, metadataVersion: 2 }, metadata());
        socket.emit('update', { body: { t: 'update-session', id: 'session', metadata: { version: 3,
            value: encodeBase64(encrypt(key, 'legacy', metadata())) } } });
        for (let turn = 0; turn < 12; turn++) await Promise.resolve();
        expect(resume).toHaveBeenCalledTimes(1);
        expect(fetchMessages).toHaveBeenCalledTimes(1);
        emitMessage(socket, 'session', 11);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
    });

    it('does not let an exit receipt queued during native startup replay a later failed resume', async () => {
        let fail!: (value: unknown) => void;
        let attempts = 0;
        const { wake, socket, resume } = fixture({ resume: async () => ++attempts === 1
            ? new Promise(resolve => { fail = resolve; }) : { type: 'success', sessionId: 'session' } });
        emitMessage(socket);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        // Native failure exits its wrapper before the daemon's spawn waiter
        // resolves with an error. This receipt races the same pending wake.
        wake.workerExited('session', 123);
        wake.track('session', { ...encryption, metadataVersion: 2 }, metadata());
        fail({ type: 'error', errorMessage: 'native startup failed' });
        for (let turn = 0; turn < 16; turn++) await Promise.resolve();
        expect(resume).toHaveBeenCalledTimes(1);
        emitMessage(socket, 'session', 11);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
    });

    it('deduplicates simultaneous catch-up and live events for the same sleep token', async () => {
        let finish!: (result: any) => void;
        const { socket, resume } = fixture({ messages: [user()], resume: () => new Promise(resolve => { finish = resolve; }) });
        emitMessage(socket); emitMessage(socket, 'session', 11);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        finish({ type: 'success', sessionId: 'session' });
    });

    it('does not wake for other sessions, old cursors, agent messages, or corrupt ciphertext', async () => {
        const { socket, resume } = fixture();
        emitMessage(socket, 'other'); emitMessage(socket, 'session', 9); emitMessage(socket, 'session', 10, 'agent');
        socket.emit('update', { body: { t: 'new-message', sid: 'session', message: { seq: 11, content: { t: 'encrypted', c: 'bad' } } } });
        await Promise.resolve(); await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
    });

    it.each(['delete', 'archive', 'replace', 'dispose'])('cancels a pending wake when the session is %s', async action => {
        const { wake, socket, resume } = fixture({ alive: true });
        emitMessage(socket);
        if (action === 'delete') socket.emit('update', { body: { t: 'delete-session', sid: 'session' } });
        if (action === 'archive') wake.track('session', { ...encryption, metadataVersion: 2 }, { ...metadata(), lifecycleState: 'archived' });
        if (action === 'replace') wake.track('session', { ...encryption, metadataVersion: 2 }, { ...metadata(), workerLifecycle: undefined } as Metadata);
        if (action === 'dispose') wake.dispose();
        wake.workerExited('session', 123);
        await Promise.resolve(); await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
    });

    it('rejects stale metadata events and other-machine hibernation markers', async () => {
        const { wake, socket, resume } = fixture();
        wake.track('session', { ...encryption, metadataVersion: 3 }, { ...metadata(), workerLifecycle: undefined } as Metadata);
        socket.emit('update', { body: { t: 'update-session', id: 'session', metadata: { version: 2, value: encodeBase64(encrypt(key, 'legacy', metadata())) } } });
        emitMessage(socket);
        wake.track('session', { ...encryption, metadataVersion: 4 }, { ...metadata(), machineId: 'other' });
        emitMessage(socket);
        await Promise.resolve(); await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
    });

    it('does not resume an alive worker without an exit receipt', async () => {
        const { socket, resume } = fixture({ alive: true });
        emitMessage(socket);
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(resume).not.toHaveBeenCalled();
    });

    it('retains the wake intent until an exit receipt arrives after the handoff deadline', async () => {
        const { wake, socket, resume } = fixture({ alive: true });
        emitMessage(socket);
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(resume).not.toHaveBeenCalled();
        wake.workerExited('session', 123);
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    });

    it.each(['application', 'delegatedTask', 'conversationDeletePlan'])('does not revive protected %s sessions', async key => {
        const { wake, socket, resume } = fixture();
        wake.track('session', { ...encryption, metadataVersion: 2 }, { ...metadata(), [key]: { id: 'protected' } });
        emitMessage(socket);
        await Promise.resolve(); await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
    });

    it('consumes backlog pages from the frozen cursor and stops as soon as user input is found', async () => {
        const socket = new FakeSocket();
        const fetchMessages = vi.fn(async (_sessionId: string, afterSeq: number, _signal: AbortSignal) => afterSeq === 9
            ? { messages: [user(10, 'agent')], hasMore: true }
            : { messages: [user(11)], hasMore: true });
        const resume = vi.fn(async () => ({ type: 'success' as const, sessionId: 'session' }));
        const wake = new HibernatedSessionWake({ serverUrl: 'http://relay', token: 'synthetic', machineId: 'machine',
            socketFactory: () => socket, fetchMessages, resume, isWorkerAlive: () => false });
        resources.push(wake); wake.track('session', encryption, metadata()); wake.start();
        await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
        expect(fetchMessages.mock.calls.map(call => call[1])).toEqual([9, 10]);
    });

    it('does not repeatedly query an unreachable relay or a stalled page', async () => {
        for (const stalled of [true, false]) {
            const socket = new FakeSocket();
            const fetchMessages = vi.fn(async () => {
                if (!stalled) throw new Error('offline');
                return { messages: [user(9, 'agent')], hasMore: true };
            });
            const resume = vi.fn();
            const wake = new HibernatedSessionWake({ serverUrl: 'http://relay', token: 'synthetic', machineId: 'machine',
                socketFactory: () => socket, fetchMessages, resume });
            resources.push(wake); wake.track('session', encryption, metadata()); wake.start();
            await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
            expect(fetchMessages).toHaveBeenCalledTimes(1);
            expect(resume).not.toHaveBeenCalled();
        }
    });

    it('aborts in-flight backlog requests on disposal and ignores their delayed results', async () => {
        const socket = new FakeSocket();
        let finish!: (page: { messages: unknown[]; hasMore: boolean }) => void;
        const fetchMessages = vi.fn((_sessionId: string, _afterSeq: number, _signal: AbortSignal) => new Promise<{ messages: unknown[]; hasMore: boolean }>(resolve => { finish = resolve; }));
        const resume = vi.fn();
        const wake = new HibernatedSessionWake({ serverUrl: 'http://relay', token: 'synthetic', machineId: 'machine',
            socketFactory: () => socket, fetchMessages, resume });
        resources.push(wake); wake.track('session', encryption, metadata()); wake.start(); wake.dispose();
        expect(fetchMessages.mock.calls[0][2].aborted).toBe(true);
        finish({ messages: [user()], hasMore: false });
        await Promise.resolve(); await Promise.resolve();
        expect(resume).not.toHaveBeenCalled();
    });
});
