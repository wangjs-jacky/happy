import * as z from 'zod';
import {
    StewardSuggestionKindSchema,
    StewardTargetAgentSchema,
    type StewardAdviseRequest,
    type StewardMemoryRule,
    type StewardOptionRecommendation,
    type StewardSuggestion,
    type StewardTargetAgent,
} from '@slopus/happy-wire';

export interface StewardJudgePrompt {
    systemPrompt: string;
    userPrompt: string;
}

const RawJudgeDecisionSchema = z.discriminatedUnion('decision', [
    z.object({
        decision: z.literal('silent'),
        summary: z.string().max(240).optional(),
    }),
    z.object({
        decision: z.literal('suggest'),
        kind: StewardSuggestionKindSchema,
        targetAgent: StewardTargetAgentSchema.optional(),
        reason: z.string().trim().min(1).max(280),
        ctaLabel: z.string().trim().min(1).max(64),
        prefillText: z.string().max(4000).optional(),
        memoryKey: z.string().max(128).optional(),
        matchedPreferenceId: z.string().max(128).optional(),
        summary: z.string().max(240).optional(),
    }),
    z.object({
        decision: z.literal('recommend_option'),
        optionIndex: z.number().int().min(0).max(50),
        basis: z.string().trim().min(1).max(240),
        memoryKey: z.string().max(128).optional(),
        matchedPreferenceId: z.string().max(128).optional(),
        summary: z.string().max(240).optional(),
    }),
]);

export type ParsedStewardDecision =
    | { outcome: 'silent'; summary: string; memoryKey?: string | null }
    | { outcome: 'suppressed'; summary: string; memoryKey: string }
    | { outcome: 'suggested'; summary: string; suggestion: StewardSuggestion; memoryKey?: string | null }
    | { outcome: 'option_recommended'; summary: string; optionRecommendation: StewardOptionRecommendation; memoryKey?: string | null };

function isChineseLanguage(language?: string): boolean {
    if (!language) return true;
    return language.toLowerCase().startsWith('zh');
}

function normalizePath(path?: string | null): string {
    return (path ?? '').trim().replace(/\/+$/, '');
}

export function selectRelevantPreferences(
    memories: StewardMemoryRule[],
    sessionId: string,
    projectPath?: string | null,
    limit = 12,
): StewardMemoryRule[] {
    const normalizedProject = normalizePath(projectPath);
    const active = memories.filter(rule => rule.kind === 'preference' && rule.state === 'active');
    const matched = active.filter(rule => {
        if (rule.scope === 'global') return true;
        if (rule.scope === 'session') return rule.scopeTarget === sessionId;
        if (rule.scope === 'project') {
            const target = normalizePath(rule.scopeTarget);
            if (!target) return true;
            return Boolean(normalizedProject && (normalizedProject === target || normalizedProject.startsWith(`${target}/`)));
        }
        return false;
    });
    const scopeRank = (rule: StewardMemoryRule) => (rule.scope === 'session' ? 0 : rule.scope === 'project' ? 1 : 2);
    return matched
        .sort((a, b) => scopeRank(a) - scopeRank(b) || b.updatedAt - a.updatedAt)
        .slice(0, limit);
}

