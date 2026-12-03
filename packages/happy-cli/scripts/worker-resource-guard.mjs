#!/usr/bin/env node
/** One bounded local audit. Reclamation is exclusively a cooperative worker operation. */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { lstat, stat, readFile, readdir, mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const DAY = 86_400_000;
const OBSERVATION_INTERVAL = 6 * 60 * 60 * 1000;
const hash = value => createHash('sha256').update(value).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const isWorker = row => /\/(?:codexWorkerEntry|index)\.mjs\s+codex(?:\s|$)/.test(row.command)
    && /(?:^|\s)--started-by\s+daemon(?:\s|$)/.test(row.command);

function cpuSeconds(value) {
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
    if (!match) throw new Error('Process CPU evidence is incomplete');
    return Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3]) * 60 + Number(match[4]);
}

export function parseProcessTable(table) {
    const result = []; const seen = new Set();
    for (const line of table.split('\n').filter(line => line.trim())) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.+?)\s*$/.exec(line);
        if (!match) throw new Error('Process lifetime evidence is incomplete');
        const [pid, ppid, pgid, uid] = match.slice(1, 5).map(Number);
        const startedAt = match[5].replace(/\s+/g, ' ');
        const startedAtMs = Date.parse(startedAt + ' UTC');
        if (!positive(pid) || ![ppid, pgid].every(n => Number.isSafeInteger(n) && n >= 0) || !Number.isSafeInteger(uid)
            || !Number.isFinite(startedAtMs) || seen.has(pid)) throw new Error('Process lifetime evidence is incomplete');
        seen.add(pid);
        result.push({ pid, ppid, pgid, uid, startedAt, startedAtMs,
            cpuSeconds: cpuSeconds(match[6]), command: match[7], commandDigest: hash(match[7]) });
    }
    return result;
}

export function parseWorkerLogLine(previous, line) {
    let next = previous;
    const session = /^\[\d\d:\d\d:\d\d\.\d+\] Session created\/loaded: ([A-Za-z0-9_-]+)(?:\s|$)/.exec(line);
    if (session) next = { ...next, sessionId: session[1],
        sessionIdAmbiguous: Boolean(previous.sessionIdAmbiguous || (previous.sessionId && previous.sessionId !== session[1])) };
    const lifecycle = /^\[\d\d:\d\d:\d\d\.\d+\] (?:thinking (started|completed)|\[CodexAppServer\] Raw notification: turn\/(started|completed))\s*$/.exec(line);
    if (lifecycle) return { ...next, lastLifecycle: lifecycle[1] ?? lifecycle[2], idleWait: false };
    if (/^\[\d\d:\d\d:\d\d\.\d+\] (?:\[MessageQueue2\] Waiting for messages\.\.\.|\[codex\]: Waiting for messages)\s*$/.test(line)) {
        return { ...next, idleWait: true };
    }
    // A received message/approval can precede thinking-started. Only a subsequent
    // completed lifecycle followed by idle-wait permits a new candidate.
    if (/^\[\d\d:\d\d:\d\d\.\d+\] (?:\[Codex\] User message received|\[MessageQueue2\] (?:Adding|Received|Pushing)|.*(?:Permission request|approval requested))/.test(line)) {
        return { ...next, idleWait: false };
    }
    return next;
}

export async function inspectWorkerLog(path) {
    const before = await lstat(path);
    if (!before.isFile() || before.size > 256 * 1024 * 1024) return { path, complete: false };
    let lifecycle = {}; let pending = ''; let complete = true;
    // Read only the captured file extent; a growing log cannot prolong this run.
    if (before.size) {
        const input = createReadStream(path, { encoding: 'utf8', start: 0, end: before.size - 1, highWaterMark: 16 * 1024 });
        for await (const chunk of input) {
            pending += chunk;
            for (;;) {
                const split = pending.indexOf('\n');
                if (split < 0) break;
                const line = pending.slice(0, split); pending = pending.slice(split + 1);
                if (line.length > 64 * 1024) { complete = false; break; }
                lifecycle = parseWorkerLogLine(lifecycle, line);
            }
            if (!complete || pending.length > 64 * 1024) { complete = false; input.destroy(); break; }
        }
        // A partial last line cannot prove the final lifecycle.
        if (pending.trim()) complete = false;
    }
    const after = await lstat(path);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) complete = false;
    return { ...lifecycle, path, ino: after.ino, size: after.size, mtimeMs: after.mtimeMs,
        birthtimeMs: after.birthtimeMs, complete };
}

