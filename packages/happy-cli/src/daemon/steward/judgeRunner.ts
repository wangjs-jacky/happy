import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import type { StewardEffort, StewardEngine, StewardTokenUsage } from '@slopus/happy-wire';
import { buildClaudeProcessEnv } from '@/claude/sdk/claudeProcessEnv';
import { resolveCodexExecutablePath } from '@/codex/codexAppServerClient';
import { resolveCodexHome } from '@/codex/codexHome';

export interface StewardJudgeRunInput {
    engine: StewardEngine;
    model: string;
    effort: StewardEffort;
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
    timeoutMs?: number;
}

export interface StewardJudgeRunResult {
    text: string;
    usage: StewardTokenUsage;
    actualModel?: string;
}

export type StewardJudgeExecutor = (input: StewardJudgeRunInput) => Promise<StewardJudgeRunResult>;

export interface StewardJudgeBinaryConfig {
    codexBinary?: string;
    codexHome?: string;
    claudeBinary?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

function emptyUsage(): StewardTokenUsage {
    return { inputTokens: null, cachedInputTokens: null, outputTokens: null, reported: false };
}

function finiteInt(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return Math.round(value);
}

export function extractCodexTokenUsage(raw: unknown): StewardTokenUsage | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const candidate = (obj.last && typeof obj.last === 'object' ? obj.last
        : obj.total && typeof obj.total === 'object' ? obj.total
        : obj.last_token_usage && typeof obj.last_token_usage === 'object' ? obj.last_token_usage
        : obj.total_token_usage && typeof obj.total_token_usage === 'object' ? obj.total_token_usage
        : obj) as Record<string, unknown>;

    const inputTokens = finiteInt(candidate.inputTokens ?? candidate.input_tokens);
    const cachedInputTokens = finiteInt(candidate.cachedInputTokens ?? candidate.cached_input_tokens ?? candidate.cache_read_input_tokens);
    const outputTokens = finiteInt(candidate.outputTokens ?? candidate.output_tokens);
    if (inputTokens === null && outputTokens === null && cachedInputTokens === null) {
        return null;
    }
    return {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        reported: true,
    };
}

export function extractClaudeTokenUsage(raw: unknown): StewardTokenUsage | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const inputTokens = finiteInt(obj.input_tokens ?? obj.inputTokens);
    const cachedInputTokens = finiteInt(obj.cache_read_input_tokens ?? obj.cached_input_tokens ?? obj.cachedInputTokens);
    const outputTokens = finiteInt(obj.output_tokens ?? obj.outputTokens);
    if (inputTokens === null && outputTokens === null && cachedInputTokens === null) {
        return null;
    }
    return {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        reported: true,
    };
}

function buildCodexArgs(model: string, effort: StewardEffort): string[] {
    const config: Record<string, unknown> = {
        'features.code_mode': false,
        'features.code_mode_host': false,
        'features.view_image': false,
        'features.browser_use_external': false,
        'features.in_app_browser': false,
        'features.in_app_local_automation': false,
        'features.artifact': false,
        'features.skill_mcp_dependency_install': false,
        'features.tool_suggest': false,
        'features.remote_plugin': false,
        'features.realtime_conversation': false,
        'features.tool_call_mcp_elicitation': false,
        'features.auth_elicitation': false,
        'features.workspace_dependencies': false,
        'features.goals': false,
        'features.sleep_tool': false,
        'features.shell_snapshot': false,
        'features.daemon_auto_start': false,
        'features.shell_tool': false,
        'features.unified_exec': false,
        'features.apply_patch_freeform': false,
        'features.apps': false,
        'features.plugins': false,
        'features.multi_agent': false,
        'features.browser_use': false,
        'features.computer_use': false,
        'features.image_generation': false,
        'features.hooks': false,
        'features.skill_search': false,
        'features.skip_host_skill_discovery': true,
        'features.memories': false,
        web_search: 'disabled',
        project_doc_max_bytes: 0,
        model,
        model_reasoning_effort: effort,
    };
    const args = ['app-server', '--stdio'];
    for (const [key, value] of Object.entries(config)) {
        args.push('-c', `${key}=${JSON.stringify(value)}`);
    }
    return args;
}

function buildCodexEnv(sourceEnv: NodeJS.ProcessEnv, codexHome: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...sourceEnv,
        CODEX_HOME: codexHome,
    };
    const proxy = sourceEnv.HAPPY_CODEX_PROXY_URL || sourceEnv.CODEX_PROXY_URL;
    if (proxy) {
        env.HTTP_PROXY = env.HTTP_PROXY || proxy;
        env.HTTPS_PROXY = env.HTTPS_PROXY || proxy;
        env.http_proxy = env.http_proxy || proxy;
        env.https_proxy = env.https_proxy || proxy;
    }
    return env;
}

