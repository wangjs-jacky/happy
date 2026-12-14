import * as React from 'react';
import {
    DEFAULT_STEWARD_CONFIG,
    STEWARD_PROTOCOL_VERSION,
    createEmptyStewardUsageBucket,
    type StewardJudgmentRecord,
    type StewardMemoryRule,
    type StewardStateSnapshot,
    type StewardUsageStats,
} from '@slopus/happy-wire';
import { getRuntimeAccountSelection } from '@/auth/accountRuntime';

export interface StewardMachineCache {
    snapshot: StewardStateSnapshot;
    sessionMutedById: Record<string, boolean>;
    sessionLogsById: Record<string, StewardJudgmentRecord[]>;
    updatedAt: number;
}

const emptyStats = (): StewardUsageStats => ({
    today: createEmptyStewardUsageBucket(),
    last7d: createEmptyStewardUsageBucket(),
    all: createEmptyStewardUsageBucket(),
});

export function createDefaultStewardSnapshot(): StewardStateSnapshot {
    return {
        protocolVersion: STEWARD_PROTOCOL_VERSION,
        revision: 0,
        config: { ...DEFAULT_STEWARD_CONFIG, thresholds: { ...DEFAULT_STEWARD_CONFIG.thresholds } },
        sessionMuted: false,
        recentLogs: [],
        memories: [],
        stats: emptyStats(),
    };
}

function cacheKey(machineId: string): string {
    try {
        const account = getRuntimeAccountSelection();
        return `${account?.key ?? 'default'}::${machineId}`;
    } catch {
        return `default::${machineId}`;
    }
}

let cacheByMachine: Record<string, StewardMachineCache> = {};
const listeners = new Set<() => void>();

function emit(): void {
    listeners.forEach(listener => listener());
}

export function subscribeStewardStore(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function getStewardMachineCache(machineId?: string | null): StewardMachineCache | null {
    if (!machineId) return null;
    return cacheByMachine[cacheKey(machineId)] ?? null;
}

export function applyStewardSnapshot(machineId: string, snapshot: StewardStateSnapshot, sessionId?: string): void {
    const key = cacheKey(machineId);
    const prev = cacheByMachine[key];
    // Monotonic revision guard: never let an older in-flight snapshot overwrite newer writes (P2-2).
    if (prev && snapshot.revision < prev.snapshot.revision) {
        return;
    }
    const nextMuted = { ...(prev?.sessionMutedById ?? {}) };
    const nextSessionLogs = { ...(prev?.sessionLogsById ?? {}) };
    if (sessionId) {
        nextMuted[sessionId] = snapshot.sessionMuted;
        nextSessionLogs[sessionId] = snapshot.recentLogs;
    }
    cacheByMachine = {
        ...cacheByMachine,
        [key]: {
            snapshot,
            sessionMutedById: nextMuted,
            sessionLogsById: nextSessionLogs,
            updatedAt: Date.now(),
        },
    };
    emit();
}

export function applyStewardRecordUpdate(
    machineId: string,
    record: StewardJudgmentRecord,
    stats?: StewardUsageStats,
    memory?: StewardMemoryRule,
    revision?: number,
): void {
    const key = cacheKey(machineId);
    const prev = cacheByMachine[key];
    // Reject stale or already-superseded incremental updates so an older response (e.g. r6)
    // can never clobber a newer snapshot (e.g. r7) (P2-4).
    if (prev && typeof revision === 'number' && revision <= prev.snapshot.revision) {
        return;
    }
    const baseSnapshot = prev?.snapshot ?? createDefaultStewardSnapshot();
    const upsertLog = (list: StewardJudgmentRecord[]) => {
        const idx = list.findIndex(item => item.id === record.id);
        if (idx >= 0) {
            const copy = [...list];
            copy[idx] = record;
            return copy;
        }
        return [record, ...list].slice(0, 30);
    };
    const nextMemories = memory
        ? [memory, ...baseSnapshot.memories.filter(item => item.id !== memory.id)]
        : baseSnapshot.memories;
    // Advance cached revision so an older in-flight get_state snapshot cannot clobber live updates (P2-4).
    const nextRevision = typeof revision === 'number'
        ? Math.max(baseSnapshot.revision, revision)
        : baseSnapshot.revision;
    const nextSnapshot: StewardStateSnapshot = {
        ...baseSnapshot,
        revision: nextRevision,
        recentLogs: upsertLog(baseSnapshot.recentLogs),
        memories: nextMemories,
        ...(stats ? { stats } : {}),
    };
    const prevSessionLogs = prev?.sessionLogsById[record.sessionId] ?? [];
    cacheByMachine = {
        ...cacheByMachine,
        [key]: {
            snapshot: nextSnapshot,
            sessionMutedById: { ...(prev?.sessionMutedById ?? {}) },
            sessionLogsById: {
                ...(prev?.sessionLogsById ?? {}),
                [record.sessionId]: upsertLog(prevSessionLogs),
            },
            updatedAt: Date.now(),
        },
    };
    emit();
}

export function resetStewardStore(): void {
    cacheByMachine = {};
    emit();
}

export function useStewardMachineCache(machineId?: string | null): StewardMachineCache | null {
    return React.useSyncExternalStore(
        subscribeStewardStore,
        () => getStewardMachineCache(machineId),
        () => null,
    );
}
