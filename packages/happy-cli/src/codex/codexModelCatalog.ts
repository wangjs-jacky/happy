import { isAbsolute } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import {
    CodexModelCatalogRequestSchema,
    CodexModelCatalogSchema,
    type CodexModelCatalog,
    type CodexModelCatalogRequest,
} from '@slopus/happy-wire';
import type { AccountApi, CodexAccountLaunch } from '@/daemon/codexAccountLaunch';
import { finishCodexQuotaProbe, prepareCodexQuotaProbe } from '@/daemon/codexQuotaProbeRecovery';
import { CodexAppServerClient, resolveCodexAppServerConnection, type CodexAppServerConnection } from './codexAppServerClient';
import { toModelOption } from './sessionConfigMetadata';

const DEFAULT_CODEX_MODEL_CATALOG_TIMEOUT_MS = 20_000;

function applyCodexNetworkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const proxyUrl = env.HAPPY_CODEX_PROXY_URL || env.CODEX_PROXY_URL;
    return proxyUrl
        ? { ...env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl }
        : env;
}

export interface CodexModelCatalogClient {
    connect(opts?: { signal?: AbortSignal }): Promise<void>;
    listModels(opts?: { cursor?: string | null; limit?: number | null; includeHidden?: boolean | null }): Promise<{
        data: Array<{
            model: string;
            displayName: string;
            description: string;
            hidden: boolean;
            isDefault: boolean;
            supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
            defaultReasoningEffort: string;
        }>;
        nextCursor: string | null;
    }>;
    disconnect(opts?: { waitForExit?: boolean }): Promise<void>;
}

export interface ReadCodexModelCatalogDeps {
    api?: AccountApi;
    machineId?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    prepareProbe?: typeof prepareCodexQuotaProbe;
    finishProbe?: typeof finishCodexQuotaProbe;
    resolveConnection?: (env?: NodeJS.ProcessEnv) => CodexAppServerConnection;
    createClient?: (connection: CodexAppServerConnection, env: NodeJS.ProcessEnv, cwd: string) => CodexModelCatalogClient;
}

