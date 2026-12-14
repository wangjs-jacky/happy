import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
const fixture = vi.hoisted(() => ({ file: '', failRead: false, failOpen: false, failWrite: false,
    failRename: false, failSync: false, failReadback: false, renamed: false, opened: [] as string[] }));
vi.mock('@/configuration', () => ({ configuration: { get sessionsFile() { return fixture.file; } } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('node:fs', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs')>();
    const failure = (code: string) => Object.assign(new Error('injected filesystem failure'), { code });
    return { ...fs,
        readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
            if (String(args[0]) === fixture.file) {
                if (fixture.failRead) throw failure('EACCES');
                if (fixture.failReadback && fixture.renamed) return '{"sessions":{}}';
            }
            return fs.readFileSync(...args);
        },
        openSync: (...args: Parameters<typeof fs.openSync>) => {
            if (String(args[0]).startsWith(fixture.file + '.')) {
                fixture.opened.push(String(args[0])); if (fixture.failOpen) throw failure('EROFS');
            }
            return fs.openSync(...args);
        },
        writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
            if (fixture.failWrite) throw failure('EIO'); return fs.writeFileSync(...args);
        },
        fsyncSync: (...args: Parameters<typeof fs.fsyncSync>) => {
            if (fixture.failSync) throw failure('EIO'); return fs.fsyncSync(...args);
        },
        renameSync: (...args: Parameters<typeof fs.renameSync>) => {
            if (fixture.failRename) throw failure('EIO');
            fs.renameSync(...args); fixture.renamed = true;
        },
    };
});
import { readPersistedSessions, persistSession, type PersistedSession } from './persistence';
import { logger } from '@/ui/logger';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const DAY = 86_400_000;
let home: string;
const session = (savedAt = NOW): PersistedSession => ({ encryptionKey: Buffer.alloc(32, 1).toString('base64'),
    encryptionVariant: 'dataKey', seq: 17, metadataVersion: 3, agentStateVersion: 2, savedAt,
    metadata: { flavor: 'codex', startedBy: 'daemon', hostPid: 1234, machineId: 'machine', path: '/work', codexThreadId: 'native-thread' } as PersistedSession['metadata'] });
const sleeping = (state: 'hibernating' | 'hibernated' = 'hibernated') => {
    const value = session(NOW - 30 * DAY);
    value.metadata.workerLifecycle = { state, token: 'checkpoint-token', pid: 1234, since: NOW - 30 * DAY,
        reason: 'idle-timeout', resumeAfterSeq: 17, processIdentity: { startedAt: 'Tue Nov 3 12:00:00 2026', commandDigest: '1'.repeat(64) } };
    return value;
};
beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    home = await mkdtemp('/tmp/persistence-sessions-'); fixture.file = join(home, 'sessions.json');
    fixture.failRead = false; fixture.failOpen = false; fixture.failWrite = false; fixture.failRename = false;
    fixture.failSync = false; fixture.failReadback = false; fixture.renamed = false; fixture.opened = [];
    vi.mocked(logger.debug).mockClear();
});
afterEach(async () => { vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });
const seed = (sessions: Record<string, unknown>, extra: Record<string, unknown> = {}) => writeFile(fixture.file, JSON.stringify({ ...extra, sessions }), { mode: 0o600 });

describe('durable sleeping session checkpoints', () => {
    it.each(['hibernating', 'hibernated'] as const)('retains a valid30day native %s checkpoint while pruning ordinary caches', async state => {
        await seed({ sleeper: sleeping(state), old: session(NOW - 30 * DAY), current: session() });
        expect(Object.keys(readPersistedSessions())).toEqual(['sleeper', 'current']);
        expect(readPersistedSessions({ strict: true }).sleeper).toEqual(sleeping(state));
    });

    it('an unrelated session write preserves the sleeping key/cursor and unknown index fields', async () => {
        await seed({ sleeper: sleeping(), old: session(NOW - 30 * DAY) }, { schemaVersion: 2, retainedHint: 'future-format-field' });
        persistSession('unrelated', session(), { strict: true });
        const saved = JSON.parse(await readFile(fixture.file, 'utf8'));
        expect(saved.sessions.sleeper).toEqual(sleeping());
        expect(saved.sessions.old).toBeUndefined(); expect(saved.sessions.unrelated).toEqual(session());
        expect(saved.schemaVersion).toBe(2); expect(saved.retainedHint).toBe('future-format-field');
    });

    it('retains a legacy checkpoint without the optional process identity and keeps the ordinary14day boundary', async () => {
        const value = sleeping(); value.encryptionVariant = 'legacy'; delete value.metadata.workerLifecycle!.processIdentity;
        await seed({ sleeper: value, expired: session(NOW - 14 * DAY), recent: session(NOW - 14 * DAY + 1) });
        expect(Object.keys(readPersistedSessions({ strict: true }))).toEqual(['sleeper', 'recent']);
    });

    it.each([
        ['archived', (value: PersistedSession) => { value.metadata.lifecycleState = 'archived'; }],
        ['archive requested', (value: PersistedSession) => { value.metadata.lifecycleState = 'archiveRequested'; }],
        ['different agent', (value: PersistedSession) => { value.metadata.flavor = 'claude'; }],
        ['non-daemon', (value: PersistedSession) => { value.metadata.startedBy = 'terminal'; }],
        ['no native thread', (value: PersistedSession) => { delete value.metadata.codexThreadId; }],
        ['missing machine', (value: PersistedSession) => { delete value.metadata.machineId; }],
        ['missing directory', (value: PersistedSession) => { value.metadata.path = ''; }],
        ['application', (value: PersistedSession) => { value.metadata.application = { appId: 'personal', bindingId: 'binding' }; }],
        ['delegated task', (value: PersistedSession) => { (value.metadata as any).delegatedTask = { taskId: 'task' }; }],
        ['deleted conversation', (value: PersistedSession) => { (value.metadata as any).conversationDeletePlan = { id: 'deleted' }; }],
        ['wrong host PID', (value: PersistedSession) => { value.metadata.hostPid = 5678; }],
        ['empty token', (value: PersistedSession) => { value.metadata.workerLifecycle!.token = ''; }],
        ['missing marker', (value: PersistedSession) => { delete value.metadata.workerLifecycle; }],
        ['negative cursor', (value: PersistedSession) => { value.metadata.workerLifecycle!.resumeAfterSeq = -1; }],
        ['cursor beyond retained checkpoint', (value: PersistedSession) => { value.metadata.workerLifecycle!.resumeAfterSeq = 18; }],
        ['invalid state', (value: PersistedSession) => { (value.metadata.workerLifecycle as any).state = 'anything'; }],
        ['invalid reason', (value: PersistedSession) => { (value.metadata.workerLifecycle as any).reason = 'anything'; }],
        ['invalid date', (value: PersistedSession) => { value.metadata.workerLifecycle!.since = -1; }],
        ['future date', (value: PersistedSession) => { value.metadata.workerLifecycle!.since = NOW + DAY; }],
        ['invalid lifetime', (value: PersistedSession) => { value.metadata.workerLifecycle!.processIdentity!.commandDigest = 'bad'; }],
        ['invalid encryption', (value: PersistedSession) => { value.encryptionKey = 'not-a-session-key'; }],
    ] as const)('does not grant a TTL exception for %s', async (_name, mutate) => {
        const value = sleeping(); mutate(value); await seed({ old: value });
        expect(readPersistedSessions()).toEqual({});
    });
});

