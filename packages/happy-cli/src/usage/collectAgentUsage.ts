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
} from './codexAgentUsage';

export interface CollectAgentUsageOptions {
    previous?: AgentUsageSnapshot | null;
    providers?: readonly AgentUsageProviderId[];
    codexUsage?: CodexUsageSnapshot | null;
    codexAccountUsage?: Array<{ profileId: string; usage: CodexUsageSnapshot }>;
    probeLocalCodex?: boolean;
    now?: number;
    collectors?: {
        codex?: () => Promise<AgentUsageProviderSnapshot>;
        antigravity?: () => Promise<AgentUsageProviderSnapshot>;
        claude?: () => Promise<AgentUsageProviderSnapshot>;
    };
}

export async function collectAgentUsageSnapshot(
    options: CollectAgentUsageOptions = {},
): Promise<AgentUsageSnapshot> {
    const now = options.now ?? Date.now();
    const targetProviders = options.providers?.length
        ? [...new Set(options.providers)]
        : [...ALL_AGENT_USAGE_PROVIDERS];
    const codexAccountWindows = buildCodexAccountWindowsFromUsage(
        options.codexAccountUsage,
        options.previous?.codexAccountWindows,
    );

    const nextProviders: AgentUsageSnapshot['providers'] = {
        ...(options.previous?.providers ?? {}),
    };

    await Promise.all(targetProviders.map(async (provider) => {
        try {
            if (provider === 'codex') {
                nextProviders.codex = options.collectors?.codex
                    ? await options.collectors.codex()
                    : await collectCodexProviderUsage({
                        codexUsage: options.codexUsage,
                        codexAccountWindows,
                        probeLocal: options.probeLocalCodex,
                        now,
                    });
            } else if (provider === 'antigravity') {
                nextProviders.antigravity = options.collectors?.antigravity
                    ? await options.collectors.antigravity()
                    : await collectAntigravityUsage({ now });
            } else if (provider === 'claude') {
                nextProviders.claude = options.collectors?.claude
                    ? await options.collectors.claude()
                    : await collectClaudeUsage({ now });
            }
        } catch {
            nextProviders[provider] = {
                provider,
                status: 'error',
                updatedAt: now,
                windows: [],
                errorCode: 'probe-failed',
            };
        }
    }));

    return {
        version: 1,
        scannedAt: now,
        providers: nextProviders,
        ...(Object.keys(codexAccountWindows).length > 0 ? { codexAccountWindows } : {}),
    };
}

export function mergeCodexProbeIntoAgentUsage(
    previous: AgentUsageSnapshot | null | undefined,
    profileId: string,
    response: CodexAccountRateLimitsResponse,
    now = Date.now(),
): AgentUsageSnapshot {
    const extracted = extractCodexWindowsFromRateLimits(response?.rateLimits);
    const codexAccountWindows: Record<string, CodexAccountWindowSnapshot> = {
        ...(previous?.codexAccountWindows ?? {}),
    };
    if (extracted.windows.length > 0) {
        codexAccountWindows[profileId] = {
            profileId,
            planType: extracted.planType ?? codexAccountWindows[profileId]?.planType ?? null,
            updatedAt: now,
            windows: extracted.windows,
        };
    }

    const nextCodexProvider: AgentUsageProviderSnapshot | undefined = extracted.windows.length > 0
        ? {
            provider: 'codex',
            status: 'ok',
            planType: extracted.planType ?? previous?.providers.codex?.planType ?? null,
            updatedAt: now,
            windows: extracted.windows,
            errorCode: null,
            errorMessage: null,
        }
        : previous?.providers.codex;

    return {
        version: 1,
        scannedAt: now,
        providers: {
            ...(previous?.providers ?? {}),
            ...(nextCodexProvider ? { codex: nextCodexProvider } : {}),
        },
        ...(Object.keys(codexAccountWindows).length > 0 ? { codexAccountWindows } : {}),
    };
}
