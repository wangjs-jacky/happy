import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveExecutable } from '@/environment/processRunner';
import {
    clampPercent,
    type AgentUsageProviderSnapshot,
    type AgentUsageWindow,
} from './agentUsageTypes';

const execFileAsync = promisify(execFile);

const MIN_USAGE_VERSION: readonly [number, number, number] = [1, 1, 11];
const VERSION_TIMEOUT_MS = 5_000;
const USAGE_TIMEOUT_MS = 25_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const WEEKLY_MINUTES = 10_080;
const SESSION_MINUTES = 300;
const VERSION_CACHE_TTL_MS = 5 * 60_000;

export const ANTIGRAVITY_USAGE_ARGS: readonly string[] = [
    '-p',
    '/usage',
    '--output-format',
    'json',
    '--print-timeout',
    '20s',
];

let cachedVersionCheck: { binaryKey: string; version: string | null; supported: boolean; checkedAt: number } | null = null;
// Once a specific binary identity+version executes a model turn on `/usage`, stop polling it until replaced.
const unsafeTurnBinaries = new Set<string>();

export function resetAntigravityUsageCachesForTest(): void {
    cachedVersionCheck = null;
    unsafeTurnBinaries.clear();
}

export function parseSemverTuple(raw: string): [number, number, number] | null {
    for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const match = /^(?:agy(?:\s+cli)?\s+)?v?(\d+)\.(\d+)\.(\d+)(?:[-+.\s]|$)/i.exec(trimmed);
        if (match) {
            return [Number(match[1]), Number(match[2]), Number(match[3])];
        }
    }
    return null;
}

export function isAntigravityUsageSupportedVersion(raw: string): boolean {
    const version = parseSemverTuple(raw);
    if (!version) return false;
    for (let i = 0; i < 3; i++) {
        if (version[i] > MIN_USAGE_VERSION[i]) return true;
        if (version[i] < MIN_USAGE_VERSION[i]) return false;
    }
    return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeGroupLabel(groupName: string): string {
    const lower = groupName.toLowerCase();
    if (lower === 'gemini models' || lower === 'gemini') return 'Gemini';
    if (lower === 'claude and gpt models' || lower === 'claude/gpt') return 'Claude/GPT';
    return groupName.replace(/\s+models$/i, '').trim() || groupName;
}

function mapWindowMinutes(windowName: string | null): number {
    if (!windowName) return 0;
    const lower = windowName.toLowerCase();
    if (lower === 'weekly' || lower === '7d') return WEEKLY_MINUTES;
    if (lower === '5h' || lower === 'five_hour') return SESSION_MINUTES;
    return 0;
}

function parseResetTimestamp(raw: unknown): number | null {
    const text = readString(raw);
    if (!text) return null;
    const parsed = Date.parse(text);
    // agy emits 1970-01-01T00:00:00Z when a quota window has no active reset timer.
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Strictly verify that `/usage` did not execute as a billed prompt.
 * Missing `num_turns`, non-zero `num_turns`, `denied_actions`, or a non-empty `conversation_id`
 * are all treated as unsafe model execution.
 */
export function didAntigravityRunModelTurn(envelope: unknown): boolean {
    if (!isRecord(envelope)) return false;
    if (typeof envelope.num_turns === 'number' && envelope.num_turns > 0) return true;
    if (Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0) return true;
    if (readString(envelope.conversation_id) !== null) return true;
    // For SUCCESS envelopes, require explicit numeric `num_turns === 0`.
    if (readString(envelope.status) === 'SUCCESS' && envelope.num_turns !== 0) return true;
    return false;
}

export function parseAntigravityUsageEnvelope(envelope: unknown, observedAt?: number): AgentUsageWindow[] | null {
    if (!isRecord(envelope)) return null;
    if (readString(envelope.status) !== 'SUCCESS') return null;
    if (didAntigravityRunModelTurn(envelope)) return null;
    const command = envelope.command;
    if (!isRecord(command) || readString(command.name) !== 'usage') return null;
    const data = command.data;
    if (!isRecord(data) || !Array.isArray(data.groups)) return null;

    const windows: AgentUsageWindow[] = [];
    for (const group of data.groups) {
        if (!isRecord(group)) continue;
        const rawGroupName = readString(group.name);
        if (!rawGroupName) continue;
        const groupLabel = normalizeGroupLabel(rawGroupName);
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const bucket of buckets) {
            if (!isRecord(bucket)) continue;
            if (bucket.disabled === true) continue;
            const id = readString(bucket.id);
            const remainingFraction = bucket.remaining_fraction;
            if (!id || typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction)) {
                continue;
            }
            const windowMinutes = mapWindowMinutes(readString(bucket.window));
            windows.push({
                id,
                group: groupLabel,
                label: groupLabel,
                windowMinutes,
                usedPercent: clampPercent((1 - remainingFraction) * 100),
                resetsAt: parseResetTimestamp(bucket.reset_time),
                ...(observedAt !== undefined ? { observedAt } : {}),
            });
        }
    }
    return windows;
}

