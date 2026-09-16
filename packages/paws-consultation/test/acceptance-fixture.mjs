// TEST ONLY: ephemeral encrypted relay, never bundled with the real POC.
// Adapted from paws-agent-chrome/test/e2eFixtureServer.mjs (same repository).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import nacl from 'tweetnacl';

const b64 = value => Buffer.from(value).toString('base64');
const bytes = value => new Uint8Array(Buffer.from(value, 'base64'));
const encode = value => new TextEncoder().encode(JSON.stringify(value));
const concat = (...values) => new Uint8Array(Buffer.concat(values.map(v => Buffer.from(v))));

export async function startConsultationFixture(distPath, { turnDelayMs = 180, failTurn = 0 } = {}) {
    const secret = nacl.randomBytes(32);
    const token = randomUUID();
    const machineId = 'consultation-fixture-machine';
    const sessions = new Map();
    const uploadRefs = new Set();
    const links = new Set();
    const timers = new Set();
    const state = { fixture: true, spawned: [], prompts: [], uploads: 0, encryptedBytes: 0, completedTurns: 0 };
    const encrypt = value => {
        const nonce = nacl.randomBytes(24);
        return concat(nonce, nacl.secretbox(encode(value), nonce, secret));
    };
    const decrypt = value => {
        const wire = bytes(value);
        const plain = nacl.secretbox.open(wire.slice(24), wire.slice(0, 24), secret);
        if (!plain) throw new Error('Invalid encrypted fixture payload');
        return JSON.parse(new TextDecoder().decode(plain));
    };
    const record = (id, metadata) => ({
        id, seq: 1, createdAt: Date.now(), updatedAt: Date.now(), active: true, activeAt: Date.now(),
        metadata: b64(encrypt(metadata)), metadataVersion: 1, agentState: null, agentStateVersion: 0,
        daemonState: null, daemonStateVersion: 0, dataEncryptionKey: null,
    });
    const machine = () => record(machineId, { displayName: 'TEST FIXTURE · not a real machine', homeDir: '/tmp', host: 'fixture', hostname: 'fixture' });
    const sessionRecord = id => record(id, { machineId, path: '/tmp/consultation-fixture', flavor: 'codex' });
    const json = (res, value, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
    };
    const readBody = async req => {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > 15 * 1024 * 1024) throw new Error('Fixture body too large');
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    };
    let origin;
    const server = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-Happy-Client');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
        const url = new URL(req.url, 'http://127.0.0.1');
        try {
            if (url.pathname === '/__fixture') { json(res, state); return; }
            if (url.pathname === '/v1/auth/account/request') {
                const input = JSON.parse(await readBody(req));
                if (typeof input.publicKey !== 'string') throw new Error('Missing link key');
                if (!links.has(input.publicKey)) {
                    links.add(input.publicKey); json(res, { state: 'requested' }); return;
                }
                const ephemeral = nacl.box.keyPair();
                const nonce = nacl.randomBytes(24);
                const encrypted = concat(ephemeral.publicKey, nonce, nacl.box(secret, nonce, bytes(input.publicKey), ephemeral.secretKey));
                json(res, { state: 'authorized', token, response: b64(encrypted) }); return;
            }
            if (url.pathname.startsWith('/fixture-upload/')) {
                if (req.method !== 'PUT' || !uploadRefs.delete(url.pathname)) throw new Error('Invalid fixture upload');
                const encrypted = await readBody(req);
                state.uploads++; state.encryptedBytes += encrypted.length;
                json(res, { ok: true }); return;
            }
            if (url.pathname.startsWith('/v')) {
                if (req.headers.authorization !== `Bearer ${token}`) { json(res, { error: 'unauthorized' }, 401); return; }
                if (url.pathname === '/v1/machines') { json(res, [machine()]); return; }
                if (url.pathname === '/v1/codex-session-grants') {
                    json(res, { error: 'codex-account-unbound' }, 409); return;
                }
                if (url.pathname === '/v1/sessions' || url.pathname === '/v2/sessions/active') {
                    json(res, { sessions: [...sessions.keys()].map(sessionRecord) }); return;
                }
                const match = url.pathname.match(/^\/v[123]\/sessions\/([^/]+)(.*)$/);
                if (match) {
                    const [, sid, suffix] = match;
                    const session = sessions.get(sid);
                    if (!session) { json(res, { error: 'missing session' }, 404); return; }
                    if (!suffix) { json(res, { session: sessionRecord(sid) }); return; }
                    if (suffix === '/attachments/request-upload') {
                        const path = `/fixture-upload/${randomUUID()}`;
                        uploadRefs.add(path);
                        json(res, { ref: `fixture:${path}`, method: 'PUT', uploadUrl: origin + path }); return;
                    }
                    if (suffix === '/messages' && req.method === 'GET') {
                        const after = Number(url.searchParams.get('after_seq') ?? 0);
                        const before = Number(url.searchParams.get('before_seq') ?? Number.MAX_SAFE_INTEGER);
                        const limit = Number(url.searchParams.get('limit') ?? 500);
                        const candidates = session.messages.filter(m => m.seq > after && m.seq < before);
                        const page = url.searchParams.has('after_seq') ? candidates.slice(0, limit) : candidates.slice(-limit);
                        json(res, { messages: page, hasMore: candidates.length > limit }); return;
                    }
                    if (suffix === '/messages' && req.method === 'POST') {
                        const batch = JSON.parse(await readBody(req));
                        for (const item of batch.messages) {
                            if (session.messages.some(m => m.localId === item.localId)) continue;
                            const content = decrypt(item.content);
                            append(sid, content, item.localId);
                            if (content.role !== 'user' || content.content?.type !== 'text') continue;
                            const turn = randomUUID();
                            const number = state.prompts.length + 1;
                            state.prompts.push({ sid, text: content.content.text, localId: item.localId });
                            appendEnvelope(sid, turn, { t: 'turn-start' });
                            appendEnvelope(sid, turn, { t: 'tool-call-start', call: `fixture-${number}`, name: 'fixture_evidence', args: { synthetic: true } });
                            const timer = setTimeout(() => {
                                timers.delete(timer);
                                appendEnvelope(sid, turn, { t: 'text', text: `TEST FIXTURE ${number}: 合成市场证据；本回答用于协议验收，不是真实模型。\n保留周期差异，未收盘信号需要确认。` });
                                appendEnvelope(sid, turn, { t: 'turn-end', status: number === failTurn ? 'failed' : 'completed' });
                                state.completedTurns++;
                            }, turnDelayMs);
                            timers.add(timer);
                        }
                        json(res, { success: true }); return;
                    }
                }
                json(res, { error: 'Unknown fixture API' }, 404); return;
            }
            const root = resolve(distPath);
            const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
            const file = resolve(root, '.' + pathname);
            if (!file.startsWith(root + sep)) { res.writeHead(403); res.end(); return; }
            const contents = await readFile(file);
            const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }[extname(file)] ?? 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' }); res.end(contents);
        } catch (error) { json(res, { error: error.code === 'ENOENT' ? 'not found' : error.message }, error.code === 'ENOENT' ? 404 : 400); }
    });
    const io = new Server(server, { path: '/v1/updates', transports: ['websocket'], cors: { origin: true } });
    io.use((socket, next) => next(socket.handshake.auth?.token === token ? undefined : new Error('unauthorized')));
    function append(sid, content, localId = null) {
        const rows = sessions.get(sid).messages;
        const message = { id: randomUUID(), seq: rows.length + 1, localId, createdAt: Date.now(), updatedAt: Date.now(), content: { t: 'encrypted', c: b64(encrypt(content)) } };
        rows.push(message);
        io.emit('update', { body: { t: 'new-message', sid, message } });
    }
    function appendEnvelope(sid, turn, ev) {
        append(sid, { role: 'session', content: { type: 'session', data: { id: randomUUID(), time: Date.now(), role: 'agent', turn, ev } } });
    }
    io.on('connection', socket => socket.on('rpc-call', (payload, ack) => {
        try {
            const params = decrypt(payload.params);
            let result;
            if (payload.method === `${machineId}:spawn-happy-session`) {
                if (params.approvedNewDirectoryCreation) throw new Error('Fixture expects existing directory');
                const sessionId = `fixture-session-${sessions.size + 1}`;
                sessions.set(sessionId, { messages: [] }); state.spawned.push(sessionId);
                result = { type: 'success', sessionId };
            } else if (payload.method.startsWith(machineId + ':')) {
                result = { success: true, path: '/tmp', home: '/tmp', parent: null, directories: [{ name: 'consultation-fixture', path: '/tmp/consultation-fixture', isProjectRoot: true }] };
            } else throw new Error('Unknown fixture RPC');
            ack({ ok: true, result: b64(encrypt(result)) });
        } catch (error) { ack({ ok: false, error: error.message }); }
    }));
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
    return { origin, state, async close() { for (const timer of timers) clearTimeout(timer); await new Promise(resolve => io.close(resolve)); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const fixture = await startConsultationFixture(fileURLToPath(new URL('../dist', import.meta.url)), {
        turnDelayMs: Number(process.env.PAWS_FIXTURE_TURN_DELAY_MS ?? 180),
        failTurn: Number(process.env.PAWS_FIXTURE_FAIL_TURN ?? 0),
    });
    console.log(JSON.stringify({ fixtureOnly: true, origin: fixture.origin }));
    const stop = async () => { await fixture.close(); process.exit(0); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
