import * as React from 'react';
import {
    DEFAULT_STEWARD_CONFIG,
    type StewardConfig,
    type StewardDigestMessage,
    type StewardFeedback,
    type StewardJudgmentRecord,
    type StewardOptionGroup,
    type StewardSuggestion,
    type StewardTargetAgent,
} from '@slopus/happy-wire';
import { parseImageStyleOptions } from '@/components/agents/imageStyleOptions';
import { parseMarkdown } from '@/components/markdown/parseMarkdown';
import type {
    ActiveStewardOptionRecommendation,
    StewardOptionAnsweredPayload,
} from '@/components/steward/StewardOptionContext';
import {
    adviseSteward,
    cancelStewardAdvise,
    fetchStewardState,
    isMachineStewardSupported,
    recordStewardFeedback,
    recordStewardOutcome,
    setStewardSessionMute,
    useStewardCapabilityVersion,
} from '@/sync/apiSteward';
import { messageOptionKey } from '@/sync/messageOptionResponses';
import {
    applyStewardRecordUpdate,
    applyStewardSnapshot,
    useStewardMachineCache,
} from '@/sync/stewardStore';
import { storage, useSocketStatus } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { Message } from '@/sync/typesMessage';
import { getCurrentLanguage } from '@/text';

const MAX_DIGEST_MESSAGES = 6;
const MAX_DIGEST_CHARS = 1200;

export interface UseSessionStewardParams {
    sessionId: string;
    machineId?: string | null;
    projectPath?: string | null;
    currentAgent?: string | null;
    availableAgents: StewardTargetAgent[];
    canOpenSideChat: boolean;
    messages: Message[];
    isFocused: boolean;
    isLoaded: boolean;
    verifiedTailEpoch: number | null;
    isAtLatest: boolean;
    hasMoreNewer: boolean;
    isDisconnected: boolean;
    isTaskRunning: boolean;
    isTurnCompleted: boolean;
    contextUsagePercent?: number | null;
    hasDraft: () => boolean;
    onPrefillPrompt: (text: string, targetAgent?: StewardTargetAgent) => boolean;
    onOpenSideChat: () => boolean;
}

export interface SessionStewardController {
    supported: boolean;
    machineId: string | null;
    config: StewardConfig;
    sessionMuted: boolean;
    checking: boolean;
    recentLogs: StewardJudgmentRecord[];
    activeSuggestion: StewardSuggestion | null;
    activeSuggestionLogId: string | null;
    optionRecommendationForMessage: ActiveStewardOptionRecommendation | null;
    acceptSuggestion: () => void;
    dismissSuggestion: () => void;
    toggleSessionMute: () => Promise<void>;
    rateLog: (logId: string, feedback: StewardFeedback, note?: string | null) => Promise<void>;
    refreshState: () => Promise<void>;
    notifyUserSent: () => void;
    notifyOptionAnswered: (payload: StewardOptionAnsweredPayload) => void;
}

export interface ConversationStewardSummary {
    latestAssistantId: string | null;
    latestStableTurnId: string | null;
    latestAssistantText: string;
    latestOptionGroups: StewardOptionGroup[];
    latestOptions: string[];
    turnCount: number;
    recentMessages: StewardDigestMessage[];
}

/**
 * Mirrors MarkdownView.tsx's exact recursive block walk so every `<options>`
 * group gets the identical `responseKey` (`${optionKey}:${keyPrefix}${index}`).
 */
export function extractOptionGroupsFromMarkdown(text: string, optionKey: string): StewardOptionGroup[] {
    if (!text.includes('<options>')) return [];
    const groups: StewardOptionGroup[] = [];
    const walk = (blocks: ReturnType<typeof parseMarkdown>, keyPrefix: string) => {
        for (let index = 0; index < blocks.length; index++) {
            const block = blocks[index];
            if (block.type === 'blockquote' && Array.isArray(block.blocks)) {
                walk(block.blocks, `${keyPrefix}q${index}:`);
            } else if (block.type === 'options' && Array.isArray(block.items)) {
                const items = block.items.map(item => item.trim()).filter(Boolean).slice(0, 12);
                // Skip image-style picker blocks: MarkdownView renders them via RenderImageStyleOptionsBlock
                // (no Steward option badge, submits generated prompt text rather than raw option labels, P2-12).
                if (items.length > 0 && parseImageStyleOptions(items).length === 0) {
                    groups.push({ key: `${optionKey}:${keyPrefix}${index}`, items });
                }
            }
        }
    };
    walk(parseMarkdown(text), '');
    return groups.slice(0, 6);
}

