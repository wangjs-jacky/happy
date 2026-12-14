import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import {
    parseProcessTable, parseWorkerLogLine, selectOrphanCandidate, inspectWorkerLog,
    runGuard, daemonInventory, renderLaunchAgent,
} from './worker-resource-guard.mjs';

const now = Date.parse('2026-12-03T12:00:00Z');
const day = 24 * 60 * 60 * 1000;
const worker = { pid: 100, ppid: 1, pgid: 100, uid: 501,
    startedAt: 'Mon Nov 30 12:00:00 2026', startedAtMs: now - 3 * day,
    cpuSeconds: 1, command: '/node /release/dist/codexWorkerEntry.mjs codex --started-by daemon', commandDigest: 'worker-digest' };
const child = { ...worker, pid: 101, ppid: 100, pgid: 100,
    command: '/vendor/codex app-server --listen stdio://', commandDigest: 'codex-digest' };
const session = { sessionId: 'session-100', metadata: { hostPid: 100, flavor: 'codex', startedBy: 'daemon', codexThreadId: 'thread-100' } };
function fixture() {
    return {
        now, uid: 501, processes: [worker, child], daemon: { pid: 200, children: [] },
        protectedPids: new Set([300]), sessions: [session],
        previous: { observedAt: now - 6 * 60 * 60 * 1000, processes: [worker, child] },
        log: { sessionId: 'session-100', lastLifecycle: 'completed', idleWait: true,
            mtimeMs: now - 2 * day, size: 1000, ino: 42, path: '/private/log', complete: true },
    };
}

test('parses macOS lifetime and cumulative CPU without returning an environment dump', () => {
    const parsed = parseProcessTable(' 100 1 100 501 Mon Nov 30 12:00:00 2026 1:02.50 /node /release/dist/codexWorkerEntry.mjs codex --started-by daemon\n');
    assert.equal(parsed[0].pid, 100);
    assert.equal(parsed[0].cpuSeconds, 62.5);
    assert.equal(parsed[0].startedAt, worker.startedAt);
    assert.equal(parsed[0].commandDigest.length, 64);
    assert.throws(() => parseProcessTable('truncated process row'), /incomplete/);
});

test('macOS nobody UID -2 is valid unrelated process evidence and remains protected', () => {
    const [row] = parseProcessTable(' 884 1 884 -2 Sat Nov 14 05:28:30 2026 0:58.66 /usr/sbin/distnoted\n');
    assert.equal(row.uid, -2);
    assert.equal(selectOrphanCandidate(row, fixture()).eligible, false);
});

test('anchored lifecycle parsing ignores quoted tool output and requires an actual idle wait', () => {
    let state = {};
    for (const line of [
        '[12:00:00.000] Session created/loaded: session-100 (tag: abc)',
        '[12:00:01.000] thinking started',
        '[12:00:02.000] tool output: thinking completed',
        '[12:00:03.000] thinking completed',
        '[12:00:04.000] [codex]: Waiting for messages',
    ]) state = parseWorkerLogLine(state, line);
    assert.equal(state.sessionId, 'session-100');
    assert.equal(state.lastLifecycle, 'completed');
    assert.equal(state.idleWait, true);
    state = parseWorkerLogLine(state, '[12:00:05.000] thinking started');
    assert.equal(state.idleWait, false);
    assert.equal(state.lastLifecycle, 'started');
});

test('a worker log with multiple session identities stays ambiguous even if the first identity reappears', () => {
    let state = {};
    for (const id of ['session-100', 'foreign-session', 'session-100']) {
        state = parseWorkerLogLine(state, `[12:00:00.000] Session created/loaded: ${id} (tag: abc)`);
    }
    const f = fixture(); f.log = { ...f.log, ...state };
    assert.equal(selectOrphanCandidate(worker, f).eligible, false);
});

test('eligible audit still requires an atomic worker-owned retirement handoff', () => {
    const result = selectOrphanCandidate(worker, fixture());
    assert.equal(result.eligible, true);
    assert.equal(result.sessionId, session.sessionId);
    assert.equal(result.requiresCooperativeRetirement, true);
});

test('preserves registered, ancestor, personal, application, delegated, and unknown identities', () => {
    const cases = [
        f => { f.daemon.children.push({ pid: 100, happySessionId: 'session-100' }); },
        f => { f.protectedPids.add(100); },
        f => { f.sessions[0] = { ...session, metadata: { ...session.metadata, personalAgentId: 'personal' } }; },
        f => { f.sessions[0] = { ...session, metadata: { ...session.metadata, application: { appId: 'personal' } } }; },
        f => { f.sessions[0] = { ...session, metadata: { ...session.metadata, delegatedTask: { taskId: 'task' } } }; },
        f => { f.sessions = []; },
        f => { f.sessions.push(session); },
        f => { f.processes.push({ ...child, pid: 102, command: '/bin/zsh long-running-service', commandDigest: 'other' }); },
    ];
    for (const edit of cases) {
        const f = fixture(); edit(f);
        assert.equal(selectOrphanCandidate(worker, f).eligible, false);
    }
});

