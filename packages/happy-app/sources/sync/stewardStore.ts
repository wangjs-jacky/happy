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
    sessionMuteRevisionById: Record<string, number>;
    sessionLogsRevisionById: Record<string, number>;
    hasSnapshot: boolean;
    updatedAt: number;
}

export interface ApplyStewardSnapshotResult {
    machineApplied: boolean;
    sessionApplied: boolean;
    needsSessionRefresh: boolean;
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

export function applyStewardSnapshot(
    machineId: string,
    snapshot: StewardStateSnapshot,
    sessionId?: string,
): ApplyStewardSnapshotResult {
    const key = cacheKey(machineId);
    const prev = cacheByMachine[key];
    // Monotonic revision guard for machine-wide state, while tracking per-session mute & logs
    // independently so B's r7 update never drops A's r6 sessionMuted and A's r6 snapshot never
    // wipes A's r7 incremental log update (R4 P2-2).
    const machineApplied = !prev || snapshot.revision >= prev.snapshot.revision;
    const prevMuteRev = sessionId ? prev?.sessionMuteRevisionById[sessionId] : undefined;
    const prevLogsRev = sessionId ? prev?.sessionLogsRevisionById[sessionId] : undefined;
    const muteApplied = Boolean(sessionId && (prevMuteRev === undefined || snapshot.revision >= prevMuteRev));
    const logsApplied = Boolean(sessionId && (prevLogsRev === undefined || snapshot.revision >= prevLogsRev));
    const sessionApplied = muteApplied || logsApplied;
    const needsSessionRefresh = Boolean(sessionId && prev && snapshot.revision < prev.snapshot.revision);

    if (!machineApplied && !sessionApplied) {
        return { machineApplied: false, sessionApplied: false, needsSessionRefresh };
    }

    const nextMuted = { ...(prev?.sessionMutedById ?? {}) };
    const nextSessionLogs = { ...(prev?.sessionLogsById ?? {}) };
    const nextMuteRev = { ...(prev?.sessionMuteRevisionById ?? {}) };
    const nextLogsRev = { ...(prev?.sessionLogsRevisionById ?? {}) };
    if (sessionId && muteApplied) {
        nextMuted[sessionId] = snapshot.sessionMuted;
        nextMuteRev[sessionId] = snapshot.revision;
    }
    if (sessionId && logsApplied) {
        nextSessionLogs[sessionId] = snapshot.recentLogs;
        nextLogsRev[sessionId] = snapshot.revision;
    }
    cacheByMachine = {
        ...cacheByMachine,
        [key]: {
            snapshot: machineApplied ? snapshot : prev!.snapshot,
            sessionMutedById: nextMuted,
            sessionLogsById: nextSessionLogs,
            sessionMuteRevisionById: nextMuteRev,
            sessionLogsRevisionById: nextLogsRev,
            hasSnapshot: machineApplied ? true : (prev?.hasSnapshot ?? false),
            updatedAt: Date.now(),
        },
    };
    emit();
    return { machineApplied, sessionApplied, needsSessionRefresh };
}

export function applyStewardRecordUpdate(
    machineId: string,
    record: StewardJudgmentRecord,
    stats?: StewardUsageStats,
    memory?: StewardMemoryRule,
    revision?: number,
): boolean {
    const key = cacheKey(machineId);
    const prev = cacheByMachine[key];
    // Reject stale or already-superseded incremental updates so an older response (e.g. r6)
    // can never clobber a newer snapshot (e.g. r7) or surface revoked recommendations (P2-1, P2-4).
    if (prev && typeof revision === 'number' && revision <= prev.snapshot.revision) {
        return false;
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
    const nextLogsRev = { ...(prev?.sessionLogsRevisionById ?? {}) };
    if (typeof revision === 'number') {
        nextLogsRev[record.sessionId] = Math.max(nextLogsRev[record.sessionId] ?? 0, revision);
    }
    cacheByMachine = {
        ...cacheByMachine,
        [key]: {
            snapshot: nextSnapshot,
            sessionMutedById: { ...(prev?.sessionMutedById ?? {}) },
            sessionLogsById: {
                ...(prev?.sessionLogsById ?? {}),
                [record.sessionId]: upsertLog(prevSessionLogs),
            },
            sessionMuteRevisionById: { ...(prev?.sessionMuteRevisionById ?? {}) },
            sessionLogsRevisionById: nextLogsRev,
            hasSnapshot: prev?.hasSnapshot ?? false,
            updatedAt: Date.now(),
        },
    };
    emit();
    return true;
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