describe('strict atomic session persistence', () => {
    it('treats only ENOENT as an empty index and writes private unique temporary files', async () => {
        expect(readPersistedSessions({ strict: true })).toEqual({});
        persistSession('one', session(), { strict: true }); persistSession('two', session(), { strict: true });
        expect((await stat(fixture.file)).mode & 0o777).toBe(0o600);
        expect(fixture.opened).toHaveLength(2); expect(new Set(fixture.opened).size).toBe(2);
        expect(await readdir(home)).toEqual(['sessions.json']);
        expect(Object.keys(readPersistedSessions({ strict: true }))).toEqual(['one', 'two']);
    });

    it.each(['failRead', 'failOpen', 'failWrite', 'failRename', 'failSync'] as const)('propagates %s and preserves original bytes before atomic replacement', async field => {
        await seed({ original: sleeping() }); const before = await readFile(fixture.file);
        fixture[field] = true;
        expect(() => persistSession('new', session(), { strict: true })).toThrow('injected filesystem failure');
        expect(await readFile(fixture.file)).toEqual(before); expect(await readdir(home)).toEqual(['sessions.json']);
    });

    it.each(['{not valid secret-session-key-json', '{}', '{"sessions":[]}', '{"sessions":{"bad":null}}'])('strictly rejects corrupt existing data without overwriting it', async contents => {
        await writeFile(fixture.file, contents);
        expect(() => readPersistedSessions({ strict: true })).toThrow();
        expect(() => persistSession('new', session(), { strict: true })).toThrow();
        expect(await readFile(fixture.file, 'utf8')).toBe(contents); expect(await readdir(home)).toEqual(['sessions.json']);
    });

    it('keeps the default call quiet while preserving a corrupt existing index', async () => {
        const original = '{"sessions": "sensitive-session-key-material"'; await writeFile(fixture.file, original);
        expect(() => persistSession('new', session())).not.toThrow();
        expect(readPersistedSessions()).toEqual({}); expect(await readFile(fixture.file, 'utf8')).toBe(original);
        expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain('sensitive-session-key-material');
    });

    it('keeps quiet filesystem failures quiet and leaves the original index and no temporary files', async () => {
        await seed({ original: sleeping() }); const before = await readFile(fixture.file);
        fixture.failWrite = true;
        expect(() => persistSession('new', session())).not.toThrow();
        expect(await readFile(fixture.file)).toEqual(before); expect(await readdir(home)).toEqual(['sessions.json']);
    });

    it('strict reads propagate permission failures while default reads remain quiet', async () => {
        await seed({ original: sleeping() }); fixture.failRead = true;
        expect(() => readPersistedSessions({ strict: true })).toThrow('injected filesystem failure');
        expect(readPersistedSessions()).toEqual({});
    });

    it('does not acknowledge a target missing from the strict readback', async () => {
        await seed({ original: sleeping() }); fixture.failReadback = true;
        expect(() => persistSession('new', session(), { strict: true })).toThrow(/readback|checkpoint/i);
        fixture.failReadback = false;
        expect(JSON.parse(await readFile(fixture.file, 'utf8')).sessions.original).toEqual(sleeping());
    });

    it('rejects an invalid serialized checkpoint before replacing the existing index', async () => {
        await seed({ original: sleeping() }); const before = await readFile(fixture.file);
        const value = { ...session(), toJSON: () => null } as PersistedSession;
        expect(() => persistSession('new', value, { strict: true })).toThrow();
        expect((await readFile(fixture.file)).equals(before)).toBe(true); expect(await readdir(home)).toEqual(['sessions.json']);
    });
});
