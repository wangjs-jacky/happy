import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasLocalLedger, validAcpId } from './sessionLedger';
import { takeAcpWake } from './idleSession';
import { readHibernatedWorkerMarker } from '@/daemon/hibernatedSessionWake';
import { buildResumeLaunch } from '@/resume/handleResumeCommand';
import type { Metadata } from '@/api/types';
import * as ledger from './sessionLedger';

const id = '0a07deb2-beef-42df-b4ea-184e9cc22678';
const metadata = { path: '/test', flavor: 'antigravity', startedBy: 'daemon', hostPid: 42, machineId: 'mac',
    acpSessionId: id, workerLifecycle: { state: 'hibernating', token: 'wake', pid: 42, since: 100, reason: 'idle-timeout', resumeAfterSeq: 9 },
} as Metadata;
const env = (): NodeJS.ProcessEnv => ({
    HAPPY_RECONNECT_WORKER_TOKEN: 'wake', HAPPY_RECONNECT_RECEIVE_SEQ: '9',
    HAPPY_RECONNECT_SESSION_ID: 'paws', HAPPY_RECONNECT_METADATA_VERSION: '3', HAPPY_RECONNECT_AGENT_STATE_VERSION: '1',
    HAPPY_RECONNECT_SEQ: '12', HAPPY_RECONNECT_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    HAPPY_RECONNECT_ENCRYPTION_VARIANT: 'dataKey', HAPPY_RECONNECT_METADATA_JSON: JSON.stringify(metadata),
});
afterEach(() => { vi.restoreAllMocks(); });
describe('Antigravity ledger sleep', () => {
    it('rejects an unsafe id, missing, empty or linked ledger', () => {
        const home = mkdtempSync(join(tmpdir(), 'acp-ledger-'));
        try {
            const dir = join(home, '.gemini/antigravity-cli/conversations');
            mkdirSync(dir, { recursive: true });
            expect(validAcpId('../' + id)).toBe(false);
            expect(hasLocalLedger(id, home)).toBe(false);
            const db = join(dir, id + '.db');
            writeFileSync(db, '');
            expect(hasLocalLedger(id, home)).toBe(false);
            writeFileSync(db, 'not a database'.repeat(30));
            expect(hasLocalLedger(id, home)).toBe(false);
            writeFileSync(db, 'SQLite format 3\0' + '\0'.repeat(100));
            expect(hasLocalLedger(id, home)).toBe(true);
            const other = id.replace('beef', 'bead');
            symlinkSync(db, join(dir, other + '.db'));
            expect(hasLocalLedger(other, home)).toBe(false);
        } finally { rmSync(home, { recursive: true, force: true }); }
    });
    it('keeps unbound, archived and delegated sessions out of automatic wake', () => {
        expect(readHibernatedWorkerMarker(metadata, 'mac')?.token).toBe('wake');
        for (const changes of [{ acpSessionId: '' }, { lifecycleState: 'archived' }, { delegatedTask: {} }, { machineId: 'elsewhere' }]) {
            expect(readHibernatedWorkerMarker({ ...metadata, ...changes } as Metadata, 'mac')).toBeUndefined();
        }
    });
    it('uses a frozen receive cursor, not the latest server sequence, and consumes the reconnect environment', () => {
        vi.spyOn(ledger, 'hasLocalLedger').mockReturnValue(true);
        const e = env();
        expect(takeAcpWake(metadata, null, e)).toMatchObject({ id: 'paws', seq: 9, metadata: { acpSessionId: id } });
        expect(e).toEqual({});
        expect(buildResumeLaunch({ id: 'paws', active: true, metadata }, { startedBy: 'daemon' }).args)
            .toEqual(['acp', 'antigravity', '--started-by', 'daemon']);
    });
    it('fails closed on mismatched checkpoint, rather than silently opening a different conversation', () => {
        vi.spyOn(ledger, 'hasLocalLedger').mockReturnValue(true);
        const missing = env();
        delete missing.HAPPY_RECONNECT_WORKER_TOKEN;
        expect(() => takeAcpWake(metadata, null, missing)).toThrow();
        expect(missing).toEqual({});
        const e = { ...env(), HAPPY_RECONNECT_WORKER_TOKEN: 'other' };
        expect(() => takeAcpWake(metadata, null, e)).toThrow();
        expect(e).toEqual({});
    });
});
