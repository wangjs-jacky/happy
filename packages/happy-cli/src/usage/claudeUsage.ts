import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { resolveExecutable } from '@/environment/processRunner';
import {
    clampPercent,
    normalizePlanLabel,
    type AgentUsageProviderSnapshot,
    type AgentUsageWindow,
} from './agentUsageTypes';

const execFileAsync = promisify(execFile);

const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_USAGE_TIMEOUT_MS = 10_000;
const KEYCHAIN_TIMEOUT_MS = 4_000;
const FIVE_HOUR_MINUTES = 300;
const WEEKLY_MINUTES = 10_080;

export interface ClaudeOAuthCredentials {
    accessToken: string | null;
    planType: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function formatClaudePlanType(subscriptionType: unknown, rateLimitTier: unknown): string | null {
    const plan = readString(subscriptionType);
    const tier = readString(rateLimitTier);
    if (!plan) return null;
    if (plan.toLowerCase() === 'max' && tier) {
        const multiplier = /(?:^|_)max_(\d+x)$/i.exec(tier)?.[1];
        if (multiplier) return `Max ${multiplier.toLowerCase()}`;
    }
    return normalizePlanLabel(plan);
}

export function parseClaudeCredentialsJson(raw: string): ClaudeOAuthCredentials | null {
    try {
        const cleaned = raw.replace(/^\uFEFF/, '');
        const parsed: unknown = JSON.parse(cleaned);
        if (!isRecord(parsed) || !isRecord(parsed.claudeAiOauth)) return null;
        const oauth = parsed.claudeAiOauth;
        return {
            accessToken: readString(oauth.accessToken),
            planType: formatClaudePlanType(oauth.subscriptionType, oauth.rateLimitTier),
        };
    } catch {
        return null;
    }
}

function parseWindowInput(
    input: unknown,
    id: string,
    windowMinutes: number,
    label?: string,
): AgentUsageWindow | null {
    if (!isRecord(input)) return null;
    const rawPercent = typeof input.utilization === 'number'
        ? input.utilization
        : typeof input.used_percentage === 'number'
            ? input.used_percentage
            : typeof input.percent === 'number'
                ? input.percent
                : null;
    if (rawPercent === null || !Number.isFinite(rawPercent)) return null;

    let resetsAt: number | null = null;
    const rawReset = input.resets_at ?? input.resetsAt;
    if (typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0) {
        resetsAt = rawReset > 1e12 ? rawReset : rawReset * 1000;
    } else if (typeof rawReset === 'string' && rawReset.trim().length > 0) {
        const parsed = Date.parse(rawReset);
        if (Number.isFinite(parsed) && parsed > 0) resetsAt = parsed;
    }

    return {
        id,
        ...(label ? { label } : {}),
        windowMinutes,
        usedPercent: clampPercent(rawPercent),
        resetsAt,
    };
}

export function parseClaudeOAuthUsageResponse(payload: unknown): AgentUsageWindow[] {
    if (!isRecord(payload)) return [];
    const windows: AgentUsageWindow[] = [];

    const fiveHour = parseWindowInput(payload.five_hour, '5h', FIVE_HOUR_MINUTES);
    if (fiveHour) windows.push(fiveHour);

    const sevenDay = parseWindowInput(payload.seven_day, 'weekly', WEEKLY_MINUTES);
    if (sevenDay) windows.push(sevenDay);

    const sonnet = parseWindowInput(payload.seven_day_sonnet, 'sonnet-weekly', WEEKLY_MINUTES, 'Sonnet');
    if (sonnet) windows.push(sonnet);

    const opus = parseWindowInput(payload.seven_day_opus, 'opus-weekly', WEEKLY_MINUTES, 'Opus');
    if (opus) windows.push(opus);

    const fable = parseWindowInput(
        payload.fable_weekly ?? payload.fable_seven_day ?? payload.seven_day_fable,
        'fable-weekly',
        WEEKLY_MINUTES,
        'Fable',
    );
    if (fable) windows.push(fable);

    if (Array.isArray(payload.limits)) {
        for (const item of payload.limits) {
            if (!isRecord(item)) continue;
            if (item.kind !== 'weekly_scoped') continue;
            const scope = isRecord(item.scope) ? item.scope : null;
            const model = scope && isRecord(scope.model) ? scope.model : null;
            const displayName = readString(model?.display_name);
            if (!displayName) continue;
            const id = `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-weekly`;
            if (windows.some((existing) => existing.id === id)) continue;
            const scoped = parseWindowInput(item, id, WEEKLY_MINUTES, displayName);
            if (scoped) windows.push(scoped);
        }
    }

    return windows;
}

async function readClaudeSettingsProxy(configDir: string): Promise<string | null> {
    try {
        const raw = await readFile(join(configDir, 'settings.json'), 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed) || !isRecord(parsed.env)) return null;
        return readString(parsed.env.HTTPS_PROXY)
            ?? readString(parsed.env.https_proxy)
            ?? readString(parsed.env.HTTP_PROXY)
            ?? readString(parsed.env.http_proxy)
            ?? readString(parsed.env.ALL_PROXY)
            ?? readString(parsed.env.all_proxy);
    } catch {
        return null;
    }
}

