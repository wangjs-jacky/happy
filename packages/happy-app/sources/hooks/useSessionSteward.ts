import * as React from 'react';
import {
    DEFAULT_STEWARD_CONFIG,
    type StewardConfig,
    type StewardDigestMessage,
    type StewardFeedback,
    type StewardJudgmentRecord,
    type StewardSuggestion,
    type StewardTargetAgent,
} from '@slopus/happy-wire';
import { parseMarkdown } from '@/components/markdown/parseMarkdown';
import type { ActiveStewardOptionRecommendation } from '@/components/steward/StewardOptionContext';
import {
    adviseSteward,
    cancelStewardAdvise,
    fetchStewardState,
    recordStewardFeedback,
    recordStewardOutcome,
    setStewardSessionMute,
} from '@/sync/apiSteward';
import {
    applyStewardRecordUpdate,
    applyStewardSnapshot,
    useStewardMachineCache,
} from '@/sync/stewardStore';
import { storage, useSocketStatus } from '@/sync/storage';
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
    messages: Message[];
    isFocused: boolean;
    isLoaded: boolean;
    isDisconnected: boolean;
    isTaskRunning: boolean;
    isTurnCompleted: boolean;
    contextUsagePercent?: number | null;
    hasDraft: () => boolean;
    onPrefillPrompt: (text: string, targetAgent?: StewardTargetAgent) => void;
    onOpenSideChat: () => void;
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
    notifyOptionAnswered: (answer: string) => void;
}

function extractOptionsFromMarkdown(text: string): string[] {
    if (!text.includes('<options>')) return [];
    const blocks = parseMarkdown(text);
    const items: string[] = [];
    for (const block of blocks) {
        if (block.type === 'options' && Array.isArray(block.items)) {
            for (const item of block.items) {
                const trimmed = item.trim();
                if (trimmed) items.push(trimmed);
            }
        }
    }
    return items.slice(0, 12);
}

function stripOptionsXml(text: string): string {
    return text.replace(/<options>[\s\S]*?<\/options>/g, '').trim();
}

