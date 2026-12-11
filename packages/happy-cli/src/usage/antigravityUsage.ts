import { execFile } from 'node:child_process';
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

export const ANTIGRAVITY_USAGE_ARGS: readonly string[] = [
    '-p',
    '/usage',
    '--output-format',
    'json',
    '--print-timeout',
    '20s',
];

let cachedVersionCheck: { command: string; supported: boolean; checkedAt: number } | null = null;
const VERSION_CACHE_TTL_MS = 5 * 60_000;

export function parseSemverTuple(raw: string): [number, number, number] | null {
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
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

export function didAntigravityRunModelTurn(envelope: unknown): boolean {
    if (!isRecord(envelope)) return false;
    if (typeof envelope.num_turns === 'number' && envelope.num_turns > 0) return true;
    if (Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0) return true;
    return readString(envelope.conversation_id) !== null;
}

export function parseAntigravityUsageEnvelope(envelope: unknown): AgentUsageWindow[] | null {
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

export function parseAntigravityUsageStdout(stdout: string): {
    windows: AgentUsageWindow[] | null;
    errorText: string | null;
    ranModelTurn: boolean;
} {
    const ranModelTurn = findJsonEnvelope(stdout, (parsed) => (didAntigravityRunModelTurn(parsed) ? true : null)) === true;
    const windows = ranModelTurn ? null : findJsonEnvelope(stdout, parseAntigravityUsageEnvelope);
    const errorText = findJsonEnvelope(stdout, (parsed) => (
        isRecord(parsed) && readString(parsed.status) === 'ERROR' ? readString(parsed.error) : null
    ));
    return { windows, errorText, ranModelTurn };
}

function isAuthErrorText(text: string): boolean {
    const lower = text.toLowerCase();
    return lower.includes('sign in')
        || lower.includes('login')
        || lower.includes('not logged')
        || lower.includes('unauthenticated')
        || lower.includes('unauthorized')
        || lower.includes('auth');
}

export interface CollectAntigravityUsageOptions {
    command?: string;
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
            updatedAt: now,
            windows: [],
            errorCode: 'not-installed',
        };
    }

    // Verify agy >= 1.1.11 so `/usage` never executes as a billed prompt.
    let versionSupported = false;
    if (
        !options.execCommand
        && cachedVersionCheck
        && cachedVersionCheck.command === command
        && now - cachedVersionCheck.checkedAt < VERSION_CACHE_TTL_MS
    ) {
        versionSupported = cachedVersionCheck.supported;
    } else {
        try {
            const versionResult = await execCommand(command, ['--version'], {
                timeoutMs: VERSION_TIMEOUT_MS,
                env,
            });
            versionSupported = isAntigravityUsageSupportedVersion(
                `${versionResult.stdout}\n${versionResult.stderr}`,
            );
            if (!options.execCommand) {
                cachedVersionCheck = { command, supported: versionSupported, checkedAt: now };
            }
        } catch {
            return {
                provider: 'antigravity',
                status: 'error',
                updatedAt: now,
                windows: [],
                errorCode: 'probe-failed',
            };
        }
    }

    if (!versionSupported) {
        return {
            provider: 'antigravity',
            status: 'unavailable',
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
        const parsed = parseAntigravityUsageStdout(result.stdout);
        if (parsed.ranModelTurn) {
            return {
                provider: 'antigravity',
                status: 'unavailable',
                updatedAt: now,
                windows: [],
                errorCode: 'unsupported-version',
            };
        }
        if (parsed.windows) {
            return {
                provider: 'antigravity',
                status: 'ok',
                updatedAt: now,
                windows: parsed.windows,
                errorCode: null,
                errorMessage: null,
            };
        }
        const combinedError = parsed.errorText || result.stderr.trim();
        if (combinedError && isAuthErrorText(combinedError)) {
            return {
                provider: 'antigravity',
                status: 'unauthenticated',
                updatedAt: now,
                windows: [],
                errorCode: 'not-signed-in',
            };
        }
        return {
            provider: 'antigravity',
            status: 'error',
            updatedAt: now,
            windows: [],
            errorCode: 'probe-failed',
        };
    } catch (error) {
        const err = error as { killed?: boolean; code?: string | number; stdout?: string; stderr?: string };
        const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
        const stderr = typeof err?.stderr === 'string' ? err.stderr : '';
        if (stdout) {
            const parsed = parseAntigravityUsageStdout(stdout);
            if (parsed.windows && !parsed.ranModelTurn) {
                return {
                    provider: 'antigravity',
                    status: 'ok',
                    updatedAt: now,
                    windows: parsed.windows,
                    errorCode: null,
                    errorMessage: null,
                };
            }
            if (parsed.errorText && isAuthErrorText(parsed.errorText)) {
                return {
                    provider: 'antigravity',
                    status: 'unauthenticated',
                    updatedAt: now,
                    windows: [],
                    errorCode: 'not-signed-in',
                };
            }
        }
        if (stderr && isAuthErrorText(stderr)) {
            return {
                provider: 'antigravity',
                status: 'unauthenticated',
                updatedAt: now,
                windows: [],
                errorCode: 'not-signed-in',
            };
        }
        if (err?.killed || err?.code === 'ETIMEDOUT') {
            return {
                provider: 'antigravity',
                status: 'error',
                updatedAt: now,
                windows: [],
                errorCode: 'timeout',
            };
        }
        return {
            provider: 'antigravity',
            status: 'error',
            updatedAt: now,
            windows: [],
            errorCode: 'probe-failed',
        };
    }
}