function findJsonEnvelope<T>(stdout: string, reader: (parsed: unknown) => T | null): T | null {
    for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
            const parsed = JSON.parse(trimmed);
            const result = reader(parsed);
            if (result !== null) return result;
        } catch {
            continue;
        }
    }
    return null;
}

export function parseAntigravityUsageStdout(stdout: string, observedAt?: number): {
    windows: AgentUsageWindow[] | null;
    errorText: string | null;
    ranModelTurn: boolean;
} {
    const ranModelTurn = findJsonEnvelope(stdout, (parsed) => (didAntigravityRunModelTurn(parsed) ? true : null)) === true;
    const windows = ranModelTurn ? null : findJsonEnvelope(stdout, (parsed) => parseAntigravityUsageEnvelope(parsed, observedAt));
    const errorText = findJsonEnvelope(stdout, (parsed) => (
        isRecord(parsed) && readString(parsed.status) === 'ERROR' ? readString(parsed.error) : null
    ));
    return { windows, errorText, ranModelTurn };
}

function isProxyOrNetworkErrorText(text: string): boolean {
    const lower = text.toLowerCase();
    return lower.includes('proxy')
        || lower.includes('econnrefused')
        || lower.includes('econnreset')
        || lower.includes('enotfound')
        || lower.includes('etimedout')
        || lower.includes('tls')
        || lower.includes('certificate')
        || lower.includes('socket hang up')
        || lower.includes('network');
}

function isAuthErrorText(text: string): boolean {
    const lower = text.toLowerCase();
    return lower.includes('sign in')
        || lower.includes('login')
        || lower.includes('not logged')
        || lower.includes('unauthenticated')
        || lower.includes('unauthorized')
        || lower.includes('credential');
}