async function listVisibleCodexModels(
    client: CodexModelCatalogClient,
    timeoutMs: number,
): Promise<CodexModelCatalog['models']> {
    const abortController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                abortController.abort();
                reject(new Error(`Codex model catalog timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
        });
        return await Promise.race([
            (async () => {
                await client.connect({ signal: abortController.signal });
                const models = new Map<string, CodexModelCatalog['models'][number]>();
                const cursors = new Set<string>();
                let cursor: string | null = null;
                do {
                    const page = await client.listModels({ cursor, includeHidden: false, limit: 100 });
                    for (const model of page.data) {
                        if (model.hidden || models.has(model.model)) continue;
                        const option = toModelOption(model as Parameters<typeof toModelOption>[0]);
                        models.set(option.code, {
                            code: option.code,
                            value: option.value,
                            ...(option.isDefault ? { isDefault: true } : {}),
                            description: option.description ?? null,
                            ...(option.supportedEffortLevels ? { supportedEffortLevels: option.supportedEffortLevels } : {}),
                        });
                    }
                    cursor = page.nextCursor ?? null;
                    if (cursor && (cursors.has(cursor) || cursors.size >= 20)) {
                        throw new Error('Invalid Codex model catalog pagination');
                    }
                    if (cursor) cursors.add(cursor);
                } while (cursor);
                return [...models.values()];
            })(),
            timeoutPromise,
        ]);
    } finally {
        if (timer) clearTimeout(timer);
        abortController.abort();
        await client.disconnect({ waitForExit: true });
    }
}

export async function readCodexModelCatalog(
    rawRequest: CodexModelCatalogRequest,
    deps: ReadCodexModelCatalogDeps = {},
): Promise<CodexModelCatalog> {
    const request = CodexModelCatalogRequestSchema.parse(rawRequest);
    if (!isAbsolute(request.directory)) {
        throw new Error('Model catalog requires an absolute working directory');
    }
    const target = await realpath(request.directory);
    if (!(await stat(target)).isDirectory()) {
        throw new Error('Model catalog working directory is unavailable');
    }

    const baseEnv = deps.env ?? process.env;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_CODEX_MODEL_CATALOG_TIMEOUT_MS;
    const createClient = deps.createClient
        ?? ((connection, env, cwd) => new CodexAppServerClient(undefined, connection, env, undefined, cwd) as unknown as CodexModelCatalogClient);

    if (request.codexSessionGrant) {
        if (!deps.api || !deps.machineId) {
            throw new Error('Codex account model catalog is unavailable on this daemon');
        }
        const prepareProbe = deps.prepareProbe ?? prepareCodexQuotaProbe;
        const finishProbe = deps.finishProbe ?? finishCodexQuotaProbe;
        let launch: CodexAccountLaunch | undefined;
        try {
            launch = await prepareProbe(deps.api, deps.machineId, request.codexSessionGrant);
            const env = applyCodexNetworkEnv(launch.environment(baseEnv));
            const client = createClient({ type: 'spawn' }, env, target);
            const models = await listVisibleCodexModels(client, timeoutMs);
            return CodexModelCatalogSchema.parse({
                source: 'codex-account',
                observedAt: Date.now(),
                profileId: launch.profileId,
                models,
            });
        } finally {
            if (launch) {
                await finishProbe(launch);
            }
        }
    }

    const resolveConnection = deps.resolveConnection ?? resolveCodexAppServerConnection;
    const connection = resolveConnection(baseEnv);
    const env = applyCodexNetworkEnv(baseEnv);
    const client = createClient(connection, env, target);
    const models = await listVisibleCodexModels(client, timeoutMs);
    return CodexModelCatalogSchema.parse({
        source: 'codex-native',
        observedAt: Date.now(),
        models,
    });
}

/** Deduplicate concurrent native catalog reads per directory; keep single-use account grants isolated. */
export function createCodexModelCatalogReader(
    read: (request: CodexModelCatalogRequest) => Promise<CodexModelCatalog>,
) {
    const inFlightNative = new Map<string, Promise<CodexModelCatalog>>();
    return (raw: unknown): Promise<CodexModelCatalog> => {
        let request: CodexModelCatalogRequest;
        try {
            request = CodexModelCatalogRequestSchema.parse(raw);
        } catch (error) {
            return Promise.reject(error);
        }
        if (!isAbsolute(request.directory)) {
            return Promise.reject(new Error('Model catalog requires an absolute working directory'));
        }
        if (request.codexSessionGrant) {
            return (async () => {
                const target = await realpath(request.directory);
                if (!(await stat(target)).isDirectory()) {
                    throw new Error('Model catalog working directory is unavailable');
                }
                return read({ directory: target, codexSessionGrant: request.codexSessionGrant });
            })();
        }
        const rawKey = request.directory;
        const existingRaw = inFlightNative.get(rawKey);
        if (existingRaw) return existingRaw;
        let resolvedKey: string | null = null;
        let pending!: Promise<CodexModelCatalog>;
        pending = (async () => {
            const target = await realpath(request.directory);
            if (!(await stat(target)).isDirectory()) {
                throw new Error('Model catalog working directory is unavailable');
            }
            if (target !== rawKey) {
                const existingTarget = inFlightNative.get(target);
                if (existingTarget) return existingTarget;
                resolvedKey = target;
                inFlightNative.set(target, pending);
            }
            return read({ directory: target });
        })().finally(() => {
            if (inFlightNative.get(rawKey) === pending) inFlightNative.delete(rawKey);
            if (resolvedKey && inFlightNative.get(resolvedKey) === pending) inFlightNative.delete(resolvedKey);
        });
        inFlightNative.set(rawKey, pending);
        return pending;
    };
}
