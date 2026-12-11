import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    CodexAppServerClient,
    resolveCodexExecutablePath,
    type CodexAccountRateLimitsResponse,
} from '@/codex/codexAppServerClient';
import type { CodexUsageRateLimits, CodexUsageSnapshot } from '@/codex/codexUsage';
import { resolveExecutable } from '@/environment/processRunner';
import {
    clampPercent,
    normalizePlanLabel,
    type AgentUsageProviderSnapshot,
    type AgentUsageWindow,
    type CodexAccountWindowSnapshot,
} from './agentUsageTypes';

const FIVE_HOUR_MINUTES = 300;
const WEEKLY_MINUTES = 10_080;

interface RawCodexWindow {
    usedPercent?: number;
    windowMinutes?: number;
    windowDurationMins?: number;
    resetsAt?: number;
}

function normalizeResetMs(resetsAt: number | undefined): number | null {
    if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
    // Codex emits Unix seconds (e.g. 1796977304); accept ms if already scaled.
    return resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
}

function classifyCodexWindow(
    raw: RawCodexWindow | null | undefined,
    fallbackSlot: 'primary' | 'secondary',
    observedAt?: number,
): AgentUsageWindow | null {
    if (!raw || typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) {
        return null;
    }
    const rawMinutes = typeof raw.windowDurationMins === 'number'
        ? raw.windowDurationMins
        : typeof raw.windowMinutes === 'number'
            ? raw.windowMinutes
            : undefined;
    const windowMinutes = rawMinutes && rawMinutes > 0
        ? rawMinutes
        : fallbackSlot === 'primary'
            ? FIVE_HOUR_MINUTES
            : WEEKLY_MINUTES;
    const id = windowMinutes === WEEKLY_MINUTES
        ? 'weekly'
        : windowMinutes === FIVE_HOUR_MINUTES
            ? '5h'
            : `window-${windowMinutes}m`;

    return {
        id,
        windowMinutes,
        usedPercent: clampPercent(raw.usedPercent),
        resetsAt: normalizeResetMs(raw.resetsAt),
        ...(observedAt !== undefined ? { observedAt } : {}),
    };
}

export function isAccountLevelCodexRateLimit(
    rateLimits: CodexAccountRateLimitsResponse['rateLimits'] | CodexUsageRateLimits | null | undefined,
): boolean {
    if (!rateLimits) return false;
    const limitId = (rateLimits as { limitId?: string | null }).limitId;
    return limitId == null || limitId === 'codex';
}

export function extractCodexWindowsFromRateLimits(
    rateLimits: CodexUsageRateLimits | CodexAccountRateLimitsResponse['rateLimits'] | null | undefined,
    observedAt?: number,
): { planType: string | null; windows: AgentUsageWindow[] } {
    if (!isAccountLevelCodexRateLimit(rateLimits)) return { planType: null, windows: [] };
    const candidates: AgentUsageWindow[] = [];
    const primary = classifyCodexWindow(rateLimits!.primary as RawCodexWindow | null | undefined, 'primary', observedAt);
    const secondary = classifyCodexWindow(rateLimits!.secondary as RawCodexWindow | null | undefined, 'secondary', observedAt);
    if (primary) candidates.push(primary);
    if (secondary && !candidates.some((item) => item.id === secondary.id)) {
        candidates.push(secondary);
    }
    // Keep weekly before 5h for stable visual hierarchy.
    candidates.sort((a, b) => b.windowMinutes - a.windowMinutes);
    const planType = normalizePlanLabel((rateLimits as { planType?: string | null }).planType);
    return { planType, windows: candidates };
}

