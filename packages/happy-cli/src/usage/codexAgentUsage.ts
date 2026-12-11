import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient, type CodexAccountRateLimitsResponse } from '@/codex/codexAppServerClient';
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
    };
}

export function extractCodexWindowsFromRateLimits(
    rateLimits: CodexUsageRateLimits | CodexAccountRateLimitsResponse['rateLimits'] | null | undefined,
): { planType: string | null; windows: AgentUsageWindow[] } {
    if (!rateLimits) return { planType: null, windows: [] };
    const candidates: AgentUsageWindow[] = [];
    const primary = classifyCodexWindow(rateLimits.primary as RawCodexWindow | null | undefined, 'primary');
    const secondary = classifyCodexWindow(rateLimits.secondary as RawCodexWindow | null | undefined, 'secondary');
    if (primary) candidates.push(primary);
    if (secondary && !candidates.some((item) => item.id === secondary.id)) {
        candidates.push(secondary);
    }
    // Sort weekly before 5h or keep consistent ordering: weekly first, then 5h (matches Orca detail cards).
    candidates.sort((a, b) => b.windowMinutes - a.windowMinutes);
    const planType = normalizePlanLabel((rateLimits as { planType?: string | null }).planType);
    return { planType, windows: candidates };
}

export function buildCodexAccountWindowsFromUsage(
    codexAccountUsage: Array<{ profileId: string; usage: CodexUsageSnapshot }> | undefined,
    previous?: Record<string, CodexAccountWindowSnapshot>,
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

        const existing = merged[entry.profileId];
        if (existing && existing.updatedAt >= observedMs && existing.windows.length > 0) {
            continue;
        }
        const extracted = extractCodexWindowsFromRateLimits(rateLimits);
        if (extracted.windows.length === 0) continue;
        merged[entry.profileId] = {
            profileId: entry.profileId,
            planType: extracted.planType ?? existing?.planType ?? null,
            updatedAt: observedMs,
            windows: extracted.windows,
        };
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

export interface CollectCodexProviderOptions {
    codexUsage?: CodexUsageSnapshot | null;
    codexAccountWindows?: Record<string, CodexAccountWindowSnapshot>;
    probeLocal?: boolean;
    env?: NodeJS.ProcessEnv;
    now?: number;
    probeLocalFn?: (env: NodeJS.ProcessEnv) => Promise<CodexAccountRateLimitsResponse>;
    isInstalled?: () => Promise<boolean>;
    hasLocalAuth?: () => boolean;
}

export async function collectCodexProviderUsage(
    options: CollectCodexProviderOptions = {},
): Promise<AgentUsageProviderSnapshot> {
    const now = options.now ?? Date.now();
    const env = options.env ?? process.env;
    const codexHome = env.CODEX_HOME?.trim() || join(homedir(), '.codex');

    const installed = options.isInstalled
        ? await options.isInstalled()
        : Boolean(await resolveExecutable('codex', env.PATH, [join(homedir(), '.local/bin/codex')]));
    const hasLocalAuth = options.hasLocalAuth
        ? options.hasLocalAuth()
        : existsSync(join(codexHome, 'auth.json'));

    if (options.probeLocal && installed && hasLocalAuth) {
        try {
            const response = await (options.probeLocalFn ?? probeLocalCodexRateLimits)(env);
            const extracted = extractCodexWindowsFromRateLimits(response?.rateLimits);
            if (extracted.windows.length > 0) {
                return {
                    provider: 'codex',
                    status: 'ok',
                    planType: extracted.planType,
                    updatedAt: now,
                    windows: extracted.windows,
                    errorCode: null,
                    errorMessage: null,
                };
            }
        } catch {
            // Fall back to latest local session or managed-account observation.
        }
    }

    // Choose freshest observation between local codexUsage snapshot and managed account windows.
    let bestWindows: AgentUsageWindow[] = [];
    let bestPlan: string | null = null;
    let bestUpdatedAt = 0;

    if (options.codexUsage?.latestEvent?.rateLimits) {
        const extracted = extractCodexWindowsFromRateLimits(options.codexUsage.latestEvent.rateLimits);
        const observed = options.codexUsage.latestEvent.rateLimitsTimestamp
            ? Date.parse(options.codexUsage.latestEvent.rateLimitsTimestamp)
            : options.codexUsage.scannedAt;
        if (extracted.windows.length > 0 && Number.isFinite(observed)) {
            bestWindows = extracted.windows;
            bestPlan = extracted.planType;
            bestUpdatedAt = observed;
        }
    }

    for (const accountSnapshot of Object.values(options.codexAccountWindows ?? {})) {
        if (accountSnapshot.windows.length > 0 && accountSnapshot.updatedAt > bestUpdatedAt) {
            bestWindows = accountSnapshot.windows;
            bestPlan = accountSnapshot.planType ?? bestPlan;
            bestUpdatedAt = accountSnapshot.updatedAt;
        }
    }

    if (bestWindows.length > 0) {
        return {
            provider: 'codex',
            status: 'ok',
            planType: bestPlan,
            updatedAt: bestUpdatedAt || now,
            windows: bestWindows,
            errorCode: null,
            errorMessage: null,
        };
    }

    if (!installed) {
        return {
            provider: 'codex',
            status: 'unavailable',
            updatedAt: now,
            windows: [],
            errorCode: 'not-installed',
        };
    }

    if (!hasLocalAuth && Object.keys(options.codexAccountWindows ?? {}).length === 0) {
        return {
            provider: 'codex',
            status: 'unauthenticated',
            updatedAt: now,
            windows: [],
            errorCode: 'not-signed-in',
        };
    }

    return {
        provider: 'codex',
        status: 'unavailable',
        updatedAt: now,
        windows: [],
        errorCode: 'probe-failed',
    };
}