function stripOptionsXml(text: string): string {
    return text.replace(/<options>[\s\S]*?<\/options>/g, '').trim();
}

/**
 * `storage.ts` stores `sessionMessages.messages` in NEWEST-FIRST order (index 0
 * is the newest message). Scan from index 0 forward for the latest visible
 * conversational message and reverse the newest slice into chronological order (P1-1).
 */
export function buildConversationSummary(
    messages: readonly Message[],
    resolveIdentity?: (msg: Extract<Message, { kind: 'agent-text' }>) => { stableTurnId: string; optionKey: string },
): ConversationStewardSummary {
    const newestFirst: Array<{
        msg: Message;
        role: 'user' | 'assistant';
        text: string;
        rawText: string;
    }> = [];
    let turnCount = 0;

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.kind === 'user-text') {
            const raw = (msg.displayText ?? msg.text).trim();
            if (!raw) continue;
            turnCount += 1;
            if (newestFirst.length < MAX_DIGEST_MESSAGES) {
                newestFirst.push({ msg, role: 'user', text: raw, rawText: raw });
            }
        } else if (msg.kind === 'agent-text' && !msg.isThinking) {
            const raw = msg.text.trim();
            if (!raw) continue;
            if (newestFirst.length < MAX_DIGEST_MESSAGES) {
                newestFirst.push({ msg, role: 'assistant', text: stripOptionsXml(raw), rawText: raw });
            }
        }
    }

    const latest = newestFirst[0];
    if (!latest || latest.role !== 'assistant' || latest.msg.kind !== 'agent-text') {
        return {
            latestAssistantId: null,
            latestStableTurnId: null,
            latestAssistantText: '',
            latestOptionGroups: [],
            latestOptions: [],
            turnCount,
            recentMessages: [],
        };
    }

    const identity = resolveIdentity
        ? resolveIdentity(latest.msg)
        : (() => {
            const fallback = messageOptionKey(latest.msg, null, null);
            return { stableTurnId: fallback, optionKey: fallback };
        })();

    const latestOptionGroups = extractOptionGroupsFromMarkdown(latest.rawText, identity.optionKey);
    const latestOptions = latestOptionGroups.flatMap(g => g.items).slice(0, 12);

    const recentMessages: StewardDigestMessage[] = [...newestFirst]
        .reverse()
        .map(item => ({
            role: item.role,
            text: item.text.length > MAX_DIGEST_CHARS ? `${item.text.slice(0, MAX_DIGEST_CHARS)}…` : item.text,
        }));

    return {
        latestAssistantId: latest.msg.id,
        latestStableTurnId: identity.stableTurnId,
        latestAssistantText: latest.text,
        latestOptionGroups,
        latestOptions,
        turnCount,
        recentMessages,
    };
}