function buildConversationSummary(messages: Message[]): {
    latestAssistantId: string | null;
    latestAssistantText: string;
    latestOptions: string[];
    turnCount: number;
    recentMessages: StewardDigestMessage[];
} {
    const conversational: Array<{ id: string; role: 'user' | 'assistant'; text: string; rawText: string }> = [];
    let turnCount = 0;
    for (const msg of messages) {
        if (msg.kind === 'user-text') {
            const raw = (msg.displayText ?? msg.text).trim();
            if (!raw) continue;
            turnCount += 1;
            conversational.push({ id: msg.id, role: 'user', text: raw, rawText: raw });
        } else if (msg.kind === 'agent-text' && !msg.isThinking) {
            const raw = msg.text.trim();
            if (!raw) continue;
            conversational.push({ id: msg.id, role: 'assistant', text: stripOptionsXml(raw), rawText: raw });
        }
    }
    const last = conversational[conversational.length - 1];
    if (!last || last.role !== 'assistant') {
        return {
            latestAssistantId: null,
            latestAssistantText: '',
            latestOptions: [],
            turnCount,
            recentMessages: [],
        };
    }
    const recentMessages: StewardDigestMessage[] = conversational
        .slice(-MAX_DIGEST_MESSAGES)
        .map(item => ({
            role: item.role,
            text: item.text.length > MAX_DIGEST_CHARS ? `${item.text.slice(0, MAX_DIGEST_CHARS)}…` : item.text,
        }));
    return {
        latestAssistantId: last.id,
        latestAssistantText: last.text,
        latestOptions: extractOptionsFromMarkdown(last.rawText),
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
        messages,
        isFocused,
        isLoaded,
        isDisconnected,
        isTaskRunning,
        isTurnCompleted,
        contextUsagePercent,
        hasDraft,
        onPrefillPrompt,
        onOpenSideChat,
    } = params;

    const connectionReady = useSocketStatus().status === 'connected';
    const machine = storage(s => (machineId ? s.machines[machineId] : undefined));
    const supported = Boolean(machineId && machine?.active && machine.metadata?.steward === 1);
    const cache = useStewardMachineCache(machineId);

    const config: StewardConfig = cache?.snapshot.config ?? DEFAULT_STEWARD_CONFIG;
    const sessionMuted = cache?.sessionMutedById[sessionId] ?? false;
    const recentLogs = cache?.sessionLogsById[sessionId] ?? cache?.snapshot.recentLogs.filter(l => l.sessionId === sessionId) ?? [];

    const [checking, setChecking] = React.useState(false);
    const [activeRecord, setActiveRecord] = React.useState<{
        messageId: string;
        record: StewardJudgmentRecord;
    } | null>(null);

    const evaluatedTurnRef = React.useRef<string | null>(null);
    const inFlightRequestIdRef = React.useRef<string | null>(null);
    const hydratedKeyRef = React.useRef<string | null>(null);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    // Reset session-scoped ephemeral state when switching sessions
    React.useEffect(() => {
        setActiveRecord(null);
        setChecking(false);
        evaluatedTurnRef.current = null;
        inFlightRequestIdRef.current = null;
    }, [sessionId]);

    const refreshState = React.useCallback(async () => {
        if (!supported || !machineId || !connectionReady) return;
        try {
            const snapshot = await fetchStewardState(machineId, sessionId);
            applyStewardSnapshot(machineId, snapshot, sessionId);
        } catch {
            // Keep UI quiet if daemon is temporarily unreachable.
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

    const summary = React.useMemo(() => buildConversationSummary(messages), [messages]);
    const availableAgentsKey = availableAgents.join(',');

    // Trigger lightweight background judgment once per completed assistant reply
    React.useEffect(() => {
        if (!supported || !machineId || !connectionReady || !isFocused || !isLoaded || isDisconnected) return;
        if (!config.enabled || sessionMuted) return;
        if (isTaskRunning || !isTurnCompleted) return;
        if (!summary.latestAssistantId || !summary.recentMessages.length) return;

        const turnKey = `${sessionId}:${summary.latestAssistantId}`;
        if (evaluatedTurnRef.current === turnKey) return;
        evaluatedTurnRef.current = turnKey;

        const requestId = `stw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        inFlightRequestIdRef.current = requestId;
        setChecking(true);

        const targetMessageId = summary.latestAssistantId;
        void adviseSteward(machineId, {
            requestId,
            sessionId,
            turnId: targetMessageId,
            currentAgent: currentAgent || 'antigravity',
            availableAgents: availableAgentsKey ? (availableAgentsKey.split(',') as StewardTargetAgent[]) : [],
            projectPath: projectPath ?? null,
            language: getCurrentLanguage(),
            turnCount: summary.turnCount,
            lastAssistantChars: summary.latestAssistantText.length,
            hasDraft: hasDraft(),
            contextUsagePercent: contextUsagePercent ?? null,
            recentMessages: summary.recentMessages,
            ...(summary.latestOptions.length ? { options: summary.latestOptions } : {}),
        }).then(result => {
            if (!mountedRef.current || inFlightRequestIdRef.current !== requestId) return;
            inFlightRequestIdRef.current = null;
            setChecking(false);
            if (result.record) {
                applyStewardRecordUpdate(machineId, result.record, result.stats);
                if (result.record.outcome === 'suggested' || result.record.outcome === 'option_recommended') {
                    setActiveRecord({ messageId: targetMessageId, record: result.record });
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
                void cancelStewardAdvise(machineId, { requestId }).catch(() => undefined);
            }
        };
    }, [
        supported,
        machineId,
        connectionReady,
        isFocused,
        isLoaded,
        isDisconnected,
        config.enabled,
        sessionMuted,
        isTaskRunning,
        isTurnCompleted,
        summary.latestAssistantId,
        summary.turnCount,
        summary.latestAssistantText.length,
        summary.latestOptions,
        summary.recentMessages,
        sessionId,
        currentAgent,
        availableAgentsKey,
        projectPath,
        contextUsagePercent,
        hasDraft,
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

    const acceptSuggestion = React.useCallback(() => {
        const current = activeRecord;
        if (!current?.record.suggestion) return;
        const suggestion = current.record.suggestion;
        const logId = current.record.id;
        setActiveRecord(null);

        if (machineId && supported) {
            void recordStewardOutcome(machineId, logId, 'accepted')
                .then(res => {
                    if (res.record) applyStewardRecordUpdate(machineId, res.record, res.stats, res.memory);
                })
                .catch(() => undefined);
        }

        if (suggestion.kind === 'sidechat') {
            onOpenSideChat();
            return;
        }
        if (suggestion.prefillText?.trim()) {
            onPrefillPrompt(
                suggestion.prefillText.trim(),
                suggestion.kind === 'handoff' ? suggestion.targetAgent : undefined,
            );
        }
    }, [activeRecord, machineId, supported, onOpenSideChat, onPrefillPrompt]);

    const dismissSuggestion = React.useCallback(() => {
        const current = activeRecord;
        setActiveRecord(null);
        if (!current || !machineId || !supported) return;
        void recordStewardOutcome(machineId, current.record.id, 'dismissed')
            .then(res => {
                if (res.record) applyStewardRecordUpdate(machineId, res.record, res.stats, res.memory);
            })
            .catch(() => undefined);
    }, [activeRecord, machineId, supported]);

    const notifyOptionAnswered = React.useCallback((answer: string) => {
        const current = activeRecord;
        if (!current?.record.optionRecommendation) return;
        const matched = current.record.optionRecommendation.optionText.trim() === answer.trim();
        setActiveRecord(null);
        if (!machineId || !supported) return;
        void recordStewardOutcome(machineId, current.record.id, matched ? 'accepted' : 'dismissed')
            .then(res => {
                if (res.record) applyStewardRecordUpdate(machineId, res.record, res.stats, res.memory);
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
            const res = await recordStewardFeedback(machineId, logId, feedback, note);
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
        if (activeRecord.messageId !== summary.latestAssistantId) return null;
        return activeRecord.record.suggestion;
    }, [supported, config.enabled, sessionMuted, activeRecord, summary.latestAssistantId]);

    const optionRecommendationForMessage = React.useMemo<ActiveStewardOptionRecommendation | null>(() => {
        if (!supported || !config.enabled || sessionMuted) return null;
        if (!activeRecord?.record.optionRecommendation) return null;
        if (activeRecord.messageId !== summary.latestAssistantId) return null;
        return {
            messageId: activeRecord.messageId,
            recommendation: activeRecord.record.optionRecommendation,
            onOptionAnswered: notifyOptionAnswered,
        };
    }, [supported, config.enabled, sessionMuted, activeRecord, summary.latestAssistantId, notifyOptionAnswered]);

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