test('preserves young, active, unobserved, reused, incomplete, and missing-thread workers', () => {
    const cases = [
        f => { f.log.mtimeMs = now - day + 1; },
        f => { f.log.lastLifecycle = 'started'; },
        f => { f.log.idleWait = false; },
        f => { f.previous = undefined; },
        f => { f.previous.observedAt = now - 1000; },
        f => { f.previous.processes = [{ ...worker, commandDigest: 'reused' }, child]; },
        f => { f.previous.processes = [worker, { ...child, cpuSeconds: 0 }]; },
        f => { f.previous.processes = [worker]; },
        f => { f.log.complete = false; },
        f => { f.sessions = [{ ...session, metadata: { ...session.metadata, codexThreadId: undefined } }]; },
    ];
    for (const edit of cases) {
        const f = fixture(); edit(f);
        assert.equal(selectOrphanCandidate(worker, f).eligible, false);
    }
});

test('streaming log inspection rejects oversized lines instead of keeping an unbounded buffer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'worker-guard-log-'));
    try {
        const file = join(dir, 'worker.log');
        await writeFile(file, '[12:00:00.000] thinking completed\n' + 'x'.repeat(70_000));
        const result = await inspectWorkerLog(file);
        assert.equal(result.complete, false);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('daemon inventory failure never becomes an empty safe inventory', async () => {
    await assert.rejects(daemonInventory({ pid: 200, httpPort: 12345 }, async () => ({ ok: false, status: 500 })), /inventory/);
    await assert.rejects(daemonInventory({ pid: 200, httpPort: 12345 }, async () => ({ ok: true, json: async () => ({}) })), /inventory/);
});

test('dry-run never hands off; apply revalidates and accepts only worker-confirmed retirement', async () => {
    const f = fixture(); let handoffs = 0; let captures = 0;
    const dependencies = {
        capture: async () => { captures++; return f; },
        inspectLog: async () => f.log,
        saveObservation: async () => {},
        retire: async () => { handoffs++; return { protocol: 1, pid: 100, sessionId: 'session-100', accepted: true }; },
    };
    const dry = await runGuard({ apply: false }, dependencies);
    assert.equal(handoffs, 0); assert.equal(captures, 1); assert.equal(dry.workers[0].action, 'audit-only');
    const applied = await runGuard({ apply: true }, dependencies);
    assert.equal(handoffs, 1); assert.equal(applied.workers[0].action, 'retirement-requested');
    assert.equal(applied.workers[0].exited, undefined, 'handoff is not proof that root or descendants exited');
});

test('registered or missing-baseline workers are preserved without scanning their large logs', async () => {
    for (const edit of [f => { f.daemon.children.push({ pid: 100 }); }, f => { f.previous = undefined; }]) {
        const f = fixture(); edit(f); let reads = 0;
        const result = await runGuard({ apply: false }, { capture: async () => f, saveObservation: async () => {},
            inspectLog: async () => { reads++; throw new Error('should not read'); } });
        assert.equal(reads, 0); assert.equal(result.workers[0].action, 'preserved');
    }
});

test('process, log, inventory, or CPU changes before handoff preserve the worker', async () => {
    for (const changed of ['process', 'log', 'inventory', 'cpu']) {
        const f = fixture(); let captures = 0; let handoffs = 0;
        await runGuard({ apply: true }, {
            capture: async () => {
                captures++;
                if (captures > 1) {
                    if (changed === 'process') f.processes = [{ ...worker, commandDigest: 'new' }, child];
                    if (changed === 'log') f.log = { ...f.log, size: 1001 };
                    if (changed === 'inventory') f.daemon.children = [{ pid: 100 }];
                    if (changed === 'cpu') f.processes = [worker, { ...child, cpuSeconds: 2 }];
                }
                return f;
            },
            inspectLog: async () => ({ ...f.log }), saveObservation: async () => {},
            retire: async () => { handoffs++; throw new Error('must never reach'); },
        });
        assert.equal(handoffs, 0, changed);
    }
});

test('an older daemon or a busy handoff preserves workers and never falls back to signals', async () => {
    const f = fixture();
    for (const retire of [async () => { throw new Error('unsupported'); }, async () => ({ accepted: false, reason: 'busy' })]) {
        const result = await runGuard({ apply: true }, { capture: async () => f, inspectLog: async () => f.log,
            saveObservation: async () => {}, retire });
        assert.equal(result.workers[0].action, 'preserved');
    }
});

test('LaunchAgent schedules one bounded process every six hours with literal paths', () => {
    const plist = renderLaunchAgent({ nodePath: '/path with spaces/node', scriptPath: '/private/guard.mjs', happyHome: '/private/.happy' });
    assert.match(plist, /<integer>21600<\/integer>/);
    assert.match(plist, /<string>--apply<\/string>/);
    assert.match(plist, /<string>\/path with spaces\/node<\/string>/);
    assert.doesNotMatch(plist, /KeepAlive|Program<|\/bin\/(?:sh|zsh)/);
});