export function buildStewardJudgePrompt(
    request: StewardAdviseRequest,
    relevantPreferences: StewardMemoryRule[],
): StewardJudgePrompt {
    const zh = isChineseLanguage(request.language);
    const otherAgents = request.availableAgents.filter(agent => agent !== request.currentAgent);

    const systemPrompt = [
        'You are Paws Steward (大总管), a silent, lightweight post-turn collaboration advisor.',
        'You have NO tools, NO file access, and NO authority to execute actions. Return ONLY a single valid JSON object (no markdown fences, no commentary).',
        'Default to {"decision":"silent","summary":"..."} for ~80% of normal Q&A, casual follow-ups, clarifications, or whenever you are not confident a mode switch genuinely helps.',
        'Use plain, concise human language in ' + (zh ? 'Simplified Chinese' : 'English') + '; NEVER use backend jargon.',
        '',
        'Allowed JSON outputs:',
        '1. {"decision":"silent","summary":"short reason"}',
        '2. {"decision":"suggest","kind":"handoff|delegate|parallel|sidechat|compact","targetAgent":"codex|claude|antigravity (required ONLY for handoff)","reason":"one crisp sentence","ctaLabel":"short button label","prefillText":"concise editable user prompt (required for handoff/delegate/parallel/compact; omit for sidechat)","memoryKey":"stable-kebab-key","matchedPreferenceId":"optional matching pref id","summary":"short log line"}',
        '3. {"decision":"recommend_option","optionIndex":0,"basis":"concise evidence from user preference","memoryKey":"stable-kebab-key","matchedPreferenceId":"matching pref id","summary":"short log line"}',
        '',
        'When to choose each kind:',
        '- handoff: a concrete plan/proposal/design draft was just completed and handing off to a DIFFERENT available agent (' + (otherAgents.join(', ') || 'none') + ') for independent review or refinement adds clear value. Never pick handoff if otherAgents is empty.',
        '- delegate: the user and assistant just confirmed/finalized a plan and are about to begin heavy coding, multi-file edits, or iterative testing that should run in an isolated background worker.',
        '- parallel: the user faces a high-stakes architectural or design fork with unclear tradeoffs where getting 2-3 independent model proposals + synthesis helps. Only use when availableAgents has >= 2 models.',
        '- sidechat: the assistant just wrote a dense, technical, multi-part explanation where opening a Side Chat to unpack details avoids cluttering the main thread.',
        '- compact: contextUsagePercent >= 75 (or a long debugging phase just concluded) and running /compact keeps the current session clean.',
        '- recommend_option: ONLY when the request includes explicit `options[]` AND one of the user\'s active positive preference memories clearly matches one specific option. Never fabricate a preference if none matches; return silent instead.',
        '- STRICTLY respect any negative ("avoid/suppress") user preferences: if a candidate suggestion conflicts with an active negative preference, return silent.',
    ].join('\n');

    const prefLines = relevantPreferences.length
        ? relevantPreferences.map(rule => ({
            id: rule.id,
            key: rule.key,
            polarity: rule.polarity,
            scope: rule.scope,
            trigger: rule.trigger,
            choice: rule.choice,
            evidenceCount: rule.evidenceCount,
            ...(rule.note ? { note: rule.note } : {}),
        }))
        : [];

    const digest = request.recentMessages.slice(-6).map(msg => ({
        role: msg.role,
        text: msg.text.length > 1200 ? `${msg.text.slice(0, 1200)}…` : msg.text,
    }));

    const payload = {
        currentAgent: request.currentAgent,
        availableAgents: request.availableAgents,
        otherAvailableAgents: otherAgents,
        turnCount: request.turnCount,
        lastAssistantChars: request.lastAssistantChars,
        contextUsagePercent: request.contextUsagePercent ?? null,
        hasDraft: Boolean(request.hasDraft),
        options: request.options ?? [],
        userPreferences: prefLines,
        recentMessages: digest,
    };

    return {
        systemPrompt,
        userPrompt: JSON.stringify(payload),
    };
}

function extractJsonObject(raw: string): unknown {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
        if (fenced?.[1]) {
            try {
                return JSON.parse(fenced[1].trim());
            } catch {
                // fall through
            }
        }
        const start = trimmed.indexOf('{');
        const end = trimmed.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(trimmed.slice(start, end + 1));
            } catch {
                return null;
            }
        }
        return null;
    }
}

function defaultMemoryKey(kind: StewardSuggestion['kind'], targetAgent?: StewardTargetAgent): string {
    if (kind === 'handoff' && targetAgent) return `handoff-${targetAgent}`;
    return `suggest-${kind}`;
}

