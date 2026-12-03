import { describe, expect, it, vi } from 'vitest';
import type { Metadata } from '@/api/types';
import { restoreAutomaticWakeMetadata, retainFailedAutomaticWake } from './automaticWakeStartup';

const marker = { state: 'hibernating' as const, token: 'sleep-1', pid: 12, since: 1,
    reason: 'idle-timeout' as const, resumeAfterSeq: 17 };
const source = { path: '/project', host: 'mac', homeDir: '/home', happyHomeDir: '/happy', happyLibDir: '/lib', happyToolsDir: '/tools',
    flavor: 'codex', machineId: 'machine', hostPid: 12, codexThreadId: 'thread', workerLifecycle: marker } as Metadata;

describe('failed automatic Codex startup checkpoint', () => {
    it('restores the original token and frozen receive cursor with the failed worker lifetime', () => {
        const restored = restoreAutomaticWakeMetadata(source, source, marker, 99, false);
        expect(restored).toMatchObject({ hostPid: 99, codexThreadId: 'thread', workerLifecycle: {
            state: 'hibernated', token: 'sleep-1', pid: 99, resumeAfterSeq: 17,
        } });
        expect(source.hostPid).toBe(12);
    });

    it('replaces the original lifetime with the failed replacement worker identity even when its PID is reused', () => {
        const originalIdentity = { startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: 'a'.repeat(64) };
        const workerIdentity = { startedAt: 'Tue Dec 1 00:00:00 2026', commandDigest: 'b'.repeat(64) };
        const durableMarker = { ...marker, processIdentity: originalIdentity };
        const durable = { ...source, workerLifecycle: durableMarker };
        const restored = restoreAutomaticWakeMetadata(durable, durable, durableMarker, marker.pid, false, workerIdentity);
        expect(restored.workerLifecycle?.processIdentity).toEqual(workerIdentity);
        expect(durable.workerLifecycle.processIdentity).toEqual(originalIdentity);
        expect(restoreAutomaticWakeMetadata(durable, durable, durableMarker, marker.pid, false)).toBe(durable);
    });

    it('does not checkpoint a reused PID when its replacement identity was never captured', async () => {
        const durableMarker = { ...marker, processIdentity: { startedAt: 'Mon Nov 30 00:00:00 2026', commandDigest: 'a'.repeat(64) } };
        const durable = { ...source, workerLifecycle: durableMarker };
        let current = durable;
        const checkpoint = vi.fn();
        await expect(retainFailedAutomaticWake({ session: { getMetadata: () => current,
            updateMetadataAndAwait: async update => { current = update(current) as typeof durable; } },
            source: durable, marker: durableMarker, workerPid: marker.pid, readyConsumed: false, checkpoint })).resolves.toBe(false);
        expect(checkpoint).not.toHaveBeenCalled();
    });

    it.each(['archived', 'archiveRequested', 'new-token', 'new-host', 'new-thread', 'new-machine', 'removed-marker', 'delete-plan'])
        ('does not restore over a superseding %s', scenario => {
            const current = { ...source, workerLifecycle: { ...marker } };
            if (scenario === 'archived' || scenario === 'archiveRequested') current.lifecycleState = scenario;
            if (scenario === 'new-token') current.workerLifecycle.token = 'sleep-2';
            if (scenario === 'new-host') current.hostPid = 111;
            if (scenario === 'new-thread') current.codexThreadId = 'other';
            if (scenario === 'new-machine') current.machineId = 'other';
            if (scenario === 'removed-marker') delete (current as { workerLifecycle?: unknown }).workerLifecycle;
            if (scenario === 'delete-plan') Object.assign(current, { conversationDeletePlan: { sessionIds: ['session'] } });
            expect(restoreAutomaticWakeMetadata(current, source, marker, 99, false)).toBe(current);
        });

    it('only rolls back a consumed ready checkpoint while the same worker still owns the session', () => {
        const consumed = { ...source, hostPid: 99, workerLifecycle: undefined };
        expect(restoreAutomaticWakeMetadata(consumed, source, marker, 99, true).workerLifecycle?.token).toBe(marker.token);
        expect(restoreAutomaticWakeMetadata({ ...consumed, hostPid: 100 }, source, marker, 99, true).workerLifecycle).toBeUndefined();
    });

    it('awaits the server checkpoint before retaining it locally and never substitutes an advanced receive cursor', async () => {
        let current = source;
        const order: string[] = [];
        const checkpoint = vi.fn(async (metadata: Metadata, cursor: number) => {
            order.push('daemon-checkpoint');
            expect(metadata.workerLifecycle?.pid).toBe(99);
            expect(cursor).toBe(17);
        });
        const result = await retainFailedAutomaticWake({
            session: { getMetadata: () => current, updateMetadataAndAwait: async update => {
                current = update(current); order.push('server-ack');
            } }, source, marker, workerPid: 99, readyConsumed: false, checkpoint,
        });
        expect(result).toBe(true);
        expect(order).toEqual(['server-ack', 'daemon-checkpoint']);
    });

    it('does not publish a local checkpoint after a lifecycle conflict or missing server acknowledgement', async () => {
        const checkpoint = vi.fn();
        await expect(retainFailedAutomaticWake({ session: { getMetadata: () => source,
            updateMetadataAndAwait: async () => { throw new Error('offline'); } }, source, marker, workerPid: 99,
            readyConsumed: false, checkpoint })).rejects.toThrow('offline');
        expect(checkpoint).not.toHaveBeenCalled();
        const archived = { ...source, lifecycleState: 'archived' };
        await expect(retainFailedAutomaticWake({ session: { getMetadata: () => archived,
            updateMetadataAndAwait: async update => { update(archived); } }, source, marker, workerPid: 99,
            readyConsumed: false, checkpoint })).resolves.toBe(false);
        expect(checkpoint).not.toHaveBeenCalled();
    });
});