export function mergeCodexAccountWindowSnapshot(
    existing: CodexAccountWindowSnapshot | undefined,
    incoming: {
        profileId: string;
        planType?: string | null;
        windows: AgentUsageWindow[];
        observedAt: number;
        allowWeeklyUpdate: boolean;
        sourceMachineId?: string | null;
    },
): CodexAccountWindowSnapshot {
    const byId = new Map<string, AgentUsageWindow>();
    for (const win of existing?.windows ?? []) {
        byId.set(win.id, win);
    }

    let weeklyObservedAt = existing?.weeklyObservedAt ?? null;
    let sessionObservedAt = existing?.sessionObservedAt ?? null;
    let changed = false;

    for (const win of incoming.windows) {
        const isWeekly = win.windowMinutes === WEEKLY_MINUTES || win.id === 'weekly';
        const isSession = win.windowMinutes === FIVE_HOUR_MINUTES || win.id === '5h';
        if (isWeekly && !incoming.allowWeeklyUpdate) {
            continue;
        }
        const prevWin = byId.get(win.id);
        const prevObs = prevWin?.observedAt
            ?? (isWeekly ? weeklyObservedAt : isSession ? sessionObservedAt : existing?.updatedAt)
            ?? 0;
        const winObs = win.observedAt ?? incoming.observedAt;
        if (!prevWin || winObs >= prevObs) {
            byId.set(win.id, { ...win, observedAt: winObs });
            if (isWeekly) weeklyObservedAt = Math.max(weeklyObservedAt ?? 0, winObs);
            if (isSession) sessionObservedAt = Math.max(sessionObservedAt ?? 0, winObs);
            changed = true;
        }
    }

    const mergedWindows = [...byId.values()].sort((a, b) => b.windowMinutes - a.windowMinutes);
    const updatedAt = Math.max(
        existing?.updatedAt ?? 0,
        changed ? incoming.observedAt : 0,
        weeklyObservedAt ?? 0,
        sessionObservedAt ?? 0,
    );

    return {
        profileId: incoming.profileId,
        planType: (changed && incoming.planType) ? incoming.planType : (existing?.planType ?? incoming.planType ?? null),
        updatedAt: updatedAt || incoming.observedAt,
        weeklyObservedAt,
        sessionObservedAt,
        sourceMachineId: changed
            ? (incoming.sourceMachineId ?? existing?.sourceMachineId ?? null)
            : (existing?.sourceMachineId ?? incoming.sourceMachineId ?? null),
        windows: mergedWindows,
    };
}

export function buildCodexAccountWindowsFromUsage(
    codexAccountUsage: Array<{ profileId: string; usage: CodexUsageSnapshot }> | undefined,
    previous?: Record<string, CodexAccountWindowSnapshot>,
    machineId?: string,
): Record<string, CodexAccountWindowSnapshot> {
    const merged: Record<string, CodexAccountWindowSnapshot> = { ...(previous ?? {}) };
    if (!codexAccountUsage) return merged;

    for (const entry of codexAccountUsage) {
        const rateLimits = entry.usage.latestEvent?.rateLimits;
        if (!rateLimits) continue;
        const observedMs = entry.usage.latestEvent?.rateLimitsTimestamp
            ? Date.parse(entry.usage.latestEvent.rateLimitsTimestamp)
            : entry.usage.scannedAt;
        if (!Number.isFinite(observedMs)) continue;

        const extracted = extractCodexWindowsFromRateLimits(rateLimits, observedMs);
        if (extracted.windows.length === 0) continue;
        merged[entry.profileId] = mergeCodexAccountWindowSnapshot(merged[entry.profileId], {
            profileId: entry.profileId,
            planType: extracted.planType,
            windows: extracted.windows,
            observedAt: observedMs,
            allowWeeklyUpdate: true,
            sourceMachineId: machineId ?? null,
        });
    }

    return merged;
}

function applyCodexProxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const proxyUrl = env.HAPPY_CODEX_PROXY_URL || env.CODEX_PROXY_URL;
    return proxyUrl
        ? { ...env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl }
        : env;
}

