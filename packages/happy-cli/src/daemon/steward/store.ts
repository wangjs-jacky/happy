import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod';
import {
    DEFAULT_STEWARD_CONFIG,
    StewardConfigSchema,
    StewardJudgmentRecordSchema,
    StewardMemoryRuleSchema,
    StewardUsageBucketSchema,
    createEmptyStewardUsageBucket,
    type StewardConfig,
    type StewardConfigPatch,
    type StewardFeedback,
    type StewardJudgmentRecord,
    type StewardMemoryPolarity,
    type StewardMemoryRule,
    type StewardMemoryScope,
    type StewardMemoryState,
    type StewardTokenUsage,
    type StewardUsageBucket,
    type StewardUsageStats,
} from '@slopus/happy-wire';

const MAX_PERSISTED_LOGS = 200;
const MAX_PERSISTED_MEMORIES = 120;
const MAX_DAILY_BUCKETS = 35;

const SessionStateSchema = z.object({
    mutedSessionIds: z.array(z.string()).default([]),
    lastSuggestedTurnBySession: z.record(z.string(), z.number().int().nonnegative()).default({}),
});

const UsageStoreSchema = z.object({
    daily: z.record(z.string(), StewardUsageBucketSchema).default({}),
    all: StewardUsageBucketSchema.default(() => createEmptyStewardUsageBucket()),
});

type UsageStoreData = z.infer<typeof UsageStoreSchema>;
type SessionStateData = z.infer<typeof SessionStateSchema>;