export interface CollectAntigravityUsageOptions {
    command?: string;
    binaryKey?: string;
    env?: NodeJS.ProcessEnv;
    now?: number;
    execCommand?: (command: string, args: readonly string[], options: { timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;
}

async function defaultExecCommand(
    command: string,
    args: readonly string[],
    options: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
    const result = await execFileAsync(command, [...args], {
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: options.env,
        windowsHide: true,
    });
    return {
        stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
        stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
    };
}

async function computeBinaryKey(command: string, explicitKey?: string): Promise<string> {
    if (explicitKey) return explicitKey;
    try {
        const info = await stat(command);
        return `${command}:${Math.trunc(info.mtimeMs)}:${info.size}`;
    } catch {
        return command;
    }
}

export async function collectAntigravityUsage(
    options: CollectAntigravityUsageOptions = {},
): Promise<AgentUsageProviderSnapshot> {
    const now = options.now ?? Date.now();
    const env: NodeJS.ProcessEnv = {
        ...(options.env ?? process.env),
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    };
    const execCommand = options.execCommand ?? defaultExecCommand;
    const command = options.command ?? (
        await resolveExecutable('agy', env.PATH, [join(homedir(), '.local/bin/agy')])
    );

    if (!command) {
        return {
            provider: 'antigravity',
            status: 'unavailable',
            source: 'cli',
            updatedAt: now,
            windows: [],
            errorCode: 'not-installed',
        };
    }

    const binaryKey = await computeBinaryKey(command, options.binaryKey);
    if (unsafeTurnBinaries.has(binaryKey)) {
        return {
            provider: 'antigravity',
            status: 'unavailable',
            source: 'cli',
            updatedAt: now,
            windows: [],
            errorCode: 'unsupported-version',
        };
    }

    // Verify agy >= 1.1.11 so `/usage` never executes as a billed prompt.
    let versionSupported = false;
    let versionTag: string | null = null;
    if (
        cachedVersionCheck
        && cachedVersionCheck.binaryKey === binaryKey
        && now - cachedVersionCheck.checkedAt < VERSION_CACHE_TTL_MS
    ) {
        versionSupported = cachedVersionCheck.supported;
        versionTag = cachedVersionCheck.version;
    } else {
        try {
            const versionResult = await execCommand(command, ['--version'], {
                timeoutMs: VERSION_TIMEOUT_MS,
                env,
            });
            const combined = `${versionResult.stdout}\n${versionResult.stderr}`;
            const tuple = parseSemverTuple(combined);
            versionTag = tuple ? tuple.join('.') : null;
            versionSupported = isAntigravityUsageSupportedVersion(combined);
            cachedVersionCheck = { binaryKey, version: versionTag, supported: versionSupported, checkedAt: now };
        } catch {
            return {
                provider: 'antigravity',
                status: 'error',
                source: 'cli',
                updatedAt: now,
                windows: [],
                errorCode: 'probe-failed',
            };
        }
    }

    const holdKey = versionTag ? `${binaryKey}@${versionTag}` : binaryKey;
    if (!versionSupported || unsafeTurnBinaries.has(holdKey)) {
        return {
            provider: 'antigravity',
            status: 'unavailable',
            source: 'cli',
            updatedAt: now,
            windows: [],
            errorCode: 'unsupported-version',
        };
    }

    try {
        const result = await execCommand(command, ANTIGRAVITY_USAGE_ARGS, {
            timeoutMs: USAGE_TIMEOUT_MS,
            env,
        });
        const observedAt = options.now ?? Date.now();
        const parsed = parseAntigravityUsageStdout(result.stdout, observedAt);
        if (parsed.ranModelTurn) {
            // Persist block on this binary+version so background heartbeats never re-run a billed turn.
            unsafeTurnBinaries.add(binaryKey);
            unsafeTurnBinaries.add(holdKey);
            return {
                provider: 'antigravity',
                status: 'unavailable',
                source: 'cli',
                updatedAt: observedAt,
                windows: [],
                errorCode: 'unsupported-version',
            };
        }
        if (parsed.windows) {
            if (parsed.windows.length === 0) {
                return {
                    provider: 'antigravity',
                    status: 'unavailable',
                    source: 'cli',
                    updatedAt: observedAt,
                    windows: [],
                    errorCode: 'empty-quota',
                };
            }
            return {
                provider: 'antigravity',
                status: 'ok',
                source: 'cli',
                updatedAt: observedAt,
                windows: parsed.windows,
                errorCode: null,
                errorMessage: null,
            };
        }
        const combinedError = parsed.errorText || result.stderr.trim();
        if (combinedError && isProxyOrNetworkErrorText(combinedError)) {
            return {
                provider: 'antigravity',
                status: 'error',
                source: 'cli',
                updatedAt: observedAt,
                windows: [],
                errorCode: combinedError.toLowerCase().includes('proxy') ? 'proxy-error' : 'network',
            };
        }
        if (combinedError && isAuthErrorText(combinedError)) {
            return {
                provider: 'antigravity',
                status: 'unauthenticated',
                source: 'cli',
                updatedAt: observedAt,
                windows: [],
                errorCode: 'not-signed-in',
            };
        }
        return {
            provider: 'antigravity',
            status: 'error',
            source: 'cli',
            updatedAt: observedAt,
            windows: [],
            errorCode: 'probe-failed',
        };
    } catch (error) {
        const err = error as { killed?: boolean; code?: string | number; stdout?: string; stderr?: string; message?: string };
        const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
        const stderr = typeof err?.stderr === 'string' ? err.stderr : '';
        const observedAt = options.now ?? Date.now();
        if (stdout) {
            const parsed = parseAntigravityUsageStdout(stdout, observedAt);
            if (parsed.ranModelTurn) {
                unsafeTurnBinaries.add(binaryKey);
                unsafeTurnBinaries.add(holdKey);
                return {
                    provider: 'antigravity',
                    status: 'unavailable',
                    source: 'cli',
                    updatedAt: observedAt,
                    windows: [],
                    errorCode: 'unsupported-version',
                };
            }
            if (parsed.windows && parsed.windows.length > 0) {
                return {
                    provider: 'antigravity',
                    status: 'ok',
                    source: 'cli',
                    updatedAt: observedAt,
                    windows: parsed.windows,
                    errorCode: null,
                    errorMessage: null,
                };
            }
            if (parsed.errorText && isProxyOrNetworkErrorText(parsed.errorText)) {
                return {
                    provider: 'antigravity',
                    status: 'error',
                    source: 'cli',
                    updatedAt: observedAt,
                    windows: [],
                    errorCode: parsed.errorText.toLowerCase().includes('proxy') ? 'proxy-error' : 'network',
                };
            }
            if (parsed.errorText && isAuthErrorText(parsed.errorText)) {
                return {
                    provider: 'antigravity',
                    status: 'unauthenticated',
                    source: 'cli',
                    updatedAt: observedAt,
                    windows: [],
                    errorCode: 'not-signed-in',
                };
            }
        }
        const errText = `${stderr} ${err?.message ?? ''}`.trim();
        if (errText && isProxyOrNetworkErrorText(errText)) {
            return {
                provider: 'antigravity',
                status: 'error',
                source: 'cli',
                updatedAt: observedAt,
                windows: [],
                errorCode: errText.toLowerCase().includes('proxy') ? 'proxy-error' : 'network',
            };
        }
        if (errText && isAuthErrorText(errText)) {
            return {
                provider: 'antigravity',
                status: 'unauthenticated',
                source: 'cli',
                updatedAt: observedAt,
                windows: [],
                errorCode: 'not-signed-in',
            };
        }
        if (err?.killed || err?.code === 'ETIMEDOUT') {
            return {
                provider: 'antigravity',
                status: 'error',
                source: 'cli',
                updatedAt: observedAt,
                windows: [],
                errorCode: 'timeout',
            };
        }
        return {
            provider: 'antigravity',
            status: 'error',
            source: 'cli',
            updatedAt: observedAt,
            windows: [],
            errorCode: 'probe-failed',
        };
    }
}