export function useSessionSteward(params: UseSessionStewardParams): SessionStewardController {
    const {
        sessionId,
        machineId,
        projectPath,
        currentAgent,
        availableAgents,
        canOpenSideChat,
        messages,
        isFocused,
        isLoaded,
        verifiedTailEpoch,
        isAtLatest,
        hasMoreNewer,
        isDisconnected,
        isTaskRunning,
        isTurnCompleted,
        contextUsagePercent,
        hasDraft,
        onPrefillPrompt,
        onOpenSideChat,
    } = params;

    const connectionReady = useSocketStatus().status === 'connected';
    const capabilityVersion = useStewardCapabilityVersion();
    const machine = storage(s => (machineId ? s.machines[machineId] : undefined));
    const supported = React.useMemo(
        () => Boolean(machineId && machine?.active && isMachineStewardSupported(machineId)),
        [machineId, machine, capabilityVersion],
    );
    const cache = useStewardMachineCache(machineId);

    const config: StewardConfig = cache?.snapshot.config ?? DEFAULT_STEWARD_CONFIG;
    const sessionMuted = cache?.sessionMutedById[sessionId] ?? false;
    const recentLogs = cache?.sessionLogsById[sessionId] ?? cache?.snapshot.recentLogs.filter(l => l.sessionId === sessionId) ?? [];

    const [checking, setChecking] = React.useState(false);
    // Key active suggestion/recommendation by stableTurnId so message reprojection never drops it (P2-2).
    const [activeRecord, setActiveRecord] = React.useState<{
        stableTurnId: string;
        record: StewardJudgmentRecord;
    } | null>(null);

    const baselineRef = React.useRef<{ sessionId: string; epoch: number | null; lastTurnId: string | null }>({
        sessionId,
        epoch: null,
        lastTurnId: null,
    });
    const inFlightRequestIdRef = React.useRef<string | null>(null);
    const hydratedKeyRef = React.useRef<string | null>(null);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    // Reset session-scoped ephemeral state and baseline when switching sessions
    React.useEffect(() => {
        setActiveRecord(null);
        setChecking(false);
        baselineRef.current = { sessionId, epoch: null, lastTurnId: null };
        inFlightRequestIdRef.current = null;
    }, [sessionId]);

    const refreshState = React.useCallback(async () => {
        if (!supported || !machineId || !connectionReady) return;
        try {
            const snapshot = await fetchStewardState(machineId, sessionId);
            applyStewardSnapshot(machineId, snapshot, sessionId);
        } catch {
            // Keep UI quiet if daemon is temporarily unreachable or downgraded.
        }
    }, [supported, machineId, sessionId, connectionReady]);

    // Hydrate steward state once per (machineId, sessionId) when connected
    React.useEffect(() => {
        if (!supported || !machineId || !connectionReady || !isFocused) return;
        const key = `${machineId}:${sessionId}`;
        if (hydratedKeyRef.current === key) return;
        hydratedKeyRef.current = key;
        void refreshState();
    }, [supported, machineId, sessionId, connectionReady, isFocused, refreshState]);

    const summary = React.useMemo(
        () => buildConversationSummary(messages, msg => {
            const wireId = sync.getMessageWireId?.(sessionId, msg.id) ?? null;
            const blockKey = sync.getMessageWireBlockKey?.(sessionId, msg.id) ?? null;
            const optionKey = messageOptionKey(msg, wireId, blockKey);
            const stableTurnId = wireId ? `${wireId}:${blockKey ?? 'text:0'}` : optionKey;
            return { stableTurnId, optionKey };
        }),
        [messages, sessionId],
    );

    // Keep volatile arrays/callbacks in a ref so object-identity churn never aborts in-flight checks (P2-1).
    const volatileInputRef = React.useRef({
        summary,
        availableAgents,
        canOpenSideChat,
        projectPath,
        currentAgent,
        contextUsagePercent,
        hasDraft,
    });
    volatileInputRef.current = {
        summary,
        availableAgents,
        canOpenSideChat,
        projectPath,
        currentAgent,
        contextUsagePercent,
        hasDraft,
    };

    const latestStableTurnId = summary.latestStableTurnId;

    // Trigger lightweight background judgment ONLY on genuinely NEW completed replies
    // within the SAME verified route owner epoch (prevents cached-reopen and refocus backfill spend, P1-1).
    React.useEffect(() => {
        if (!isLoaded || verifiedTailEpoch === null || !isAtLatest || hasMoreNewer) return;

        // First observation of each verified route owner epoch captures baseline without spending tokens.
        // If opened/refocused while a reply is mid-stream, record a sentinel so that reply still advises once it finishes.
        if (baselineRef.current.sessionId !== sessionId || baselineRef.current.epoch !== verifiedTailEpoch) {
            baselineRef.current = {
                sessionId,
                epoch: verifiedTailEpoch,
                lastTurnId: isTaskRunning ? '__in_progress__' : latestStableTurnId,
            };
            return;
        }

        if (!latestStableTurnId) return;
        if (baselineRef.current.lastTurnId === latestStableTurnId) return;
        if (isTaskRunning || !isTurnCompleted) return;

        // Advance baseline once this new completed reply is observed so later toggles never replay old history.
        baselineRef.current.lastTurnId = latestStableTurnId;

        if (!supported || !machineId || !connectionReady || !isFocused || isDisconnected) return;
        if (!config.enabled || sessionMuted) return;

        const currentInput = volatileInputRef.current;
        if (!currentInput.summary.latestStableTurnId || !currentInput.summary.recentMessages.length) return;

        const requestId = `stw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        inFlightRequestIdRef.current = requestId;
        setChecking(true);

        const targetStableTurnId = latestStableTurnId;
        void adviseSteward(machineId, {
            requestId,
            sessionId,
            turnId: targetStableTurnId,
            currentAgent: currentInput.currentAgent || 'antigravity',
            availableAgents: currentInput.availableAgents,
            canOpenSideChat: currentInput.canOpenSideChat,
            projectPath: currentInput.projectPath ?? null,
            language: getCurrentLanguage(),
            turnCount: currentInput.summary.turnCount,
            lastAssistantChars: currentInput.summary.latestAssistantText.length,
            hasDraft: currentInput.hasDraft(),
            contextUsagePercent: currentInput.contextUsagePercent ?? null,
            recentMessages: currentInput.summary.recentMessages,
            ...(currentInput.summary.latestOptions.length ? { options: currentInput.summary.latestOptions } : {}),
            ...(currentInput.summary.latestOptionGroups.length ? { optionGroups: currentInput.summary.latestOptionGroups } : {}),
        }).then(result => {
            if (!mountedRef.current || inFlightRequestIdRef.current !== requestId) return;
            inFlightRequestIdRef.current = null;
            setChecking(false);
            if (result.record) {
                applyStewardRecordUpdate(machineId, result.record, result.stats, undefined, result.revision);
                if (result.record.outcome === 'suggested' || result.record.outcome === 'option_recommended') {
                    setActiveRecord({ stableTurnId: targetStableTurnId, record: result.record });
                } else {
                    setActiveRecord(null);
                }
            }
        }).catch(() => {
            if (!mountedRef.current || inFlightRequestIdRef.current !== requestId) return;
            inFlightRequestIdRef.current = null;
            setChecking(false);
        });

        return () => {
            if (inFlightRequestIdRef.current === requestId) {
                inFlightRequestIdRef.current = null;
                if (mountedRef.current) setChecking(false);
                void cancelStewardAdvise(machineId, { requestId }).catch(() => undefined);
            }
        };
    }, [
        supported,
        machineId,
        connectionReady,
        isFocused,
        isLoaded,
        verifiedTailEpoch,
        isAtLatest,
        hasMoreNewer,
        isDisconnected,
        config.enabled,
        sessionMuted,
        isTaskRunning,
        isTurnCompleted,
        sessionId,
        latestStableTurnId,
    ]);

    const notifyUserSent = React.useCallback(() => {
        setActiveRecord(null);
        setChecking(false);
        const pendingId = inFlightRequestIdRef.current;
        inFlightRequestIdRef.current = null;
        if (pendingId && machineId && supported) {
            void cancelStewardAdvise(machineId, { requestId: pendingId }).catch(() => undefined);
        }
    }, [machineId, supported]);

    // Verify UI capability/action succeeds BEFORE recording 'accepted' (P2-11).
    const acceptSuggestion = React.useCallback(() => {
        const current = activeRecord;
        if (!current?.record.suggestion) return;
        const suggestion = current.record.suggestion;
        const logId = current.record.id;

        let succeeded = false;
        if (suggestion.kind === 'sidechat') {
            succeeded = onOpenSideChat();
        } else if (suggestion.prefillText?.trim()) {
            succeeded = onPrefillPrompt(
                suggestion.prefillText.trim(),
                suggestion.kind === 'handoff' ? suggestion.targetAgent : undefined,
            );
        }

        setActiveRecord(null);
        if (!succeeded || !machineId || !supported) return;

        void recordStewardOutcome(machineId, logId, 'accepted', getCurrentLanguage())
            .then(res => {
                if (res.record) applyStewardRecordUpdate(machineId, res.record, res.stats, res.memory, res.revision);
            })
            .catch(() => undefined);
    }, [activeRecord, machineId, supported, onOpenSideChat, onPrefillPrompt]);

    const dismissSuggestion = React.useCallback(() => {
        const current = activeRecord;
        setActiveRecord(null);
        if (!current || !machineId || !supported) return;
        void recordStewardOutcome(machineId, current.record.id, 'dismissed', getCurrentLanguage())
            .then(res => {
                if (res.record) applyStewardRecordUpdate(machineId, res.record, res.stats, res.memory, res.revision);
            })
            .catch(() => undefined);
    }, [activeRecord, machineId, supported]);

    const notifyOptionAnswered = React.useCallback((payload: StewardOptionAnsweredPayload) => {
        const current = activeRecord;
        const rec = current?.record.optionRecommendation;
        if (!current || !rec) return;
        // Require exact responseKey match when optionGroupKey is set so another card (or missing key) never misattributes (P2-12).
        if (rec.optionGroupKey && payload.responseKey !== rec.optionGroupKey) {
            return;
        }
        // When a specific option index was chosen, require BOTH index and text match so duplicate-label siblings never mis-accept (P2-12).
        const matched = payload.optionIndex !== undefined
            ? (payload.optionIndex === rec.optionIndex && rec.optionText.trim() === payload.answer.trim())
            : rec.optionText.trim() === payload.answer.trim();
        setActiveRecord(null);
        if (!machineId || !supported) return;
        void recordStewardOutcome(machineId, current.record.id, matched ? 'accepted' : 'dismissed', getCurrentLanguage())
            .then(res => {
                if (res.record) applyStewardRecordUpdate(machineId, res.record, res.stats, res.memory, res.revision);
            })
            .catch(() => undefined);
    }, [activeRecord, machineId, supported]);

    const toggleSessionMute = React.useCallback(async () => {
        if (!machineId || !supported) return;
        const nextMuted = !sessionMuted;
        if (nextMuted) {
            setActiveRecord(null);
            setChecking(false);
        }
        try {
            const snapshot = await setStewardSessionMute(machineId, sessionId, nextMuted);
            applyStewardSnapshot(machineId, snapshot, sessionId);
        } catch {
            // Leave existing state intact on network error.
        }
    }, [machineId, supported, sessionMuted, sessionId]);

    const rateLog = React.useCallback(async (logId: string, feedback: StewardFeedback, note?: string | null) => {
        if (!machineId || !supported) return;
        try {
            const res = await recordStewardFeedback(machineId, logId, feedback, note, {
                sessionId,
                language: getCurrentLanguage(),
            });
            if (res.state) {
                applyStewardSnapshot(machineId, res.state, sessionId);
            } else if (res.record) {
                applyStewardRecordUpdate(machineId, res.record, undefined, res.memory);
            }
        } catch {
            // Keep UI quiet on transient failure.
        }
    }, [machineId, supported, sessionId]);

    const activeSuggestion = React.useMemo(() => {
        if (!supported || !config.enabled || sessionMuted) return null;
        if (!activeRecord?.record.suggestion) return null;
        if (activeRecord.stableTurnId !== summary.latestStableTurnId) return null;
        return activeRecord.record.suggestion;
    }, [supported, config.enabled, sessionMuted, activeRecord, summary.latestStableTurnId]);

    const optionRecommendationForMessage = React.useMemo<ActiveStewardOptionRecommendation | null>(() => {
        if (!supported || !config.enabled || sessionMuted) return null;
        if (!activeRecord?.record.optionRecommendation) return null;
        if (activeRecord.stableTurnId !== summary.latestStableTurnId) return null;
        return {
            stableTurnId: activeRecord.stableTurnId,
            recommendation: activeRecord.record.optionRecommendation,
            onOptionAnswered: notifyOptionAnswered,
        };
    }, [supported, config.enabled, sessionMuted, activeRecord, summary.latestStableTurnId, notifyOptionAnswered]);

    return {
        supported,
        machineId: machineId ?? null,
        config,
        sessionMuted,
        checking,
        recentLogs,
        activeSuggestion,
        activeSuggestionLogId: activeSuggestion ? activeRecord?.record.id ?? null : null,
        optionRecommendationForMessage,
        acceptSuggestion,
        dismissSuggestion,
        toggleSessionMute,
        rateLog,
        refreshState,
        notifyUserSent,
        notifyOptionAnswered,
    };
}