async function readLocalClaudeCredentials(configDir: string): Promise<ClaudeOAuthCredentials | null> {
    try {
        const fileRaw = await readFile(join(configDir, '.credentials.json'), 'utf8');
        const parsed = parseClaudeCredentialsJson(fileRaw);
        if (parsed?.accessToken) return parsed;
    } catch {
        // Fall through to macOS Keychain when present.
    }

    if (platform() === 'darwin') {
        try {
            const { stdout } = await execFileAsync(
                'security',
                ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
                { timeout: KEYCHAIN_TIMEOUT_MS, windowsHide: true },
            );
            const parsed = parseClaudeCredentialsJson(stdout.trim());
            if (parsed?.accessToken) return parsed;
        } catch {
            // Keychain locked or no entry saved.
        }
    }

    return null;
}

export interface CollectClaudeUsageOptions {
    configDir?: string;
    env?: NodeJS.ProcessEnv;
    now?: number;
    readCredentials?: () => Promise<ClaudeOAuthCredentials | null>;
    fetchUsage?: (token: string, proxyUrl: string | null) => Promise<{ status: number; body: unknown }>;
    isInstalled?: () => Promise<boolean>;
}

async function defaultFetchUsage(
    token: string,
    proxyUrl: string | null,
): Promise<{ status: number; body: unknown }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CLAUDE_USAGE_TIMEOUT_MS);
    const dispatcher = proxyUrl && /^https?:\/\//i.test(proxyUrl)
        ? new ProxyAgent(proxyUrl)
        : undefined;
    try {
        const response = await undiciFetch(CLAUDE_OAUTH_USAGE_URL, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
                'anthropic-beta': 'oauth-2025-04-20',
                'User-Agent': 'claude-code/2.1.0',
            },
            signal: controller.signal,
            ...(dispatcher ? { dispatcher } : {}),
        });
        const body: unknown = await response.json().catch(() => null);
        return { status: response.status, body };
    } finally {
        clearTimeout(timeout);
        if (dispatcher) {
            void dispatcher.close().catch(() => undefined);
        }
    }
}

export async function collectClaudeUsage(
    options: CollectClaudeUsageOptions = {},
): Promise<AgentUsageProviderSnapshot> {
    const now = options.now ?? Date.now();
    const env = options.env ?? process.env;
    const configDir = options.configDir ?? readString(env.CLAUDE_CONFIG_DIR) ?? join(homedir(), '.claude');

    const installed = options.isInstalled
        ? await options.isInstalled()
        : Boolean(await resolveExecutable('claude', env.PATH, [join(homedir(), '.local/bin/claude')]));

    const credentials = options.readCredentials
        ? await options.readCredentials()
        : await readLocalClaudeCredentials(configDir);

    if (!credentials?.accessToken) {
        if (!installed) {
            return {
                provider: 'claude',
                status: 'unavailable',
                updatedAt: now,
                windows: [],
                errorCode: 'not-installed',
            };
        }
        if (readString(env.ANTHROPIC_API_KEY) || readString(env.ANTHROPIC_AUTH_TOKEN)) {
            return {
                provider: 'claude',
                status: 'unavailable',
                updatedAt: now,
                windows: [],
                errorCode: 'api-key-mode',
            };
        }
        return {
            provider: 'claude',
            status: 'unauthenticated',
            updatedAt: now,
            windows: [],
            errorCode: 'not-signed-in',
        };
    }

    const proxyUrl = (await readClaudeSettingsProxy(configDir))
        ?? readString(env.HTTPS_PROXY)
        ?? readString(env.https_proxy)
        ?? readString(env.HTTP_PROXY)
        ?? readString(env.http_proxy)
        ?? readString(env.ALL_PROXY)
        ?? readString(env.all_proxy);

    try {
        const fetchUsage = options.fetchUsage ?? defaultFetchUsage;
        const { status, body } = await fetchUsage(credentials.accessToken, proxyUrl);
        if (status === 401 || status === 403) {
            return {
                provider: 'claude',
                status: 'unauthenticated',
                planType: credentials.planType,
                updatedAt: now,
                windows: [],
                errorCode: 'not-signed-in',
            };
        }
        if (status === 429) {
            return {
                provider: 'claude',
                status: 'error',
                planType: credentials.planType,
                updatedAt: now,
                windows: [],
                errorCode: 'rate-limited',
            };
        }
        if (status < 200 || status >= 300) {
            return {
                provider: 'claude',
                status: 'error',
                planType: credentials.planType,
                updatedAt: now,
                windows: [],
                errorCode: 'probe-failed',
            };
        }

        const windows = parseClaudeOAuthUsageResponse(body);
        if (windows.length === 0) {
            return {
                provider: 'claude',
                status: 'unavailable',
                planType: credentials.planType,
                updatedAt: now,
                windows: [],
                errorCode: 'probe-failed',
            };
        }

        return {
            provider: 'claude',
            status: 'ok',
            planType: credentials.planType,
            updatedAt: now,
            windows,
            errorCode: null,
            errorMessage: null,
        };
    } catch (error) {
        const isAbort = error instanceof Error && error.name === 'AbortError';
        return {
            provider: 'claude',
            status: 'error',
            planType: credentials.planType,
            updatedAt: now,
            windows: [],
            errorCode: isAbort ? 'timeout' : 'network',
        };
    }
}