function subtree(root, processes) {
    const owned = new Set([root.pid]);
    for (;;) {
        const size = owned.size;
        for (const row of processes) if (owned.has(row.ppid)) owned.add(row.pid);
        if (size === owned.size) break;
    }
    return processes.filter(row => owned.has(row.pid)).sort((a, b) => a.pid - b.pid);
}
function runtimeOnly(row) {
    return /(?:^|\/)codex\s+app-server(?:\s|$)/.test(row.command)
        || /^\/Applications\/ChatGPT\.app\/Contents\/Resources\/cua_node\/bin\/node_repl(?:\s|$)/.test(row.command)
        || /\/codex-code-mode-host(?:\s|$)/.test(row.command)
        || /\/(?:happy-mcp|happyMcpStdioBridge)\.m[jc]s\s+--url\s+http:\/\/127\.0\.0\.1:\d+(?:\s|$)/.test(row.command);
}
function treeSignature(tree) {
    return hash(JSON.stringify(tree.map(({ pid, ppid, pgid, uid, startedAt, commandDigest, cpuSeconds }) =>
        ({ pid, ppid, pgid, uid, startedAt, commandDigest, cpuSeconds }))));
}
const sameLifetime = (a, b) => Boolean(a && b && a.pid === b.pid && a.startedAt === b.startedAt
    && a.commandDigest === b.commandDigest && a.uid === b.uid && a.pgid === b.pgid);

export function selectOrphanCandidate(worker, context) {
    const preserve = reason => ({ pid: worker.pid, eligible: false, reason });
    const { now, uid, processes, daemon, previous, log, sessions, protectedPids, protectedSessionIds } = context;
    if (!daemon || !Array.isArray(daemon.children)) return preserve('daemon-inventory-unavailable');
    if (!isWorker(worker) || worker.uid !== uid || worker.pgid !== worker.pid || worker.ppid !== 1) return preserve('not-owned-orphan-worker');
    if (protectedPids?.has(worker.pid) || worker.pid === daemon.pid) return preserve('protected-process');
    if (daemon.children.some(row => row.pid === worker.pid)) return preserve('daemon-tracked');
    if (!Number.isFinite(worker.startedAtMs) || now - worker.startedAtMs < DAY) return preserve('worker-younger-than-24h');
    const matches = sessions.filter(row => row.metadata?.hostPid === worker.pid);
    if (matches.length !== 1) return preserve('session-identity-unverified');
    const { sessionId, metadata } = matches[0];
    if (!sessionId || protectedSessionIds?.has(sessionId)) return preserve('protected-session');
    if (metadata.flavor !== 'codex' || metadata.startedBy !== 'daemon' || !metadata.codexThreadId
        || metadata.application || metadata.delegatedTask || metadata.personalAgentId || metadata.personalAgent
        || metadata.appId || metadata.applicationId || metadata.lifecycleState === 'archived') return preserve('special-or-unresumable-session');
    const tree = subtree(worker, processes);
    if (tree.some(row => protectedPids?.has(row.pid))) return preserve('protected-descendant');
    if (tree.some(row => row.uid !== uid || (row.pid !== worker.pid && !runtimeOnly(row)))) return preserve('unknown-descendant');
    if (!previous || !Array.isArray(previous.processes) || !Number.isFinite(previous.observedAt)
        || now - previous.observedAt < OBSERVATION_INTERVAL || now - previous.observedAt > 2 * DAY) return preserve('cpu-baseline-unavailable');
    const previousRoot = previous.processes.find(row => row.pid === worker.pid);
    if (!sameLifetime(worker, previousRoot)) return preserve('worker-lifetime-changed');
    // A new/removed child is an activity boundary, even if cumulative CPU is zero.
    const oldTree = subtree(previousRoot, previous.processes);
    if (oldTree.length !== tree.length) return preserve('descendant-set-changed');
    for (const row of tree) {
        const old = oldTree.find(old => old.pid === row.pid);
        if (!sameLifetime(row, old) || old.ppid !== row.ppid) return preserve('descendant-lifetime-changed');
        if (!Number.isFinite(row.cpuSeconds) || row.cpuSeconds !== old.cpuSeconds) return preserve('cpu-activity-observed');
    }
    if (!log?.complete || log.sessionIdAmbiguous || log.sessionId !== sessionId || log.lastLifecycle !== 'completed' || !log.idleWait) return preserve('idle-log-unverified');
    if (!Number.isFinite(log.mtimeMs) || now - log.mtimeMs < DAY) return preserve('log-active-within-24h');
    return { pid: worker.pid, sessionId, eligible: true, reason: 'audit-passed', requiresCooperativeRetirement: true,
        startedAt: worker.startedAt, commandDigest: worker.commandDigest, quietSince: log.mtimeMs,
        treeSignature: treeSignature(tree), logIdentity: JSON.stringify([log.path, log.ino, log.size, log.mtimeMs]) };
}

async function safeJson(path, limit) {
    const info = await lstat(path);
    if (!info.isFile() || info.size > limit) throw new Error('Local evidence is unavailable or oversized');
    return JSON.parse(await readFile(path, 'utf8'));
}

