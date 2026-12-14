import { randomUUID } from 'node:crypto';
import {
    STEWARD_PROTOCOL_VERSION,
    type StewardAdviseRequest,
    type StewardJudgmentRecord,
    type StewardRpcRequest,
    type StewardRpcResponse,
    type StewardStateSnapshot,
} from '@slopus/happy-wire';
import { createStewardJudgeRunner, type StewardJudgeBinaryConfig, type StewardJudgeExecutor } from './judgeRunner';
import { buildStewardJudgePrompt, parseStewardJudgeOutput, selectRelevantPreferences } from './prompt';
import { StewardStore } from './store';

export interface StewardService {
    handle(request: StewardRpcRequest): Promise<StewardRpcResponse>;
    dispose(): void;
}

export interface CreateStewardServiceOptions {
    baseDir: string;
    executor?: StewardJudgeExecutor;
    binaries?: StewardJudgeBinaryConfig;
    now?: () => number;
}

interface InFlightAdvise {
    requestId: string;
    sessionId: string;
    turnId: string;
    controller: AbortController;
}

export function createStewardService(options: CreateStewardServiceOptions): StewardService {
    const store = new StewardStore(options.baseDir);
    const executor = options.executor ?? createStewardJudgeRunner(options.binaries);
    const now = options.now ?? (() => Date.now());
    const inFlightBySession = new Map<string, InFlightAdvise>();
    const inFlightByRequest = new Map<string, InFlightAdvise>();

    async function buildStateSnapshot(sessionId?: string): Promise<StewardStateSnapshot> {
        const [config, sessionMuted, recentLogs, memories, stats] = await Promise.all([
            store.getConfig(),
            sessionId ? store.isSessionMuted(sessionId) : Promise.resolve(false),
            store.getRecentLogs(sessionId, 30),
            store.getMemories(),
            store.getUsageStats(now()),
        ]);
        return {
            protocolVersion: STEWARD_PROTOCOL_VERSION,
            config,
            sessionMuted,
            recentLogs,
            memories,
            stats,
        };
    }

    function cancelMatching(filter: { requestId?: string; sessionId?: string }): boolean {
        let cancelled = false;
        if (filter.requestId) {
            const active = inFlightByRequest.get(filter.requestId);
            if (active) {
                active.controller.abort();
                inFlightByRequest.delete(active.requestId);
                if (inFlightBySession.get(active.sessionId) === active) {
                    inFlightBySession.delete(active.sessionId);
                }
                cancelled = true;
            }
        }
        if (filter.sessionId) {
            const active = inFlightBySession.get(filter.sessionId);
            if (active) {
                active.controller.abort();
                inFlightBySession.delete(filter.sessionId);
                inFlightByRequest.delete(active.requestId);
                cancelled = true;
            }
        }
        return cancelled;
    }

    async function handleAdvise(request: StewardAdviseRequest): Promise<StewardRpcResponse> {
        const [config, muted, memories, lastSuggestedTurn] = await Promise.all([
            store.getConfig(),
            store.isSessionMuted(request.sessionId),
            store.getMemories(),
            store.getLastSuggestedTurn(request.sessionId),
        ]);

        // Zero-cost pre-flight gates (never spawn judge subprocess when gated out!)
        const hasOptions = Boolean(request.options?.length);
        const relevantPrefs = selectRelevantPreferences(memories, request.sessionId, request.projectPath);
        const hasActivePositivePref = relevantPrefs.some(rule => rule.polarity === 'positive' && rule.state === 'active');

        if (!config.enabled || muted) {
            return { success: true, record: null, stats: await store.getUsageStats(now()) };
        }
        if (request.hasDraft && !config.thresholds.allowWithDraft) {
            return { success: true, record: null, stats: await store.getUsageStats(now()) };
        }
        // Options with active preferences bypass minChars/minTurns so option recommendation still lights up cleanly.
        const eligibleForOptionRec = hasOptions && hasActivePositivePref;
        if (!eligibleForOptionRec) {
            if (request.turnCount < config.thresholds.minTurns || request.lastAssistantChars < config.thresholds.minChars) {
                return { success: true, record: null, stats: await store.getUsageStats(now()) };
            }
            if (lastSuggestedTurn !== null && (request.turnCount - lastSuggestedTurn) < config.thresholds.cooldownTurns) {
                return { success: true, record: null, stats: await store.getUsageStats(now()) };
            }
        }

        // Deduplicate same turn in-flight; abort older stale turn on the same session.
        const existing = inFlightBySession.get(request.sessionId);
        if (existing) {
            if (existing.turnId === request.turnId) {
                return { success: true, record: null, stats: await store.getUsageStats(now()) };
            }
            cancelMatching({ sessionId: request.sessionId });
        }

        const controller = new AbortController();
        const entry: InFlightAdvise = {
            requestId: request.requestId,
            sessionId: request.sessionId,
            turnId: request.turnId,
            controller,
        };
        inFlightBySession.set(request.sessionId, entry);
        inFlightByRequest.set(request.requestId, entry);

        const startedAt = now();
        const prompt = buildStewardJudgePrompt(request, relevantPrefs);

        try {
            const run = await executor({
                engine: config.engine,
                model: config.model,
                effort: config.effort,
                systemPrompt: prompt.systemPrompt,
                userPrompt: prompt.userPrompt,
                signal: controller.signal,
            });
            const durationMs = Math.max(0, now() - startedAt);
            const parsed = parseStewardJudgeOutput(run.text, request, relevantPrefs);
            const record: StewardJudgmentRecord = {
                id: randomUUID(),
                sessionId: request.sessionId,
                turnId: request.turnId,
                projectPath: request.projectPath ?? null,
                createdAt: now(),
                durationMs,
                engine: config.engine,
                model: run.actualModel || config.model,
                effort: config.engine === 'codex' ? config.effort : null,
                outcome: parsed.outcome,
                summary: parsed.summary,
                suggestion: parsed.outcome === 'suggested' ? parsed.suggestion : null,
                optionRecommendation: parsed.outcome === 'option_recommended' ? parsed.optionRecommendation : null,
                feedback: null,
                feedbackNote: null,
                memoryKey: parsed.memoryKey ?? null,
                usage: run.usage,
            };
            const saved = await store.appendJudgment(record, {
                recordUsage: true,
                suggestedTurnCount: (parsed.outcome === 'suggested' || parsed.outcome === 'option_recommended')
                    ? request.turnCount
                    : undefined,
            });
            return { success: true, record: saved.record, stats: saved.stats };
        } catch (error) {
            const durationMs = Math.max(0, now() - startedAt);
            const isCancelled = controller.signal.aborted
                || (error instanceof Error && (error.message === 'cancelled' || error.name === 'AbortError'));
            if (isCancelled) {
                const record: StewardJudgmentRecord = {
                    id: randomUUID(),
                    sessionId: request.sessionId,
                    turnId: request.turnId,
                    projectPath: request.projectPath ?? null,
                    createdAt: now(),
                    durationMs,
                    engine: config.engine,
                    model: config.model,
                    effort: config.engine === 'codex' ? config.effort : null,
                    outcome: 'cancelled',
                    summary: request.language?.startsWith('en') ? 'Cancelled before completion' : '已取消本轮后台判断',
                    suggestion: null,
                    optionRecommendation: null,
                    feedback: null,
                    feedbackNote: null,
                    memoryKey: null,
                    usage: { inputTokens: null, cachedInputTokens: null, outputTokens: null, reported: false },
                };
                const saved = await store.appendJudgment(record, { recordUsage: true });
                return { success: true, record: saved.record, stats: saved.stats, cancelled: true };
            }
            const message = error instanceof Error ? error.message : 'steward-judge-failed';
            const record: StewardJudgmentRecord = {
                id: randomUUID(),
                sessionId: request.sessionId,
                turnId: request.turnId,
                projectPath: request.projectPath ?? null,
                createdAt: now(),
                durationMs,
                engine: config.engine,
                model: config.model,
                effort: config.engine === 'codex' ? config.effort : null,
                outcome: 'error',
                summary: request.language?.startsWith('en') ? `Judge unavailable (${message})` : `轻判断暂不可用（${message}）`,
                suggestion: null,
                optionRecommendation: null,
                feedback: null,
                feedbackNote: null,
                memoryKey: null,
                usage: { inputTokens: null, cachedInputTokens: null, outputTokens: null, reported: false },
            };
            const saved = await store.appendJudgment(record, { recordUsage: true });
            return { success: true, record: saved.record, stats: saved.stats };
        } finally {
            if (inFlightBySession.get(request.sessionId) === entry) {
                inFlightBySession.delete(request.sessionId);
            }
            if (inFlightByRequest.get(request.requestId) === entry) {
                inFlightByRequest.delete(request.requestId);
            }
        }
    }

    return {
        async handle(request: StewardRpcRequest): Promise<StewardRpcResponse> {
            try {
                switch (request.action) {
                    case 'get_state': {
                        const state = await buildStateSnapshot(request.sessionId);
                        return { success: true, state };
                    }
                    case 'update_config': {
                        await store.updateConfig(request.patch);
                        const state = await buildStateSnapshot();
                        return { success: true, state };
                    }
                    case 'set_session_mute': {
                        await store.setSessionMuted(request.sessionId, request.muted);
                        if (request.muted) cancelMatching({ sessionId: request.sessionId });
                        const state = await buildStateSnapshot(request.sessionId);
                        return { success: true, state };
                    }
                    case 'advise':
                        return await handleAdvise(request);
                    case 'cancel': {
                        const cancelled = cancelMatching({
                            requestId: request.requestId,
                            sessionId: request.sessionId,
                        });
                        return { success: true, cancelled };
                    }
                    case 'record_outcome': {
                        const result = await store.recordOutcome(request.logId, request.outcome, now());
                        return {
                            success: true,
                            record: result.record,
                            stats: result.stats,
                            ...(result.memory ? { memory: result.memory } : {}),
                        };
                    }
                    case 'record_feedback': {
                        const result = await store.recordFeedback(request.logId, request.feedback, request.note, now());
                        const state = await buildStateSnapshot(result.record?.sessionId);
                        return {
                            success: true,
                            record: result.record,
                            ...(result.memory ? { memory: result.memory } : {}),
                            state,
                        };
                    }
                    case 'upsert_memory': {
                        const memory = await store.upsertMemory(request, now());
                        const state = await buildStateSnapshot();
                        return { success: true, memory, state };
                    }
                    case 'toggle_memory_state': {
                        const memory = await store.toggleMemoryState(request.id, request.state, now());
                        const state = await buildStateSnapshot();
                        return { success: true, ...(memory ? { memory } : {}), state };
                    }
                    case 'delete_memory': {
                        await store.deleteMemory(request.id);
                        const state = await buildStateSnapshot();
                        return { success: true, state };
                    }
                }
            } catch (error) {
                return {
                    success: false,
                    error: error instanceof Error ? error.message : 'steward-internal-error',
                };
            }
        },
        dispose(): void {
            for (const active of inFlightByRequest.values()) {
                active.controller.abort();
            }
            inFlightByRequest.clear();
            inFlightBySession.clear();
        },
    };
}
