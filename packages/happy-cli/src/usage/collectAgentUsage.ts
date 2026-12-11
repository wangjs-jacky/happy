import type { CodexAccountRateLimitsResponse } from '@/codex/codexAppServerClient';
import type { CodexUsageSnapshot } from '@/codex/codexUsage';
import {
    ALL_AGENT_USAGE_PROVIDERS,
    type AgentUsageProviderId,
    type AgentUsageProviderSnapshot,
    type AgentUsageSnapshot,
    type CodexAccountWindowSnapshot,
} from './agentUsageTypes';
import { collectAntigravityUsage } from './antigravityUsage';
import { collectClaudeUsage } from './claudeUsage';
import {
    buildCodexAccountWindowsFromUsage,
    collectCodexProviderUsage,
    extractCodexWindowsFromRateLimits,
    mergeCodexAccountWindowSnapshot,
} from './codexAgentUsage';

export interface AgentUsagePatch {
    scannedAt: number;
    providers?: Partial<Record<AgentUsageProviderId, AgentUsageProviderSnapshot>>;
    codexAccountWindows?: Record<string, CodexAccountWindowSnapshot>;
}

/**
 * Merges a partial usage patch into the latest daemon snapshot without losing
 * concurrent writes from other providers or Codex managed-account probes.
 */
export function mergeAgentUsageSnapshots(
    base: AgentUsageSnapshot | null | undefined,
    patch: AgentUsagePatch,
): AgentUsageSnapshot {
    const providers: AgentUsageSnapshot['providers'] = { ...(base?.providers ?? {}) };
    for (const providerId of ALL_AGENT_USAGE_PROVIDERS) {
        const incoming = patch.providers?.[providerId];
        if (!incoming) continue;
        const existing = providers[providerId];
        const incomingOrder = incoming.checkedAt ?? incoming.updatedAt;
        const existingOrder = existing ? (existing.checkedAt ?? existing.updatedAt) : -1;
        if (!existing || incomingOrder >= existingOrder) {
            providers[providerId] = incoming;
        }
    }

    const codexAccountWindows: Record<string, CodexAccountWindowSnapshot> = {
        ...(base?.codexAccountWindows ?? {}),
    };
    for (const [profileId, incoming] of Object.entries(patch.codexAccountWindows ?? {})) {
        const existing = codexAccountWindows[profileId];
        codexAccountWindows[profileId] = mergeCodexAccountWindowSnapshot(existing, {
            profileId,
            planType: incoming.planType,
            windows: incoming.windows,
            observedAt: incoming.updatedAt,
            allowWeeklyUpdate: true,
            sourceMachineId: incoming.sourceMachineId,
        });
    }

    return {
        version: 1,
        scannedAt: Math.max(base?.scannedAt ?? 0, patch.scannedAt),
        providers,
        ...(Object.keys(codexAccountWindows).length > 0 ? { codexAccountWindows } : {}),
    };
}

export interface CollectAgentUsageOptions {
    previous?: AgentUsageSnapshot | null;
    providers?: readonly AgentUsageProviderId[];
    codexAccountUsage?: Array<{ profileId: string; usage: CodexUsageSnapshot }>;
    probeLocalCodex?: boolean;
    /** Only allow macOS Keychain lookup on explicit user-triggered refresh. */
    allowClaudeKeychain?: boolean;
    machineId?: string;
    now?: number;
    collectors?: {
        codex?: () => Promise<AgentUsageProviderSnapshot>;
        antigravity?: () => Promise<AgentUsageProviderSnapshot>;
        claude?: () => Promise<AgentUsageProviderSnapshot>;
    };
}

export async function collectAgentUsagePatch(
    options: CollectAgentUsageOptions = {},
): Promise<AgentUsagePatch> {
    const now = options.now ?? Date.now();
    const targetProviders = options.providers?.length
        ? [...new Set(options.providers)]
        : [...ALL_AGENT_USAGE_PROVIDERS];
    const codexAccountWindows = options.codexAccountUsage
        ? buildCodexAccountWindowsFromUsage(options.codexAccountUsage, undefined, options.machineId)
        : undefined;

    const patchProviders: Partial<Record<AgentUsageProviderId, AgentUsageProviderSnapshot>> = {};

    await Promise.all(targetProviders.map(async (provider) => {
        try {
            if (provider === 'codex') {
                patchProviders.codex = options.collectors?.codex
                    ? await options.collectors.codex()
                    : await collectCodexProviderUsage({
                        previous: options.previous?.providers.codex,
                        probeLocal: options.probeLocalCodex,
                        now,
                    });
            } else if (provider === 'antigravity') {
                patchProviders.antigravity = options.collectors?.antigravity
                    ? await options.collectors.antigravity()
                    : await collectAntigravityUsage({ now });
            } else if (provider === 'claude') {
                patchProviders.claude = options.collectors?.claude
                    ? await options.collectors.claude()
                    : await collectClaudeUsage({
                        previous: options.previous?.providers.claude,
                        allowKeychain: options.allowClaudeKeychain === true,
                        now,
                    });
            }
        } catch {
            patchProviders[provider] = {
                provider,
                status: 'error',
                updatedAt: now,
                windows: [],
                errorCode: 'probe-failed',
            };
        }
    }));

    return {
        scannedAt: Math.max(now, ...Object.values(patchProviders).map((item) => item?.updatedAt ?? now)),
        providers: patchProviders,
        ...(codexAccountWindows && Object.keys(codexAccountWindows).length > 0 ? { codexAccountWindows } : {}),
    };
}

export async function collectAgentUsageSnapshot(
    options: CollectAgentUsageOptions = {},
): Promise<AgentUsageSnapshot> {
    const patch = await collectAgentUsagePatch(options);
    return mergeAgentUsageSnapshots(options.previous, patch);
}

/**
 * Merges a managed Codex account probe observation into `codexAccountWindows[profileId]`.
 * - Preserves the exact `observedAt` captured when the probe read limits.
 * - When the server rejected the weekly quota (`accepted === false`), NEVER overwrites
 *   the weekly window; only merges a newer 5h window.
 * - Never writes managed profile readings into unattributed `providers.codex`.
 */
export function mergeCodexProbeIntoAgentUsage(
    previous: AgentUsageSnapshot | null | undefined,
    params: {
        profileId: string;
        limits: CodexAccountRateLimitsResponse;
        observedAt: number;
        accepted: boolean;
        machineId?: string;
    },
): AgentUsageSnapshot {
    const extracted = extractCodexWindowsFromRateLimits(params.limits?.rateLimits, params.observedAt);
    if (extracted.windows.length === 0) {
        return previous ?? { version: 1, scannedAt: params.observedAt, providers: {} };
    }

    const codexAccountWindows: Record<string, CodexAccountWindowSnapshot> = {
        ...(previous?.codexAccountWindows ?? {}),
    };
    const mergedEntry = mergeCodexAccountWindowSnapshot(codexAccountWindows[params.profileId], {
        profileId: params.profileId,
        planType: extracted.planType,
        windows: extracted.windows,
        observedAt: params.observedAt,
        allowWeeklyUpdate: params.accepted,
        sourceMachineId: params.machineId ?? null,
    });
    if (mergedEntry.windows.length > 0) {
        codexAccountWindows[params.profileId] = mergedEntry;
    }

    return {
        version: 1,
        scannedAt: Math.max(previous?.scannedAt ?? 0, params.observedAt),
        providers: { ...(previous?.providers ?? {}) },
        ...(Object.keys(codexAccountWindows).length > 0 ? { codexAccountWindows } : {}),
    };
}
