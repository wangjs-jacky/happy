import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Metadata } from '@/api/types';
import { WorkerIdleLifecycle } from '@/daemon/workerLifecycle';
import { retireIdleCodexWorker } from './idleRetirement';
import { createCodexIdleMetadataEligibility } from './idleMetadata';

const idleMs = 4 * 60 * 60 * 1000;
const ordinary = { path: '/project', host: 'mac', homeDir: '/home', happyHomeDir: '/happy', happyLibDir: '/lib', happyToolsDir: '/tools',
    startedBy: 'daemon', flavor: 'codex', codexThreadId: 'durable-thread' } as Metadata;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function worker(initial: Metadata = ordinary, launchRequestId?: string) {
    const directory = await mkdtemp(join(tmpdir(), 'paws-idle-candidate-'));
    const path = join(directory, 'rollout.jsonl');
    await writeFile(path, JSON.stringify({ type: 'session_meta', payload: { id: ordinary.codexThreadId } }) + '\n'
        + JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n');
    const eligible = createCodexIdleMetadataEligibility(initial, launchRequestId);
    let metadata = initial;
    const effects: string[] = [];
    let retirement: Promise<boolean> | undefined;
    const lifecycle = new WorkerIdleLifecycle({ idleMs, retire: () => {
        retirement = retireIdleCodexWorker({ idle: () => eligible(metadata),
            freeze: () => { effects.push('freeze'); }, cancel: () => { effects.push('cancel'); }, cursor: () => 17,
            prepare: async () => { effects.push('prepare'); return (await stat(path)).isFile(); },
            persist: async cursor => { effects.push(`persist:${cursor}`); },
            retain: async () => { effects.push('retain'); }, exit: () => { effects.push('exit'); },
        });
        return retirement;
    } });
    const update = (next = metadata) => { metadata = next; lifecycle.update(eligible(metadata)); };
    update();
    cleanups.push(async () => { lifecycle.dispose(); await rm(directory, { recursive: true, force: true }); });
    return { lifecycle, effects, update, setMetadata: (next: Metadata) => { metadata = next; },
        retirement: () => retirement, eligible };
}

describe('Codex idle metadata ownership', () => {
    it.each([{ crossAgentRequestId: 'pending-root-commit' }, { continuationOfSessionId: 'legacy-source' }, { crossAgentRequestId: '' }])
        ('retains a continuation with durable completed history under timeout and LRU (%j)', async binding => {
            vi.useFakeTimers();
            const fixture = await worker({ ...ordinary, ...binding });
            await vi.advanceTimersByTimeAsync(idleMs * 2);
            expect(await fixture.lifecycle.request(fixture.lifecycle.snapshot().revision, 'idle-limit')).toBe(false);
            expect(fixture.lifecycle.snapshot().phase).toBe('busy');
            expect(fixture.effects).toEqual([]);
        });

    it.each(['idle-timeout', 'idle-limit'] as const)('still retires an ordinary idle worker through %s', async reason => {
        vi.useFakeTimers();
        const fixture = await worker();
        if (reason === 'idle-timeout') {
            await vi.advanceTimersByTimeAsync(idleMs);
            expect(await fixture.retirement()).toBe(true);
        } else expect(await fixture.lifecycle.request(fixture.lifecycle.snapshot().revision, reason)).toBe(true);
        expect(fixture.effects).toEqual(['freeze', 'prepare', 'persist:17', 'retain', 'exit']);
    });

    it('retains the initial launch binding after old clients remove its metadata', async () => {
        vi.useFakeTimers();
        const fixture = await worker(ordinary, 'initial-launch-request');
        fixture.update({ ...ordinary });
        await vi.advanceTimersByTimeAsync(idleMs);
        expect(await fixture.lifecycle.request(fixture.lifecycle.snapshot().revision, 'idle-limit')).toBe(false);
        expect(fixture.effects).toEqual([]);
    });

    it('retains an initial hydrated continuation binding after its metadata disappears', async () => {
        vi.useFakeTimers();
        const fixture = await worker({ ...ordinary, continuationOfSessionId: 'resumed-source' });
        fixture.update({ ...ordinary });
        await vi.advanceTimersByTimeAsync(idleMs);
        expect(fixture.effects).toEqual([]);
    });

    it('keeps a later observed binding for the worker lifetime even after removal', async () => {
        vi.useFakeTimers();
        const fixture = await worker();
        fixture.update({ ...ordinary, crossAgentRequestId: 'later-bound-request' });
        fixture.update({ ...ordinary });
        await vi.advanceTimersByTimeAsync(idleMs);
        expect(await fixture.lifecycle.request(fixture.lifecycle.snapshot().revision, 'idle-limit')).toBe(false);
        expect(fixture.effects).toEqual([]);
    });

    it('rechecks continuation ownership before a previously armed LRU request can freeze input', async () => {
        const fixture = await worker();
        fixture.setMetadata({ ...ordinary, crossAgentRequestId: 'arrived-before-retirement' });
        expect(await fixture.lifecycle.request(fixture.lifecycle.snapshot().revision, 'idle-limit')).toBe(false);
        expect(fixture.effects).toEqual([]);
    });

    it.each([{ startedBy: 'terminal' }, { codexThreadId: undefined }, { application: { appId: 'app', bindingId: 'binding' } },
        { delegatedTask: { taskId: 'task', parentSessionId: 'parent' } }])('preserves existing ownership guards (%j)', metadata => {
            expect(createCodexIdleMetadataEligibility(ordinary)({ ...ordinary, ...metadata } as Metadata)).toBe(false);
        });
});
