import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStewardService } from './service';
import type { StewardJudgeExecutor } from './judgeRunner';

const createdDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'paws-steward-test-'));
    createdDirs.push(dir);
    return dir;
}

afterEach(async () => {
    await Promise.all(createdDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('createStewardService', () => {
    it('starts enabled by default with Codex gpt-6.3-astra (low) and enforces zero-cost pre-flight gates', async () => {
        const dir = await makeTempDir();
        const executor = vi.fn<StewardJudgeExecutor>(async () => ({
            text: JSON.stringify({ decision: 'silent', summary: '正常问答' }),
            usage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 30, reported: true },
        }));
        const service = createStewardService({ baseDir: dir, executor });

        const stateRes = await service.handle({ action: 'get_state', sessionId: 'sess-1' });
        expect(stateRes.success).toBe(true);
        if (!stateRes.success) throw new Error('unexpected');
        expect(stateRes.state?.config.enabled).toBe(true);
        expect(stateRes.state?.config.engine).toBe('codex');
        expect(stateRes.state?.config.model).toBe('gpt-6.3-astra');
        expect(stateRes.state?.config.effort).toBe('low');

        // Below minTurns (default 2) -> zero-cost skip without invoking executor!
        const skipShort = await service.handle({
            action: 'advise',
            requestId: 'req-skip-1',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            currentAgent: 'antigravity',
            availableAgents: ['codex', 'claude'],
            turnCount: 1,
            lastAssistantChars: 200,
            recentMessages: [{ role: 'assistant', text: 'hello' }],
        });
        expect(skipShort.success).toBe(true);
        expect(executor).not.toHaveBeenCalled();

        // Session muted -> zero-cost skip!
        await service.handle({ action: 'set_session_mute', sessionId: 'sess-1', muted: true });
        const skipMuted = await service.handle({
            action: 'advise',
            requestId: 'req-skip-2',
            sessionId: 'sess-1',
            turnId: 'turn-2',
            currentAgent: 'antigravity',
            availableAgents: ['codex', 'claude'],
            turnCount: 4,
            lastAssistantChars: 300,
            recentMessages: [{ role: 'assistant', text: 'long plan' }],
        });
        expect(skipMuted.success).toBe(true);
        expect(executor).not.toHaveBeenCalled();

        service.dispose();
    });

    it('runs with draft allowed by default, tracks real token usage, and records preference evidence without auto-promoting to action_grant', async () => {
        const dir = await makeTempDir();
        const executor = vi.fn<StewardJudgeExecutor>(async () => ({
            text: JSON.stringify({
                decision: 'suggest',
                kind: 'handoff',
                targetAgent: 'codex',
                reason: '方案已成稿，要不要交给 Codex 独立审一轮？',
                ctaLabel: '交接给 Codex',
                prefillText: '请审阅上述方案并指出边界漏洞。',
                memoryKey: 'handoff-codex-review',
                summary: '方案成稿 → 建议交接给 Codex 审阅',
            }),
            usage: { inputTokens: 1620, cachedInputTokens: 640, outputTokens: 74, reported: true },
        }));
        const service = createStewardService({ baseDir: dir, executor });

        const adviseRes = await service.handle({
            action: 'advise',
            requestId: 'req-1',
            sessionId: 'sess-1',
            turnId: 'turn-3',
            currentAgent: 'antigravity',
            availableAgents: ['codex', 'claude'],
            projectPath: '/repo/happy',
            turnCount: 3,
            lastAssistantChars: 320,
            hasDraft: true,
            recentMessages: [
                { role: 'user', text: '整理一份完整改动方案' },
                { role: 'assistant', text: '方案已整理完成。' },
            ],
        });
        expect(adviseRes.success).toBe(true);
        if (!adviseRes.success || !adviseRes.record) throw new Error('expected record');
        expect(adviseRes.record.outcome).toBe('suggested');
        expect(adviseRes.record.suggestion?.kind).toBe('handoff');
        expect(adviseRes.record.suggestion?.targetAgent).toBe('codex');
        expect(adviseRes.record.usage).toEqual({ inputTokens: 1620, cachedInputTokens: 640, outputTokens: 74, reported: true });
        expect(adviseRes.stats?.today.runs).toBe(1);
        expect(adviseRes.stats?.today.suggested).toBe(1);
        expect(adviseRes.stats?.today.byModel['Codex · gpt-6.3-astra (low)']?.inputTokens).toBe(1620);

        // Accept -> updates stats + records preference (NEVER action_grant)
        const outcomeRes = await service.handle({
            action: 'record_outcome',
            logId: adviseRes.record.id,
            outcome: 'accepted',
        });
        expect(outcomeRes.success).toBe(true);
        if (!outcomeRes.success) throw new Error('unexpected');
        expect(outcomeRes.stats?.today.accepted).toBe(1);
        expect(outcomeRes.memory?.kind).toBe('preference');
        expect(outcomeRes.memory?.polarity).toBe('positive');

        // Thumbs-down feedback with corrective note -> suppresses future matching suggestions
        const feedbackRes = await service.handle({
            action: 'record_feedback',
            logId: adviseRes.record.id,
            feedback: 'down',
            note: '这个项目前端方案别建议 Codex',
        });
        expect(feedbackRes.success).toBe(true);
        if (!feedbackRes.success) throw new Error('unexpected');
        expect(feedbackRes.memory?.polarity).toBe('negative');
        expect(feedbackRes.memory?.choice).toBe('这个项目前端方案别建议 Codex');

        // Next turn after cooldown -> same memoryKey gets suppressed safely
        const suppressedRes = await service.handle({
            action: 'advise',
            requestId: 'req-2',
            sessionId: 'sess-1',
            turnId: 'turn-6',
            currentAgent: 'antigravity',
            availableAgents: ['codex', 'claude'],
            projectPath: '/repo/happy',
            turnCount: 6,
            lastAssistantChars: 350,
            recentMessages: [{ role: 'assistant', text: '又一版前端方案。' }],
        });
        expect(suppressedRes.success).toBe(true);
        if (!suppressedRes.success || !suppressedRes.record) throw new Error('expected record');
        expect(suppressedRes.record.outcome).toBe('suppressed');
        expect(suppressedRes.record.suggestion).toBeNull();

        service.dispose();
    });

    it('recommends an option only when backed by an active preference memory, and stops when revoked', async () => {
        const dir = await makeTempDir();
        let prefId = '';
        const executor = vi.fn<StewardJudgeExecutor>(async () => ({
            text: JSON.stringify({
                decision: 'recommend_option',
                optionIndex: 1,
                basis: 'happy 项目 · 历史偏好只修 P0-P2 并复审',
                memoryKey: 'pref-p0p2',
                matchedPreferenceId: prefId,
            }),
            usage: { inputTokens: 900, cachedInputTokens: 300, outputTokens: 40, reported: true },
        }));
        const service = createStewardService({ baseDir: dir, executor });

        const created = await service.handle({
            action: 'upsert_memory',
            key: 'pref-p0p2',
            polarity: 'positive',
            scope: 'project',
            scopeTarget: '/repo/happy',
            trigger: '代码改完后的下一步',
            choice: '派 Codex 审查只修 P0-P2',
        });
        expect(created.success).toBe(true);
        if (!created.success || !created.memory) throw new Error('expected memory');
        prefId = created.memory.id;

        const recRes = await service.handle({
            action: 'advise',
            requestId: 'req-opt-1',
            sessionId: 'sess-2',
            turnId: 'turn-1',
            currentAgent: 'antigravity',
            availableAgents: ['codex', 'claude'],
            projectPath: '/repo/happy',
            turnCount: 1,
            lastAssistantChars: 40,
            recentMessages: [{ role: 'assistant', text: '接下来怎么走？' }],
            options: ['先做预览', '派 Codex 审查只修 P0-P2', '连 P3 一起全改'],
        });
        expect(recRes.success).toBe(true);
        if (!recRes.success || !recRes.record) throw new Error('expected record');
        expect(recRes.record.outcome).toBe('option_recommended');
        expect(recRes.record.optionRecommendation?.optionIndex).toBe(1);
        expect(recRes.record.optionRecommendation?.optionText).toBe('派 Codex 审查只修 P0-P2');

        // Revoke memory -> recommendation must stop (fail closed to silent / skipped)
        await service.handle({ action: 'toggle_memory_state', id: prefId, state: 'revoked' });
        const afterRevoke = await service.handle({
            action: 'advise',
            requestId: 'req-opt-2',
            sessionId: 'sess-2',
            turnId: 'turn-5',
            currentAgent: 'antigravity',
            availableAgents: ['codex', 'claude'],
            projectPath: '/repo/happy',
            turnCount: 5,
            lastAssistantChars: 200,
            recentMessages: [{ role: 'assistant', text: '接下来怎么走？' }],
            options: ['先做预览', '派 Codex 审查只修 P0-P2'],
        });
        expect(afterRevoke.success).toBe(true);
        if (!afterRevoke.success || !afterRevoke.record) throw new Error('expected record');
        expect(afterRevoke.record.outcome).toBe('silent');
        expect(afterRevoke.record.optionRecommendation).toBeNull();

        service.dispose();
    });

    it('cancels in-flight advice cleanly when cancel RPC arrives', async () => {
        const dir = await makeTempDir();
        const executor: StewardJudgeExecutor = ({ signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        });
        const service = createStewardService({ baseDir: dir, executor });

        const advisePromise = service.handle({
            action: 'advise',
            requestId: 'req-abort-1',
            sessionId: 'sess-abort',
            turnId: 'turn-3',
            currentAgent: 'antigravity',
            availableAgents: ['codex'],
            turnCount: 3,
            lastAssistantChars: 200,
            recentMessages: [{ role: 'assistant', text: '长方案回复内容' }],
        });

        // Give pre-flight async store reads a tick to enter executor
        await new Promise(resolve => setTimeout(resolve, 25));
        const cancelRes = await service.handle({ action: 'cancel', requestId: 'req-abort-1' });
        expect(cancelRes.success).toBe(true);
        if (cancelRes.success) expect(cancelRes.cancelled).toBe(true);

        const adviseRes = await advisePromise;
        expect(adviseRes.success).toBe(true);
        if (adviseRes.success) {
            expect(adviseRes.cancelled).toBe(true);
            expect(adviseRes.record?.outcome).toBe('cancelled');
        }
        service.dispose();
    });
});