function dayKey(timestampMs: number): string {
    const d = new Date(timestampMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function modelBucketKey(engine: string, model: string, effort?: string | null): string {
    const label = engine === 'codex' ? 'Codex' : 'Claude';
    return effort ? `${label} · ${model} (${effort})` : `${label} · ${model}`;
}

function mergeUsageBuckets(buckets: StewardUsageBucket[]): StewardUsageBucket {
    const out = createEmptyStewardUsageBucket();
    for (const bucket of buckets) {
        out.runs += bucket.runs;
        out.silent += bucket.silent;
        out.suggested += bucket.suggested;
        out.accepted += bucket.accepted;
        out.dismissed += bucket.dismissed;
        out.cancelled += bucket.cancelled;
        out.totalDurationMs += bucket.totalDurationMs;
        for (const [modelKey, row] of Object.entries(bucket.byModel)) {
            const target = out.byModel[modelKey] ?? {
                runs: 0,
                reportedRuns: 0,
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
            };
            target.runs += row.runs;
            target.reportedRuns += row.reportedRuns;
            target.inputTokens += row.inputTokens;
            target.cachedInputTokens += row.cachedInputTokens;
            target.outputTokens += row.outputTokens;
            out.byModel[modelKey] = target;
        }
    }
    return out;
}

function applyRunToBucket(
    bucket: StewardUsageBucket,
    input: {
        modelKey: string;
        outcome: StewardJudgmentRecord['outcome'];
        durationMs: number;
        usage: StewardTokenUsage;
    },
): void {
    bucket.runs += 1;
    bucket.totalDurationMs += Math.max(0, Math.round(input.durationMs));
    if (input.outcome === 'suggested' || input.outcome === 'option_recommended') {
        bucket.suggested += 1;
    } else if (input.outcome === 'cancelled') {
        bucket.cancelled += 1;
    } else {
        bucket.silent += 1;
    }

    const row = bucket.byModel[input.modelKey] ?? {
        runs: 0,
        reportedRuns: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
    };
    row.runs += 1;
    if (input.usage.reported) {
        row.reportedRuns += 1;
        row.inputTokens += input.usage.inputTokens ?? 0;
        row.cachedInputTokens += input.usage.cachedInputTokens ?? 0;
        row.outputTokens += input.usage.outputTokens ?? 0;
    }
    bucket.byModel[input.modelKey] = row;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
    await rename(tempPath, filePath);
}

async function readJsonSafe<T>(filePath: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
    try {
        const raw = await readFile(filePath, 'utf8');
        const parsed = schema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : fallback;
    } catch {
        return fallback;
    }
}

export class StewardStore {
    private readonly dir: string;
    private readonly configPath: string;
    private readonly memoriesPath: string;
    private readonly logsPath: string;
    private readonly sessionsPath: string;
    private readonly usagePath: string;
    private queue: Promise<unknown> = Promise.resolve();

    private loaded = false;
    private config: StewardConfig = { ...DEFAULT_STEWARD_CONFIG, thresholds: { ...DEFAULT_STEWARD_CONFIG.thresholds } };
    private memories: StewardMemoryRule[] = [];
    private logs: StewardJudgmentRecord[] = [];
    private sessions: SessionStateData = { mutedSessionIds: [], lastSuggestedTurnBySession: {} };
    private usage: UsageStoreData = { daily: {}, all: createEmptyStewardUsageBucket() };

    constructor(baseDir: string) {
        this.dir = baseDir;
        this.configPath = join(this.dir, 'config.json');
        this.memoriesPath = join(this.dir, 'memories.json');
        this.logsPath = join(this.dir, 'logs.json');
        this.sessionsPath = join(this.dir, 'sessions.json');
        this.usagePath = join(this.dir, 'usage.json');
    }

    private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.queue.then(fn, fn);
        this.queue = next.then(() => undefined, () => undefined);
        return next;
    }

    private async ensureLoaded(): Promise<void> {
        if (this.loaded) return;
        this.config = await readJsonSafe(this.configPath, StewardConfigSchema, {
            ...DEFAULT_STEWARD_CONFIG,
            thresholds: { ...DEFAULT_STEWARD_CONFIG.thresholds },
        });
        this.memories = await readJsonSafe(this.memoriesPath, z.array(StewardMemoryRuleSchema), []);
        this.logs = await readJsonSafe(this.logsPath, z.array(StewardJudgmentRecordSchema), []);
        this.sessions = await readJsonSafe(this.sessionsPath, SessionStateSchema, {
            mutedSessionIds: [],
            lastSuggestedTurnBySession: {},
        });
        this.usage = await readJsonSafe(this.usagePath, UsageStoreSchema, {
            daily: {},
            all: createEmptyStewardUsageBucket(),
        });
        this.loaded = true;
    }

    async getConfig(): Promise<StewardConfig> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            return { ...this.config, thresholds: { ...this.config.thresholds } };
        });
    }

    async updateConfig(patch: StewardConfigPatch): Promise<StewardConfig> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const merged = StewardConfigSchema.parse({
                ...this.config,
                ...patch,
                // Phase 1 keeps mode safely validated while schema supports future auto mode
                thresholds: {
                    ...this.config.thresholds,
                    ...(patch.thresholds ?? {}),
                },
            });
            this.config = merged;
            await atomicWriteJson(this.configPath, merged);
            return { ...merged, thresholds: { ...merged.thresholds } };
        });
    }

    async isSessionMuted(sessionId: string): Promise<boolean> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            return this.sessions.mutedSessionIds.includes(sessionId);
        });
    }

    async setSessionMuted(sessionId: string, muted: boolean): Promise<boolean> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const set = new Set(this.sessions.mutedSessionIds);
            if (muted) set.add(sessionId);
            else set.delete(sessionId);
            this.sessions.mutedSessionIds = [...set].slice(-500);
            await atomicWriteJson(this.sessionsPath, this.sessions);
            return muted;
        });
    }

    async getLastSuggestedTurn(sessionId: string): Promise<number | null> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const turn = this.sessions.lastSuggestedTurnBySession[sessionId];
            return typeof turn === 'number' ? turn : null;
        });
    }

    async getMemories(): Promise<StewardMemoryRule[]> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            return this.memories.map(m => ({ ...m }));
        });
    }

    async getRecentLogs(sessionId?: string, limit = 30): Promise<StewardJudgmentRecord[]> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const filtered = sessionId ? this.logs.filter(l => l.sessionId === sessionId) : this.logs;
            return filtered.slice(0, limit).map(l => ({ ...l }));
        });
    }

    async getUsageStats(nowMs = Date.now()): Promise<StewardUsageStats> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            return this.computeUsageStatsUnlocked(nowMs);
        });
    }

    private computeUsageStatsUnlocked(nowMs: number): StewardUsageStats {
        const todayKey = dayKey(nowMs);
        const today = this.usage.daily[todayKey]
            ? mergeUsageBuckets([this.usage.daily[todayKey]])
            : createEmptyStewardUsageBucket();

        const last7Keys = new Set<string>();
        for (let i = 0; i < 7; i++) {
            last7Keys.add(dayKey(nowMs - i * 86_400_000));
        }
        const last7Buckets = Object.entries(this.usage.daily)
            .filter(([key]) => last7Keys.has(key))
            .map(([, bucket]) => bucket);

        return {
            today,
            last7d: mergeUsageBuckets(last7Buckets),
            all: mergeUsageBuckets([this.usage.all]),
        };
    }

    private trimOldDailyBucketsUnlocked(): void {
        const keys = Object.keys(this.usage.daily).sort();
        if (keys.length <= MAX_DAILY_BUCKETS) return;
        const dropCount = keys.length - MAX_DAILY_BUCKETS;
        for (let i = 0; i < dropCount; i++) {
            delete this.usage.daily[keys[i]];
        }
    }

    async appendJudgment(
        record: StewardJudgmentRecord,
        opts?: { recordUsage?: boolean; suggestedTurnCount?: number },
    ): Promise<{ record: StewardJudgmentRecord; stats: StewardUsageStats }> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            this.logs.unshift(record);
            if (this.logs.length > MAX_PERSISTED_LOGS) {
                this.logs = this.logs.slice(0, MAX_PERSISTED_LOGS);
            }
            await atomicWriteJson(this.logsPath, this.logs);

            if (opts?.recordUsage !== false) {
                const key = dayKey(record.createdAt);
                const dailyBucket = this.usage.daily[key] ?? createEmptyStewardUsageBucket();
                const mKey = modelBucketKey(record.engine, record.model, record.effort);
                const payload = {
                    modelKey: mKey,
                    outcome: record.outcome,
                    durationMs: record.durationMs,
                    usage: record.usage,
                };
                applyRunToBucket(dailyBucket, payload);
                applyRunToBucket(this.usage.all, payload);
                this.usage.daily[key] = dailyBucket;
                this.trimOldDailyBucketsUnlocked();
                await atomicWriteJson(this.usagePath, this.usage);
            }

            if (typeof opts?.suggestedTurnCount === 'number'
                && (record.outcome === 'suggested' || record.outcome === 'option_recommended')) {
                this.sessions.lastSuggestedTurnBySession[record.sessionId] = opts.suggestedTurnCount;
                await atomicWriteJson(this.sessionsPath, this.sessions);
            }

            return {
                record: { ...record },
                stats: this.computeUsageStatsUnlocked(record.createdAt),
            };
        });
    }

    async recordOutcome(
        logId: string,
        outcome: 'accepted' | 'dismissed',
        nowMs = Date.now(),
    ): Promise<{ record: StewardJudgmentRecord | null; stats: StewardUsageStats; memory?: StewardMemoryRule }> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const record = this.logs.find(item => item.id === logId);
            if (!record) {
                return { record: null, stats: this.computeUsageStatsUnlocked(nowMs) };
            }
            const alreadyDecided = record.outcome === 'accepted' || record.outcome === 'dismissed';
            record.outcome = outcome;
            await atomicWriteJson(this.logsPath, this.logs);

            if (!alreadyDecided) {
                const key = dayKey(record.createdAt);
                const daily = this.usage.daily[key] ?? createEmptyStewardUsageBucket();
                if (outcome === 'accepted') {
                    daily.accepted += 1;
                    this.usage.all.accepted += 1;
                } else {
                    daily.dismissed += 1;
                    this.usage.all.dismissed += 1;
                }
                this.usage.daily[key] = daily;
                await atomicWriteJson(this.usagePath, this.usage);
            }

            let memory: StewardMemoryRule | undefined;
            const memoryKey = record.memoryKey || record.suggestion?.memoryKey || record.optionRecommendation?.memoryKey;
            if (memoryKey && !alreadyDecided) {
                const polarity: StewardMemoryPolarity = outcome === 'accepted' ? 'positive' : 'negative';
                const trigger = record.suggestion?.reason
                    || record.optionRecommendation?.basis
                    || record.summary;
                const choice = outcome === 'accepted'
                    ? (record.suggestion?.ctaLabel || record.optionRecommendation?.optionText || record.summary)
                    : `减少提醒：${record.suggestion?.ctaLabel || record.summary}`;
                memory = await this.recordPreferenceEvidenceUnlocked({
                    key: memoryKey,
                    polarity,
                    scope: record.projectPath ? 'project' : 'global',
                    scopeTarget: record.projectPath ?? null,
                    trigger,
                    choice,
                    evidenceLabel: outcome === 'accepted' ? '采纳' : '忽略',
                    nowMs,
                });
            }

            return {
                record: { ...record },
                stats: this.computeUsageStatsUnlocked(nowMs),
                ...(memory ? { memory } : {}),
            };
        });
    }

    async recordFeedback(
        logId: string,
        feedback: StewardFeedback,
        note?: string | null,
        nowMs = Date.now(),
    ): Promise<{ record: StewardJudgmentRecord | null; memory?: StewardMemoryRule }> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const record = this.logs.find(item => item.id === logId);
            if (!record) return { record: null };

            const trimmedNote = note?.trim() || null;
            record.feedback = feedback;
            if (trimmedNote !== null) record.feedbackNote = trimmedNote;
            await atomicWriteJson(this.logsPath, this.logs);

            const memoryKey = record.memoryKey
                || record.suggestion?.memoryKey
                || record.optionRecommendation?.memoryKey
                || `feedback-${record.id.slice(0, 8)}`;
            const polarity: StewardMemoryPolarity = feedback === 'up' ? 'positive' : 'negative';
            const trigger = record.suggestion?.reason || record.summary || '同类对话节点';
            const choice = trimmedNote
                ? trimmedNote
                : feedback === 'up'
                    ? (record.suggestion?.ctaLabel || record.optionRecommendation?.optionText || record.summary)
                    : `减少或纠正这类提醒：${record.suggestion?.ctaLabel || record.summary}`;

            const memory = await this.recordPreferenceEvidenceUnlocked({
                key: memoryKey,
                polarity,
                scope: record.projectPath ? 'project' : 'global',
                scopeTarget: record.projectPath ?? null,
                trigger,
                choice,
                evidenceLabel: feedback === 'up' ? '点赞认可' : '点踩纠偏',
                note: trimmedNote,
                nowMs,
            });

            return { record: { ...record }, memory };
        });
    }

    private async recordPreferenceEvidenceUnlocked(input: {
        key: string;
        polarity: StewardMemoryPolarity;
        scope: StewardMemoryScope;
        scopeTarget: string | null;
        trigger: string;
        choice: string;
        evidenceLabel: string;
        note?: string | null;
        nowMs: number;
    }): Promise<StewardMemoryRule> {
        const existing = this.memories.find(
            item => item.kind === 'preference'
                && item.key === input.key
                && item.polarity === input.polarity
                && item.scope === input.scope
                && (item.scopeTarget ?? null) === input.scopeTarget,
        );
        if (existing) {
            existing.evidenceCount += 1;
            existing.evidenceLabel = input.evidenceLabel;
            existing.state = 'active';
            if (input.note) {
                existing.choice = input.choice;
                existing.note = input.note;
            }
            existing.updatedAt = input.nowMs;
            this.memories.sort((a, b) => b.updatedAt - a.updatedAt);
            await atomicWriteJson(this.memoriesPath, this.memories);
            return { ...existing };
        }

        const rule: StewardMemoryRule = StewardMemoryRuleSchema.parse({
            id: randomUUID(),
            key: input.key,
            kind: 'preference', // NEVER auto-promotes to action_grant (confirmation-ops invariant)
            polarity: input.polarity,
            scope: input.scope,
            scopeTarget: input.scopeTarget,
            trigger: input.trigger.slice(0, 400),
            choice: input.choice.slice(0, 400),
            state: 'active',
            evidenceCount: 1,
            evidenceLabel: input.evidenceLabel,
            note: input.note ?? null,
            supersedes: null,
            createdAt: input.nowMs,
            updatedAt: input.nowMs,
        });
        this.memories.unshift(rule);
        if (this.memories.length > MAX_PERSISTED_MEMORIES) {
            this.memories = this.memories.slice(0, MAX_PERSISTED_MEMORIES);
        }
        await atomicWriteJson(this.memoriesPath, this.memories);
        return { ...rule };
    }

    async upsertMemory(input: {
        id?: string;
        key?: string;
        polarity: StewardMemoryPolarity;
        scope: StewardMemoryScope;
        scopeTarget?: string | null;
        trigger: string;
        choice: string;
        note?: string | null;
    }, nowMs = Date.now()): Promise<StewardMemoryRule> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            if (input.id) {
                const existing = this.memories.find(item => item.id === input.id);
                if (existing) {
                    if (existing.kind !== 'preference') {
                        throw new Error('Only preference rules can be edited in Phase 1');
                    }
                    existing.polarity = input.polarity;
                    existing.scope = input.scope;
                    existing.scopeTarget = input.scope === 'global' ? null : (input.scopeTarget ?? existing.scopeTarget ?? null);
                    existing.trigger = input.trigger.trim();
                    existing.choice = input.choice.trim();
                    existing.note = input.note ?? existing.note ?? null;
                    existing.state = 'active';
                    existing.updatedAt = nowMs;
                    this.memories.sort((a, b) => b.updatedAt - a.updatedAt);
                    await atomicWriteJson(this.memoriesPath, this.memories);
                    return { ...existing };
                }
            }

            const rule: StewardMemoryRule = StewardMemoryRuleSchema.parse({
                id: randomUUID(),
                key: input.key?.trim() || `custom-${randomUUID().slice(0, 8)}`,
                kind: 'preference',
                polarity: input.polarity,
                scope: input.scope,
                scopeTarget: input.scope === 'global' ? null : (input.scopeTarget ?? null),
                trigger: input.trigger.trim(),
                choice: input.choice.trim(),
                state: 'active',
                evidenceCount: 1,
                evidenceLabel: '手动编辑',
                note: input.note ?? null,
                supersedes: null,
                createdAt: nowMs,
                updatedAt: nowMs,
            });
            this.memories.unshift(rule);
            if (this.memories.length > MAX_PERSISTED_MEMORIES) {
                this.memories = this.memories.slice(0, MAX_PERSISTED_MEMORIES);
            }
            await atomicWriteJson(this.memoriesPath, this.memories);
            return { ...rule };
        });
    }

    async toggleMemoryState(id: string, state: StewardMemoryState, nowMs = Date.now()): Promise<StewardMemoryRule | null> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const existing = this.memories.find(item => item.id === id);
            if (!existing) return null;
            existing.state = state;
            existing.updatedAt = nowMs;
            await atomicWriteJson(this.memoriesPath, this.memories);
            return { ...existing };
        });
    }

    async deleteMemory(id: string): Promise<boolean> {
        return this.runExclusive(async () => {
            await this.ensureLoaded();
            const before = this.memories.length;
            this.memories = this.memories.filter(item => item.id !== id);
            if (this.memories.length === before) return false;
            await atomicWriteJson(this.memoriesPath, this.memories);
            return true;
        });
    }
}
