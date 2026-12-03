import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyCodexReconnectUpdate, mergeReconnectMetadata } from './reconnectMetadata';

afterEach(() => vi.restoreAllMocks());

describe('mergeReconnectMetadata', () => {
    it('hydrates the persisted Codex cursor before replay while retaining process-local identity', () => {
        vi.spyOn(Date, 'now').mockReturnValue(1234);
        const result = mergeReconnectMetadata({
            path: '/project',
            host: 'mac-mini',
            homeDir: '/Users/test',
            happyHomeDir: '/Users/test/.happy',
            happyLibDir: '/happy',
            happyToolsDir: '/happy/tools',
            hostPid: 99,
            startedFromDaemon: true,
            startedBy: 'daemon',
        }, JSON.stringify({
            path: '/project',
            host: 'mac-mini',
            homeDir: '/Users/test',
            happyHomeDir: '/Users/test/.happy',
            happyLibDir: '/happy',
            happyToolsDir: '/happy/tools',
            hostPid: 12,
            lifecycleState: 'archived',
            codexThreadId: 'thread-1',
            codexSyncCursor: { threadId: 'thread-1', turnId: 'turn-7' },
        }));

        expect(result).toMatchObject({
            hostPid: 99,
            lifecycleState: 'running',
            lifecycleStateSince: 1234,
            codexThreadId: 'thread-1',
            codexSyncCursor: { threadId: 'thread-1', turnId: 'turn-7' },
        });
    });

    it('uses local metadata when the daemon payload is malformed', () => {
        const local = {
            path: '/project',
            host: 'mac-mini',
            homeDir: '/Users/test',
            happyHomeDir: '/Users/test/.happy',
            happyLibDir: '/happy',
            happyToolsDir: '/happy/tools',
        };
        expect(mergeReconnectMetadata(local, '{bad json')).toBe(local);
    });

    it('retains the frozen checkpoint while hydrating the replacement process identity', () => {
        const local = { path: '/project', host: 'mac', homeDir: '/home', happyHomeDir: '/happy', happyLibDir: '/lib',
            happyToolsDir: '/tools', hostPid: 200, startedBy: 'daemon' as const };
        const workerLifecycle = { state: 'hibernating', token: 'sleep-7', pid: 99, since: 10, reason: 'idle-timeout', resumeAfterSeq: 17 };
        const hydrated = mergeReconnectMetadata(local, JSON.stringify({ ...local, hostPid: 99, workerLifecycle,
            codexThreadId: 'original-thread', codexSyncCursor: { threadId: 'original-thread', turnId: 'original-turn' } }));
        expect(hydrated.hostPid).toBe(200);
        expect(hydrated.workerLifecycle).toEqual(workerLifecycle);
        expect(hydrated.codexSyncCursor).toEqual({ threadId: 'original-thread', turnId: 'original-turn' });
        const applied = applyCodexReconnectUpdate(hydrated, hydrated);
        expect(applied.workerLifecycle).toBeUndefined();
        expect(applied.codexThreadId).toBe('original-thread');
        expect(applied.codexSyncCursor).toEqual(hydrated.codexSyncCursor);
    });

    it.each(['archived', 'archiveRequested', 'different-token', 'missing-token'])('refuses automatic wake after %s supersedes the checkpoint', scenario => {
        const worker = { path: '/project', host: 'mac', homeDir: '/home', happyHomeDir: '/happy', happyLibDir: '/lib',
            happyToolsDir: '/tools', hostPid: 200, startedBy: 'daemon' as const };
        const current = { ...worker, hostPid: 99, lifecycleState: 'running', workerLifecycle: {
            state: 'hibernating' as const, token: 'sleep-1', pid: 99, since: 10, reason: 'idle-timeout' as const, resumeAfterSeq: 17,
        } };
        if (scenario === 'archived' || scenario === 'archiveRequested') current.lifecycleState = scenario;
        if (scenario === 'different-token') current.workerLifecycle.token = 'sleep-2';
        if (scenario === 'missing-token') delete (current as { workerLifecycle?: unknown }).workerLifecycle;
        expect(() => applyCodexReconnectUpdate(current, worker, 'sleep-1')).toThrow();
        expect(current.hostPid).toBe(99);
        expect(current.lifecycleState).toBe(['archived', 'archiveRequested'].includes(scenario) ? scenario : 'running');
    });

    it('accepts only the exact automatic wake checkpoint and retains replay identity', () => {
        const worker = { path: '/project', host: 'mac', homeDir: '/home', happyHomeDir: '/happy', happyLibDir: '/lib',
            happyToolsDir: '/tools', hostPid: 200, startedBy: 'daemon' as const };
        const current = { ...worker, hostPid: 99, lifecycleState: 'running', codexThreadId: 'original-thread',
            codexSyncCursor: { threadId: 'original-thread', turnId: 'last-completed-turn' }, workerLifecycle: {
                state: 'hibernating' as const, token: 'sleep-1', pid: 99, since: 10, reason: 'idle-timeout' as const, resumeAfterSeq: 17,
            } };
        expect(applyCodexReconnectUpdate(current, worker, 'sleep-1')).toMatchObject({ hostPid: 200,
            lifecycleState: 'running', codexThreadId: 'original-thread', codexSyncCursor: current.codexSyncCursor, workerLifecycle: undefined });
        expect(current.workerLifecycle.token).toBe('sleep-1');
    });
});