async function runCodexJudge(
    input: StewardJudgeRunInput,
    binaries?: StewardJudgeBinaryConfig,
): Promise<StewardJudgeRunResult> {
    input.signal.throwIfAborted();
    const sourceEnv = binaries?.env ?? process.env;
    const binary = binaries?.codexBinary ?? resolveCodexExecutablePath();
    const codexHome = binaries?.codexHome ?? resolveCodexHome({ env: sourceEnv });
    const cwd = binaries?.cwd ?? tmpdir();
    const args = buildCodexArgs(input.model, input.effort);

    const child = spawn(binary, args, {
        cwd,
        env: buildCodexEnv(sourceEnv, codexHome),
        stdio: ['pipe', 'pipe', 'pipe'],
    });

    let serial = 0;
    let text = '';
    let usage: StewardTokenUsage = emptyUsage();
    let actualModel: string | undefined;
    let settled = false;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

    let resolveDone!: (result: StewardJudgeRunResult) => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<StewardJudgeRunResult>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });
    void done.catch(() => undefined);

    const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        rejectDone(error);
        for (const call of pending.values()) call.reject(error);
        pending.clear();
        child.kill();
    };

    const send = (payload: unknown) => {
        if (!settled && child.stdin.writable) {
            child.stdin.write(`${JSON.stringify(payload)}\n`);
        }
    };
    const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
        const id = ++serial;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
    });

    child.on('error', () => fail(new Error('codex-unavailable')));
    child.on('exit', () => fail(new Error('codex-disconnected')));
    child.stdin.on('error', () => fail(new Error('codex-disconnected')));
    child.stderr.resume();

    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
        if (line.length > 512 * 1024) {
            fail(new Error('output-limit'));
            return;
        }
        let event: any;
        try {
            event = JSON.parse(line);
        } catch {
            return;
        }
        if (event.id != null && event.method) {
            send({ id: event.id, error: { code: -32601, message: 'Tools unavailable in steward judge' } });
            fail(new Error('tool-request-denied'));
            return;
        }
        if (event.id != null) {
            const call = pending.get(event.id);
            if (!call) return;
            pending.delete(event.id);
            if (event.error) {
                call.reject(new Error(typeof event.error?.message === 'string' ? event.error.message : 'codex-rpc-error'));
            } else {
                call.resolve(event.result);
            }
            return;
        }
        if (event.method === 'thread/tokenUsage/updated') {
            const parsed = extractCodexTokenUsage(event.params?.tokenUsage ?? event.params);
            if (parsed) usage = parsed;
            return;
        }
        if (event.method === 'item/started') {
            const itemType = event.params?.item?.type;
            if (itemType && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(itemType)) {
                fail(new Error('tool-request-denied'));
                return;
            }
        }
        if (event.method === 'item/agentMessage/delta' && typeof event.params?.delta === 'string') {
            text += event.params.delta;
            if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) {
                fail(new Error('output-limit'));
            }
            return;
        }
        if (event.method === 'turn/completed') {
            const maybeUsage = extractCodexTokenUsage(event.params?.turn?.usage ?? event.params?.usage);
            if (maybeUsage) usage = maybeUsage;
            if (event.params?.turn?.status !== 'completed' || !text.trim()) {
                fail(new Error('codex-turn-failed'));
            } else {
                settled = true;
                resolveDone({ text: text.trim(), usage, actualModel });
            }
        }
    });

    const onAbort = () => fail(new Error('cancelled'));
    input.signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => fail(new Error('timeout')), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    try {
        if (!child.pid) throw new Error('codex-unavailable');
        await request('initialize', {
            clientInfo: { name: 'paws_steward_judge', version: '1' },
            capabilities: { experimentalApi: true },
        });
        send({ method: 'initialized', params: {} });
        const started = await request('thread/start', {
            ephemeral: true,
            environments: [],
            selectedCapabilityRoots: [],
            dynamicTools: [],
            approvalPolicy: 'never',
            sandbox: 'read-only',
            model: input.model,
            baseInstructions: input.systemPrompt,
            developerInstructions: 'Return strictly valid JSON only. No tools, files, or network calls.',
        });
        const threadId = started?.thread?.id;
        if (typeof threadId !== 'string' || !threadId) throw new Error('codex-thread-failed');
        if (typeof started?.model === 'string' && started.model) actualModel = started.model;
        await request('turn/start', {
            threadId,
            input: [{ type: 'text', text: input.userPrompt }],
            environments: [],
            model: input.model,
            effort: input.effort,
        });
        return await done;
    } finally {
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        settled = true;
        child.kill();
        lines.close();
        await new Promise<void>(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) {
                resolve();
                return;
            }
            const hardKill = setTimeout(() => child.kill('SIGKILL'), 1500);
            child.once('close', () => {
                clearTimeout(hardKill);
                resolve();
            });
        });
    }
}