export async function daemonInventory(state, fetcher = fetch) {
    if (!positive(state?.pid) || !positive(state?.httpPort) || state.httpPort > 65535) throw new Error('Daemon inventory is unavailable');
    const response = await fetcher(`http://127.0.0.1:${state.httpPort}/list`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Daemon inventory is unavailable');
    const value = await responseJson(response, 4 * 1024 * 1024);
    if (!Array.isArray(value?.children) || value.children.length > 10_000
        || value.children.some(row => !positive(row?.pid) || typeof row.happySessionId !== 'string')) throw new Error('Daemon inventory is incomplete');
    return { pid: state.pid, children: value.children };
}

async function responseJson(response, limit) {
    if (!response.body?.[Symbol.asyncIterator]) return response.json();
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error('Daemon response exceeds the local evidence limit');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function capture(happyHome, protectedSessionIds) {
    const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,pgid=,uid=,lstart=,time=,args='], {
        timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    const processes = parseProcessTable(stdout);
    const self = processes.find(row => row.pid === process.pid);
    if (!self || self.uid !== process.getuid()) throw new Error('Process table is incomplete');
    const state = await safeJson(join(happyHome, 'daemon.state.json'), 64 * 1024);
    const daemon = await daemonInventory(state);
    const daemonProcess = processes.find(row => row.pid === state.pid);
    if (!daemonProcess || daemonProcess.uid !== self.uid || !/\/(?:index|happy)\.m[jc]s\s+daemon\s+start-sync(?:\s|$)/.test(daemonProcess.command)) {
        throw new Error('Daemon identity is unverified');
    }
    const protectedPids = new Set();
    for (let pid = process.pid; positive(pid) && !protectedPids.has(pid);) {
        protectedPids.add(pid); pid = processes.find(row => row.pid === pid)?.ppid;
    }
    const saved = await safeJson(join(happyHome, 'sessions.json'), 32 * 1024 * 1024);
    if (!saved.sessions || typeof saved.sessions !== 'object' || Array.isArray(saved.sessions)) throw new Error('Session identities are unavailable');
    const sessions = Object.entries(saved.sessions).map(([sessionId, row]) => ({ sessionId, metadata: row?.metadata }));
    let previous;
    try { previous = await safeJson(join(happyHome, 'worker-resource-guard', 'observation.json'), 8 * 1024 * 1024); }
    catch (error) { if (error?.code !== 'ENOENT') previous = undefined; }
    return { now: Date.now(), uid: self.uid, processes, sessions, daemon, daemonState: state, protectedPids, protectedSessionIds, previous, happyHome };
}

async function workerLog(worker, context) {
    const names = (await readdir(join(context.happyHome, 'logs'))).filter(name =>
        new RegExp(`^\\d{4}-\\d\\d-\\d\\d-\\d\\d-\\d\\d-\\d\\d-pid-${worker.pid}\\.log$`).test(name));
    const paths = [];
    for (const name of names) {
        const path = join(context.happyHome, 'logs', name); const info = await lstat(path);
        // Guard against PID reuse: the process start and the file's real creation
        // time must agree. Files copied from another lifetime stay unverified.
        if (info.isFile() && info.birthtimeMs >= worker.startedAtMs - 10_000 && info.birthtimeMs <= worker.startedAtMs + 5 * 60 * 1000) paths.push(path);
    }
    if (paths.length !== 1) return { complete: false };
    const info = await stat(paths[0]);
    if (context.now - info.mtimeMs < DAY) return { complete: false, mtimeMs: info.mtimeMs };
    if (info.size > context.logBudget.remaining) return { complete: false };
    context.logBudget.remaining -= info.size;
    return inspectWorkerLog(paths[0]);
}

async function atomicJson(path, value) {
    await mkdir(resolve(path, '..'), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
}

/** Exported dependency seam permits tests without connecting or signalling processes. */
export async function runGuard(options = {}, dependencies = {}) {
    const happyHome = resolve(options.happyHome ?? process.env.HAPPY_HOME_DIR ?? join(homedir(), '.happy'));
    const protectedSessionIds = new Set(options.protectedSessionIds ?? []);
    const read = dependencies.capture ?? (() => capture(happyHome, protectedSessionIds));
    const inspectLog = dependencies.inspectLog ?? workerLog;
    const saveObservation = dependencies.saveObservation ?? (context => atomicJson(join(happyHome, 'worker-resource-guard', 'observation.json'), {
        observedAt: context.now,
        processes: context.processes.map(({ pid, ppid, pgid, uid, startedAt, startedAtMs, cpuSeconds, commandDigest }) =>
            ({ pid, ppid, pgid, uid, startedAt, startedAtMs, cpuSeconds, commandDigest })),
    }));
    const retire = dependencies.retire ?? (async (request, context) => {
        const response = await fetch(`http://127.0.0.1:${context.daemonState.httpPort}/worker-resource-retire`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error('Cooperative retirement is unavailable');
        return responseJson(response, 64 * 1024);
    });
    const initial = await read(); const workers = [];
    const logBudget = { remaining: 64 * 1024 * 1024 };
    for (const worker of initial.processes.filter(isWorker)) {
        let selected;
        try {
            // CPU/identity/protection checks precede any potentially large log read.
            const preliminary = selectOrphanCandidate(worker, { ...initial, log: undefined });
            selected = preliminary.reason === 'idle-log-unverified'
                ? selectOrphanCandidate(worker, { ...initial, log: await inspectLog(worker, { ...initial, logBudget }) })
                : preliminary;
        }
        catch { selected = { pid: worker.pid, eligible: false, reason: 'log-unavailable' }; }
        const record = { pid: selected.pid, ...(selected.sessionId ? { sessionId: selected.sessionId } : {}),
            eligible: selected.eligible, reason: selected.reason, action: selected.eligible ? 'audit-only' : 'preserved' };
        workers.push(record);
        if (!options.apply || !selected.eligible) continue;
        try {
            const current = await read(); const currentWorker = current.processes.find(row => row.pid === selected.pid);
            if (!currentWorker) { record.action = 'preserved'; record.reason = 'worker-exited-before-handoff'; continue; }
            const rechecked = selectOrphanCandidate(currentWorker, { ...current, log: await inspectLog(currentWorker, { ...current, logBudget }) });
            if (!rechecked.eligible || selected.sessionId !== rechecked.sessionId
                || selected.treeSignature !== rechecked.treeSignature || selected.logIdentity !== rechecked.logIdentity) {
                record.action = 'preserved'; record.reason = 'evidence-changed-before-handoff'; continue;
            }
            const result = await retire({ protocol: 1, pid: selected.pid, sessionId: selected.sessionId,
                startedAt: selected.startedAt, commandDigest: selected.commandDigest,
                quietSince: selected.quietSince, observedAt: current.now }, current);
            if (result?.protocol !== 1 || result.pid !== selected.pid || result.sessionId !== selected.sessionId || result.accepted !== true) {
                record.action = 'preserved'; record.reason = 'worker-did-not-accept-retirement'; continue;
            }
            record.action = 'retirement-requested';
        } catch {
            record.action = 'preserved'; record.reason = 'cooperative-retirement-unavailable';
        }
    }
    await saveObservation(initial);
    return { protocol: 1, observedAt: initial.now, apply: Boolean(options.apply), daemonPid: initial.daemon.pid,
        policy: 'untracked-daemon-codex-24h-quiet-6h-zero-cpu-cooperative-only', workers };
}

const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
export function renderLaunchAgent({ nodePath, scriptPath, happyHome, protectedSessionIds = [] }) {
    for (const path of [nodePath, scriptPath, happyHome]) if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) throw new Error('Absolute paths are required');
    const args = [nodePath, scriptPath, '--apply', '--happy-home', happyHome, ...protectedSessionIds.flatMap(id => ['--protect-session', id])];
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>build.paws.worker-resource-guard</string>\n<key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>\n<key>StartInterval</key><integer>21600</integer>\n<key>ProcessType</key><string>Background</string>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n`;
}

async function boundedReport(happyHome, report) {
    const directory = join(happyHome, 'worker-resource-guard');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // At most one current report and one previous report; never append forever.
    const path = join(directory, 'last-report.json');
    try { await rename(path, join(directory, 'previous-report.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const summary = JSON.stringify(report).length <= 256 * 1024 ? report
        : { protocol: 1, observedAt: report.observedAt, error: 'report-size-limit', workerCount: report.workers?.length };
    await atomicJson(path, summary);
}

async function main(args) {
    const options = { apply: false, protectedSessionIds: [] };
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--apply') options.apply = true;
        else if (arg === '--happy-home' || arg === '--protect-session') {
            const value = args[++index]; if (!value || value.startsWith('--')) throw new Error(`Missing ${arg} value`);
            if (arg === '--happy-home') options.happyHome = value; else options.protectedSessionIds.push(value);
        } else throw new Error(`Unknown argument: ${arg}`);
    }
    const happyHome = resolve(options.happyHome ?? process.env.HAPPY_HOME_DIR ?? join(homedir(), '.happy'));
    try {
        const report = await runGuard(options); await boundedReport(happyHome, report);
        process.stdout.write(JSON.stringify(report) + '\n');
    } catch {
        const report = { protocol: 1, observedAt: Date.now(), apply: options.apply,
            error: 'guard-evidence-unavailable', workers: [], actionsTaken: 0 };
        await boundedReport(happyHome, report).catch(() => {});
        process.stdout.write(JSON.stringify(report) + '\n'); process.exitCode = 1;
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main(process.argv.slice(2));
}