async function probeLocalCodexRateLimits(env: NodeJS.ProcessEnv): Promise<CodexAccountRateLimitsResponse> {
    const client = new CodexAppServerClient(undefined, { type: 'spawn' }, applyCodexProxyEnv(env));
    try {
        await client.connect();
        return await client.readAccountRateLimits();
    } finally {
        await client.disconnect({ waitForExit: true }).catch(() => undefined);
    }
}

async function isCodexCommandInstalled(env: NodeJS.ProcessEnv): Promise<boolean> {
    if (env.HAPPY_CODEX_PATH?.trim()) {
        try {
            const resolved = resolveCodexExecutablePath(env);
            return existsSync(resolved);
        } catch {
            return false;
        }
    }
    return Boolean(await resolveExecutable('codex', env.PATH, [join(homedir(), '.local/bin/codex')]));
}

export interface CollectCodexProviderOptions {
    /** Previous local Codex provider snapshot, preserved when not actively probing local auth. */
    previous?: AgentUsageProviderSnapshot | null;
    probeLocal?: boolean;
    env?: NodeJS.ProcessEnv;
    now?: number;
    probeLocalFn?: (env: NodeJS.ProcessEnv) => Promise<CodexAccountRateLimitsResponse>;
    isInstalled?: () => Promise<boolean>;
    hasLocalAuth?: () => boolean;
}

/**
 * Collects quota strictly for the machine's local `~/.codex` login.
 * Never reads aggregated heatmap `codexUsage` or managed `codexAccountWindows` here,
 * keeping local login attribution completely separate from managed profiles.
 */
export async function collectCodexProviderUsage(
    options: CollectCodexProviderOptions = {},
): Promise<AgentUsageProviderSnapshot> {
    const now = options.now ?? Date.now();
    const env = options.env ?? process.env;
    const codexHome = env.CODEX_HOME?.trim() || join(homedir(), '.codex');

    const installed = options.isInstalled
        ? await options.isInstalled()
        : await isCodexCommandInstalled(env);
    const hasLocalAuth = options.hasLocalAuth
        ? options.hasLocalAuth()
        : existsSync(join(codexHome, 'auth.json'));

    if (!installed) {
        return {
            provider: 'codex',
            status: 'unavailable',
            source: 'local',
            updatedAt: now,
            windows: [],
            errorCode: 'not-installed',
        };
    }

    if (!hasLocalAuth) {
        return {
            provider: 'codex',
            status: 'unauthenticated',
            source: 'local',
            updatedAt: now,
            windows: [],
            errorCode: 'not-signed-in',
        };
    }

    if (options.probeLocal) {
        try {
            const response = await (options.probeLocalFn ?? probeLocalCodexRateLimits)(env);
            const observedAt = options.now ?? Date.now();
            const extracted = extractCodexWindowsFromRateLimits(response?.rateLimits, observedAt);
            if (extracted.windows.length > 0) {
                return {
                    provider: 'codex',
                    status: 'ok',
                    source: 'local',
                    planType: extracted.planType,
                    updatedAt: observedAt,
                    windows: extracted.windows,
                    stale: false,
                    errorCode: null,
                    errorMessage: null,
                };
            }
            return {
                provider: 'codex',
                status: 'unavailable',
                source: 'local',
                updatedAt: observedAt,
                windows: [],
                errorCode: 'empty-quota',
            };
        } catch {
            if (options.previous && options.previous.status === 'ok' && options.previous.windows.length > 0) {
                return {
                    ...options.previous,
                    stale: true,
                    errorCode: 'probe-failed',
                };
            }
            return {
                provider: 'codex',
                status: 'error',
                source: 'local',
                updatedAt: options.now ?? Date.now(),
                windows: [],
                errorCode: 'probe-failed',
            };
        }
    }

    // Background scan without probing local Codex: preserve existing local snapshot if present.
    if (options.previous && options.previous.status === 'ok' && options.previous.windows.length > 0) {
        return options.previous;
    }

    return {
        provider: 'codex',
        status: 'unavailable',
        source: 'local',
        updatedAt: now,
        windows: [],
        errorCode: null,
    };
}
