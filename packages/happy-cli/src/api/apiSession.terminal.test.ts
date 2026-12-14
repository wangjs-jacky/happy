import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiSessionClient, reconnectReceiveCursor } from './apiSession';
import { configuration } from '@/configuration';
import type { Session } from './types';
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';

/** Real scoped HTTP requests and the production InvalidateSync/backoff. */
describe('unavailable session transport', () => {
    const originalServerUrl = configuration.serverUrl;
    const server = createServer();
    let directory: string;
    let client: ApiSessionClient;
    let requestCount: number;
    let respond: (request: IncomingMessage, response: ServerResponse) => void;
    let unavailable: ReturnType<typeof vi.fn>;
    let session: Session;

    const receive = () => (client as any).receiveSync.invalidateAndAwait() as Promise<void>;

    beforeEach(async () => {
        requestCount = 0;
        directory = await mkdtemp(join(tmpdir(), 'paws-unavailable-'));
        respond = (_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messages: [], hasMore: false }));
        server.removeAllListeners('request');
        server.on('request', (request, response) => {
            if (new URL(request.url!, 'http://localhost').pathname !== '/v3/sessions/retired-session/messages') {
                response.writeHead(404).end(); return;
            }
            requestCount++;
            respond(request, response);
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server address');
        Object.defineProperty(configuration, 'serverUrl', { value: `http://127.0.0.1:${address.port}`, configurable: true });
        session = { id: 'retired-session', seq: 0, metadataVersion: 0, agentStateVersion: 0,
            agentState: null, encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy',
            metadata: { path: directory, host: 'test', homeDir: directory, happyHomeDir: directory,
                happyLibDir: directory, happyToolsDir: directory } };
        client = new ApiSessionClient('test-token', session);
        unavailable = vi.fn();
        client.on('session-unavailable', unavailable);
    });

    afterEach(async () => {
        await client.close();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        Object.defineProperty(configuration, 'serverUrl', { value: originalServerUrl, configurable: true });
        await rm(directory, { recursive: true, force: true });
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it.each([404, 410])('stops requests and reports one terminal event for authoritative HTTP %i', async status => {
        respond = (_request, response) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Session not found' }));
        await receive();
        await receive();
        expect(requestCount).toBe(1);
        expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sessionId: 'retired-session', status,
            reason: status === 404 ? 'not-found' : 'gone' });
        expect((client as any).reconnectInterval).toBeNull();
        await expect(client.flushOutboxAndAwait()).rejects.toThrow('Session retired-session is unavailable');
    }, 2000);

    it('preserves an unacknowledged outbox when the server deletes the session', async () => {
        respond = (_request, response) => response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Session not found' }));
        client.sendCodexMessage({ type: 'message', message: 'not persisted' });
        await expect(client.flushOutboxAndAwait(1500)).rejects.toThrow('Session retired-session is unavailable');
        expect(requestCount).toBe(1);
        expect((client as any).pendingOutbox).toHaveLength(1);
        expect(unavailable).toHaveBeenCalledTimes(1);
    });

    it.each([401, 500, 404])('retries non-terminal HTTP %i without retiring the worker', async status => {
        respond = (_request, response) => {
            if (requestCount === 1) {
                response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: status === 404 ? 'Route not found' : 'Temporary failure' }));
                return;
            }
            response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messages: [], hasMore: false }));
        };
        await receive();
        expect(requestCount).toBe(2);
        expect(unavailable).not.toHaveBeenCalled();
    });

    it('keeps an explicit resume cursor instead of skipping queued inputs in a newer startup snapshot', () => {
        (client as any).initialMessageSeq = 20;
        client.skipExistingMessages(12);
        expect(client.getReceiveCursor()).toBe(12);
        expect(client.getResumeCheckpoint()).toEqual({ encryptionKey: encodeBase64(session.encryptionKey),
            encryptionVariant: 'legacy', seq: 12, metadataVersion: 0, agentStateVersion: 0 });
        expect(() => client.skipExistingMessages(-1)).toThrow('Invalid session receive cursor');
    });

    it('validates the reconnect cursor and token before starting network traffic', async () => {
        await client.close();
        vi.stubEnv('HAPPY_RECONNECT_RECEIVE_SEQ', '12');
        vi.stubEnv('HAPPY_RECONNECT_WORKER_TOKEN', 'wrong-token');
        session.seq = 20;
        session.metadata.workerLifecycle = { state: 'hibernated', token: 'expected-token', pid: 1, since: 1,
            reason: 'idle-timeout', resumeAfterSeq: 12 };
        expect(() => new ApiSessionClient('test-token', session)).toThrow('Invalid worker resume checkpoint');
        vi.stubEnv('HAPPY_RECONNECT_WORKER_TOKEN', 'expected-token');
        client = new ApiSessionClient('test-token', session);
        client.skipExistingMessages();
        expect(client.getReceiveCursor()).toBe(12);
    });

    it('validates a captured reconnect environment after launch secrets were removed', () => {
        session.metadata.workerLifecycle = { state: 'hibernated', token: 'wake-token', pid: 1, since: 1,
            reason: 'idle-timeout', resumeAfterSeq: 12 };
        expect(reconnectReceiveCursor(session, { HAPPY_RECONNECT_RECEIVE_SEQ: '12', HAPPY_RECONNECT_WORKER_TOKEN: 'wake-token' })).toBe(12);
        expect(() => reconnectReceiveCursor(session, { HAPPY_RECONNECT_RECEIVE_SEQ: '13', HAPPY_RECONNECT_WORKER_TOKEN: 'wake-token' }))
            .toThrow('Invalid worker resume checkpoint');
    });

    it('does not consume an in-flight input while frozen and delivers it after cancelling hibernation', async () => {
        let held: ServerResponse;
        let announce: () => void;
        const arrived = new Promise<void>(resolve => { announce = resolve; });
        const row = { id: 'message-1', seq: 1, localId: 'input-1', createdAt: 1, updatedAt: 1,
            content: { t: 'encrypted', c: encodeBase64(encrypt(session.encryptionKey, 'legacy',
                { role: 'user', content: { type: 'text', text: 'arrived during checkpoint CAS' } })) } };
        respond = (_request, response) => { held = response; announce(); };
        const seen: string[] = [];
        client.onUserMessage(message => seen.push(message.content.text));
        const fetching = receive();
        await arrived;
        client.beginWorkerHibernation();
        held!.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messages: [row], hasMore: false }));
        await fetching;
        expect(client.getReceiveCursor()).toBe(0);
        expect(seen).toEqual([]);
        respond = (_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messages: [row], hasMore: false }));
        client.cancelWorkerHibernation();
        await receive();
        expect(seen).toEqual(['arrived during checkpoint CAS']);
        expect(client.getReceiveCursor()).toBe(1);
    });

    it('protects completed attachment downloads until the user text claims them', async () => {
        client.trackAttachmentDownload(Promise.resolve(null));
        expect(client.hasPendingAttachments()).toBe(true);
        await client.drainAttachmentsForUserMessage();
        expect(client.hasPendingAttachments()).toBe(false);
    });

    it('protects an in-flight encrypted RPC until its response is delivered', async () => {
        let release: (value: unknown) => void;
        const result = new Promise(resolve => { release = resolve; });
        client.rpcHandlerManager.registerHandler('idle-protection', () => result);
        let responded: () => void;
        const response = new Promise<void>(resolve => { responded = resolve; });
        expect(client.hasPendingWorkerActivity()).toBe(false);
        (client as any).socket.emitEvent(['rpc-request', { method: `${session.id}:idle-protection`,
            params: encodeBase64(encrypt(session.encryptionKey, 'legacy', {})) }, () => responded()]);
        expect(client.hasPendingWorkerActivity()).toBe(true);
        release!({ done: true });
        await response;
        expect(client.hasPendingWorkerActivity()).toBe(false);
    });

    it('rejects new RPC work during checkpoint handoff without running its handler', () => {
        const handler = vi.fn(() => ({ changed: true }));
        client.rpcHandlerManager.registerHandler('idle-protection', handler);
        client.beginWorkerHibernation();
        const response = vi.fn();
        (client as any).socket.emitEvent(['rpc-request', { method: `${session.id}:idle-protection`,
            params: encodeBase64(encrypt(session.encryptionKey, 'legacy', {})) }, response]);
        expect(handler).not.toHaveBeenCalled();
        expect(decrypt(session.encryptionKey, 'legacy', decodeBase64(response.mock.calls[0][0])))
            .toEqual({ error: 'Worker is hibernating' });
    });

    it('bounds a missing metadata ACK and releases the lock for a later rollback', async () => {
        const emit = vi.spyOn((client as any).socket, 'emitWithAck').mockImplementationOnce(() => new Promise(() => {}));
        await expect(client.updateMetadataAndAwait(metadata => ({ ...metadata, name: 'unconfirmed' }), { timeoutMs: 20 }))
            .rejects.toMatchObject({ name: 'MetadataUpdateTimeoutError' });
        const restored = { ...session.metadata, name: 'rollback' };
        emit.mockResolvedValueOnce({ result: 'success', version: 1, metadata: encodeBase64(encrypt(session.encryptionKey, 'legacy', restored)) });
        await client.updateMetadataAndAwait(() => restored, { timeoutMs: 500 });
        expect(client.getMetadata()?.name).toBe('rollback');
        expect(emit).toHaveBeenCalledTimes(2);
    }, 1000);

    it('ignores an expired metadata ACK while still accepting a later authoritative live snapshot', async () => {
        let deliver: (value: unknown) => void;
        vi.spyOn((client as any).socket, 'emitWithAck').mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
        const late = { ...session.metadata, name: 'late commit' };
        const encrypted = encodeBase64(encrypt(session.encryptionKey, 'legacy', late));
        await expect(client.updateMetadataAndAwait(() => late, { timeoutMs: 20 })).rejects.toMatchObject({ name: 'MetadataUpdateTimeoutError' });
        deliver!({ result: 'success', version: 1, metadata: encrypted });
        await Promise.resolve();
        await Promise.resolve();
        expect(client.getMetadata()?.name).toBeUndefined();
        (client as any).socket.emitEvent(['update', { id: 'metadata-1', seq: 1, createdAt: 1,
            body: { t: 'update-session', sid: session.id, metadata: { version: 1, value: encrypted } } }]);
        expect(client.getMetadata()?.name).toBe('late commit');
    }, 1000);

    it('expires while queued for the metadata lock and never sends that retired write', async () => {
        let deliver: (value: unknown) => void;
        let announce: () => void;
        const started = new Promise<void>(resolve => { announce = resolve; });
        const emit = vi.spyOn((client as any).socket, 'emitWithAck').mockImplementationOnce(() => {
            announce();
            return new Promise(resolve => { deliver = resolve; });
        });
        const first = client.updateMetadataAndAwait(metadata => ({ ...metadata, name: 'first' }));
        await started;
        const retired = vi.fn(metadata => ({ ...metadata, name: 'must not commit' }));
        await expect(client.updateMetadataAndAwait(retired, { timeoutMs: 20 })).rejects.toMatchObject({ name: 'MetadataUpdateTimeoutError' });
        deliver!({ result: 'success', version: 1, metadata: encodeBase64(encrypt(session.encryptionKey, 'legacy', { ...session.metadata, name: 'first' })) });
        await first;
        await client.updateMetadataAndAwait(metadata => metadata, { timeoutMs: 500 });
        expect(retired).not.toHaveBeenCalled();
        expect(emit).toHaveBeenCalledTimes(1);
    }, 1000);

    it('stops metadata network retries at the deadline without occupying the lock during the backoff sleep', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(1);
        const emit = vi.spyOn((client as any).socket, 'emitWithAck').mockRejectedValueOnce(new Error('temporary network failure'));
        await expect(client.updateMetadataAndAwait(metadata => ({ ...metadata, name: 'unconfirmed' }), { timeoutMs: 20 }))
            .rejects.toMatchObject({ name: 'MetadataUpdateTimeoutError' });
        await client.updateMetadataAndAwait(metadata => metadata, { timeoutMs: 100 });
        expect(emit).toHaveBeenCalledTimes(1);
    }, 1000);

    it('retries a bounded metadata CAS conflict against the fresh version before its deadline', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const remote = { ...session.metadata, name: 'remote' };
        const final = { ...remote, name: 'remote patched' };
        const emit = vi.spyOn((client as any).socket, 'emitWithAck')
            .mockResolvedValueOnce({ result: 'version-mismatch', version: 1, metadata: encodeBase64(encrypt(session.encryptionKey, 'legacy', remote)) })
            .mockResolvedValueOnce({ result: 'success', version: 2, metadata: encodeBase64(encrypt(session.encryptionKey, 'legacy', final)) });
        await client.updateMetadataAndAwait(metadata => ({ ...metadata, name: `${metadata.name ?? 'local'} patched` }), { timeoutMs: 500 });
        expect(emit.mock.calls.map(call => (call[1] as { expectedVersion: number }).expectedVersion)).toEqual([0, 1]);
        expect(client.getMetadata()?.name).toBe('remote patched');
    });

    it('does not send a metadata write with an already exhausted deadline', async () => {
        const emit = vi.spyOn((client as any).socket, 'emitWithAck');
        const handler = vi.fn(metadata => ({ ...metadata, name: 'too late' }));
        await expect(client.updateMetadataAndAwait(handler, { timeoutMs: 0 })).rejects.toMatchObject({ name: 'MetadataUpdateTimeoutError' });
        expect(handler).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
    });
});