async function runClaudeJudge(
    input: StewardJudgeRunInput,
    binaries?: StewardJudgeBinaryConfig,
): Promise<StewardJudgeRunResult> {
    input.signal.throwIfAborted();
    const binary = binaries?.claudeBinary ?? 'claude';
    const cwd = binaries?.cwd ?? tmpdir();
    const env = binaries?.env ?? buildClaudeProcessEnv();
    const args = [
        '--print',
        '--verbose',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--include-partial-messages',
        '--setting-sources', '',
        '--tools', '',
        '--strict-mcp-config',
        '--mcp-config', '{"mcpServers":{}}',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--permission-mode', 'dontAsk',
        '--model', input.model,
        '--system-prompt', input.systemPrompt,
    ];

    const child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });

    let text = '';
    let usage: StewardTokenUsage = emptyUsage();
    let actualModel: string | undefined;
    let settled = false;

    let resolveDone!: (result: StewardJudgeRunResult) => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<StewardJudgeRunResult>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });
    void done.catch(() => undefined);

    const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        rejectDone(error);
        child.kill();
    };

    child.on('error', () => fail(new Error('claude-unavailable')));
    child.on('exit', () => fail(new Error('claude-disconnected')));
    child.stdin.on('error', () => fail(new Error('claude-disconnected')));
    child.stderr.resume();

    lines.on('line', line => {
        if (line.length > 512 * 1024) {
            fail(new Error('output-limit'));
            return;
        }
        let event: any;
        try {
            event = JSON.parse(line);
        } catch {
            return;
        }
        if (event.type === 'system' && event.subtype === 'init') {
            if (typeof event.model === 'string' && event.model) actualModel = event.model;
            return;
        }
        if (event.type === 'stream_event') {
            if (event.event?.content_block?.type === 'tool_use') {
                fail(new Error('tool-request-denied'));
                return;
            }
            if (event.event?.delta?.type === 'text_delta' && typeof event.event.delta.text === 'string') {
                text += event.event.delta.text;
                if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) fail(new Error('output-limit'));
            }
            return;
        }
        if (event.type === 'assistant') {
            if (event.error) {
                fail(new Error('claude-error'));
                return;
            }
            const parts = Array.isArray(event.message?.content) ? event.message.content : [];
            if (parts.some((p: any) => p?.type === 'tool_use')) {
                fail(new Error('tool-request-denied'));
                return;
            }
            const full = parts.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('');
            if (full) text = full;
            if (typeof event.message?.model === 'string') actualModel = event.message.model;
            const maybeUsage = extractClaudeTokenUsage(event.message?.usage);
            if (maybeUsage) usage = maybeUsage;
            return;
        }
        if (event.type === 'result') {
            const maybeUsage = extractClaudeTokenUsage(event.usage);
            if (maybeUsage) usage = maybeUsage;
            if (event.is_error || event.subtype !== 'success') {
                fail(new Error('claude-turn-failed'));
                return;
            }
            if (!text && typeof event.result === 'string') text = event.result;
            if (!text.trim()) {
                fail(new Error('empty-reply'));
                return;
            }
            settled = true;
            resolveDone({ text: text.trim(), usage, actualModel });
        }
    });

    const onAbort = () => fail(new Error('cancelled'));
    input.signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => fail(new Error('timeout')), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    try {
        if (!child.pid) throw new Error('claude-unavailable');
        if (input.signal.aborted) {
            onAbort();
        } else if (!settled) {
            child.stdin.end(`${JSON.stringify({
                type: 'user',
                message: {
                    role: 'user',
                    content: [{ type: 'text', text: input.userPrompt }],
                },
            })}\n`);
        }
        return await done;
    } finally {
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        settled = true;
        child.kill();
        lines.close();
        await new Promise<void>(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) {
                resolve();
                return;
            }
            const hardKill = setTimeout(() => child.kill('SIGKILL'), 1500);
            child.once('close', () => {
                clearTimeout(hardKill);
                resolve();
            });
        });
    }
}

export function createStewardJudgeRunner(binaries?: StewardJudgeBinaryConfig): StewardJudgeExecutor {
    return async (input: StewardJudgeRunInput) => {
        if (input.engine === 'claude') {
            return runClaudeJudge(input, binaries);
        }
        return runCodexJudge(input, binaries);
    };
}