export function parseStewardJudgeOutput(
    rawText: string,
    request: StewardAdviseRequest,
    relevantPreferences: StewardMemoryRule[],
): ParsedStewardDecision {
    const zh = isChineseLanguage(request.language);
    const defaultSilent = zh ? '继续当前对话，无需打扰' : 'Continue current conversation';
    const json = extractJsonObject(rawText);
    const parsed = RawJudgeDecisionSchema.safeParse(json);
    if (!parsed.success) {
        return { outcome: 'silent', summary: defaultSilent };
    }

    const decision = parsed.data;
    if (decision.decision === 'silent') {
        return {
            outcome: 'silent',
            summary: decision.summary?.trim() || defaultSilent,
        };
    }

    const activeNegatives = relevantPreferences.filter(rule => rule.polarity === 'negative' && rule.state === 'active');
    const activePositives = relevantPreferences.filter(rule => rule.polarity === 'positive' && rule.state === 'active');

    if (decision.decision === 'recommend_option') {
        const options = request.options ?? [];
        if (!options.length || decision.optionIndex < 0 || decision.optionIndex >= options.length) {
            return { outcome: 'silent', summary: defaultSilent };
        }
        // Phase 1 safety: option recommendations must trace to an active positive preference memory.
        const matchedPref = (decision.matchedPreferenceId
            ? activePositives.find(rule => rule.id === decision.matchedPreferenceId)
            : undefined)
            ?? (decision.memoryKey ? activePositives.find(rule => rule.key === decision.memoryKey) : undefined);
        if (!matchedPref) {
            return { outcome: 'silent', summary: defaultSilent };
        }
        const optionText = options[decision.optionIndex];
        const memoryKey = decision.memoryKey?.trim() || matchedPref.key;
        if (activeNegatives.some(rule => rule.key === memoryKey)) {
            return {
                outcome: 'suppressed',
                memoryKey,
                summary: zh ? '命中你的减少提醒偏好，本轮保持隐身' : 'Suppressed by your negative preference',
            };
        }
        const optionRecommendation: StewardOptionRecommendation = {
            optionIndex: decision.optionIndex,
            optionText,
            basis: decision.basis.trim(),
            memoryKey,
            matchedPreferenceId: matchedPref.id,
        };
        return {
            outcome: 'option_recommended',
            summary: decision.summary?.trim() || (zh ? `命中偏好 → 推荐「${optionText.slice(0, 32)}」` : `Preference match → ${optionText.slice(0, 32)}`),
            optionRecommendation,
            memoryKey,
        };
    }

    // decision.decision === 'suggest'
    const otherAgents = request.availableAgents.filter(agent => agent !== request.currentAgent);
    if (decision.kind === 'handoff') {
        if (!decision.targetAgent || !otherAgents.includes(decision.targetAgent)) {
            return { outcome: 'silent', summary: defaultSilent };
        }
    }
    if (decision.kind === 'parallel' && request.availableAgents.length < 2) {
        return { outcome: 'silent', summary: defaultSilent };
    }
    if (decision.kind !== 'sidechat' && !decision.prefillText?.trim()) {
        return { outcome: 'silent', summary: defaultSilent };
    }

    const memoryKey = decision.memoryKey?.trim() || defaultMemoryKey(decision.kind, decision.targetAgent);
    if (activeNegatives.some(rule => rule.key === memoryKey || rule.key === `suggest-${decision.kind}`)) {
        return {
            outcome: 'suppressed',
            memoryKey,
            summary: zh ? `按你的偏好已跳过：${decision.summary?.trim() || decision.ctaLabel}` : `Suppressed by preference: ${decision.ctaLabel}`,
        };
    }

    const matchedPref = (decision.matchedPreferenceId
        ? activePositives.find(rule => rule.id === decision.matchedPreferenceId)
        : undefined)
        ?? activePositives.find(rule => rule.key === memoryKey);

    const suggestion: StewardSuggestion = {
        kind: decision.kind,
        ...(decision.kind === 'handoff' && decision.targetAgent ? { targetAgent: decision.targetAgent } : {}),
        reason: decision.reason.trim(),
        ctaLabel: decision.ctaLabel.trim(),
        ...(decision.prefillText?.trim() ? { prefillText: decision.prefillText.trim() } : {}),
        memoryKey,
        ...(matchedPref ? { matchedPreferenceId: matchedPref.id } : {}),
    };

    return {
        outcome: 'suggested',
        summary: decision.summary?.trim() || `${decision.ctaLabel} · ${decision.reason.slice(0, 60)}`,
        suggestion,
        memoryKey,
    };
}
