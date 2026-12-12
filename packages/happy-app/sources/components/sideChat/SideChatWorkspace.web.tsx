import * as React from 'react';
import { createPortal } from 'react-dom';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { storage, useAllSessions, useMachine, useSetting } from '@/sync/storage';
import type { Metadata, Session } from '@/sync/storageTypes';
import type { AgentTextMessage } from '@/sync/typesMessage';
import type { PortableForkAgent } from '@/sync/portableForkRuntime';
import {
    archiveSideChatSession,
    listSessionSideChats,
    materializeSideChatSession,
    promoteSideChatSession,
    resolvePortableForkAgent,
} from '@/sync/sideChatSession';
import { stageSessionMessage } from '@/sync/messageStagingQueueRuntime';
import { getSessionName } from '@/utils/sessionUtils';
import { enabledCodingAgents } from '@/utils/codingAgentSelection';
import { getLatestSessionModelMetadata } from '@/utils/newSessionModelMetadata';
import { getEffortLevelsForModel, getSuggestedModelModes } from '@/components/modelModeOptions';
import { describeSpawnSessionError } from '@/utils/spawnSessionError';
import { useWebPopoverDismiss } from '@/hooks/useWebPopoverDismiss';
import { annotationDraftStore, useMessageAnnotations } from '@/components/annotations/annotationRuntime';
import { prepareAnnotatedMessage } from '@/components/annotations/MessageAnnotations';
import {
    getActiveAnnotationDrag,
    registerAnnotationDropTarget,
    subscribeAnnotationDragActive,
} from '@/components/annotations/annotationDrag';
import {
    clearTransferredForTarget,
    rebindTransferredTarget,
    removeTransferredAnnotation,
} from '@/components/annotations/annotationTransferTracker';
import {
    useSideChatWorkspaceStore,
    type SideChatDraftDefaults,
    type SideChatDraftTab,
    type SideChatSessionTab,
    type SideChatTab,
} from './useSideChatWorkspaceStore';
import { SideChatMessageContext } from './SideChatMessageContext';
import { buildSideChatSummaryVariants, buildSingleReplyVariants } from './summarizeSideChat';
import { bringBackDraftStore } from './bringBackRuntime';
import type { SideChatWorkspaceProps } from './SideChatWorkspace';

const AGENT_DISPLAY_LABELS: Record<PortableForkAgent, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude Code',
    opencode: 'OpenCode',
    gemini: 'Gemini',
};

const ALL_SIDE_CHAT_AGENTS: Array<{ key: PortableForkAgent; label: string }> = [
    { key: 'antigravity', label: 'Antigravity' },
    { key: 'codex', label: 'Codex' },
    { key: 'claude', label: 'Claude Code' },
    { key: 'opencode', label: 'OpenCode' },
    { key: 'gemini', label: 'Gemini' },
];

function useActiveAnnotationDrag() {
    return React.useSyncExternalStore(
        subscribeAnnotationDragActive,
        getActiveAnnotationDrag,
        () => null,
    );
}

function isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function hasOpenWebDialog(): boolean {
    if (typeof document === 'undefined') return false;
    return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]:not([aria-hidden="true"])')).some(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    });
}

function SideChatAgentPicker({
    parentSession,
    agent,
    modelMode,
    effortLevel,
    onChange,
}: {
    parentSession: Session;
    agent: PortableForkAgent;
    modelMode: string | null;
    effortLevel: string | null;
    onChange: (patch: { agent: PortableForkAgent; modelMode: string | null; effortLevel: string | null }) => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const [open, setOpen] = React.useState(false);
    const triggerRef = React.useRef<HTMLButtonElement>(null);
    const popoverRef = React.useRef<HTMLDivElement>(null);
    const [position, setPosition] = React.useState<{ left: number; top: number }>({ left: 16, top: 16 });

    const machineId = parentSession.metadata?.machineId ?? null;
    const machine = useMachine(machineId ?? '');
    const configured = useSetting('codingAgentMachines');
    const sessions = useAllSessions();
    const parentAgent = resolvePortableForkAgent(parentSession.metadata?.flavor) ?? 'claude';

    const agentChoices = React.useMemo(() => {
        const selectable = enabledCodingAgents(
            ALL_SIDE_CHAT_AGENTS.filter(item => item.key !== 'gemini'),
            machineId,
            configured,
            machine?.metadata?.cliAvailability,
        );
        const byKey = new Map<PortableForkAgent, { key: PortableForkAgent; label: string }>();
        for (const item of selectable) {
            byKey.set(item.key as PortableForkAgent, { key: item.key as PortableForkAgent, label: item.label });
        }
        if (!byKey.has(parentAgent)) {
            byKey.set(parentAgent, { key: parentAgent, label: AGENT_DISPLAY_LABELS[parentAgent] });
        }
        if (!byKey.has(agent)) {
            byKey.set(agent, { key: agent, label: AGENT_DISPLAY_LABELS[agent] });
        }
        return ALL_SIDE_CHAT_AGENTS.filter(item => byKey.has(item.key));
    }, [agent, configured, machine?.metadata?.cliAvailability, machineId, parentAgent]);

    const modelMetadata: Metadata | null = React.useMemo(() => {
        if (agent === parentAgent && parentSession.metadata?.models?.length) {
            return parentSession.metadata;
        }
        return getLatestSessionModelMetadata({
            sessions,
            selectedMachineId: machineId,
            agent,
            codexAccountProfileId: parentSession.metadata?.codexAccountProfileId ?? null,
        });
    }, [agent, machineId, parentAgent, parentSession.metadata, sessions]);

    const modelOptions = React.useMemo(() => {
        const suggested = getSuggestedModelModes(agent, modelMetadata, t);
        if (suggested.length > 0) return suggested;
        return [{ key: 'default', name: t('agentInput.model.cliAutomatic'), description: null as string | null }];
    }, [agent, modelMetadata]);

    const selectedModelKey = modelMode ?? 'default';
    const selectedModelLabel = modelOptions.find(opt => opt.key === selectedModelKey)?.name
        ?? (modelMode && modelMode !== 'default' ? modelMode : t('agentInput.model.cliAutomatic'));

    const effortOptions = React.useMemo(
        () => getEffortLevelsForModel(agent, selectedModelKey, modelMetadata),
        [agent, modelMetadata, selectedModelKey],
    );

    const close = React.useCallback((restoreFocus: boolean) => {
        setOpen(false);
        if (restoreFocus && triggerRef.current?.isConnected) {
            triggerRef.current.focus({ preventScroll: true });
        }
    }, []);

    useWebPopoverDismiss({
        enabled: open,
        isInside: (target) => Boolean(popoverRef.current?.contains(target) || triggerRef.current?.contains(target)),
        onDismiss: () => close(false),
    });

    React.useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close(true);
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [open, close]);

    React.useLayoutEffect(() => {
        if (!open) return;
        let frame: number | undefined;
        const update = () => {
            const trigger = triggerRef.current;
            const panel = popoverRef.current;
            if (!trigger || !panel) return;
            const rect = trigger.getBoundingClientRect();
            const panelRect = panel.getBoundingClientRect();
            const margin = 12;
            const left = Math.max(margin, Math.min(rect.right - panelRect.width, window.innerWidth - panelRect.width - margin));
            const aboveTop = rect.top - panelRect.height - 8;
            const top = aboveTop >= margin
                ? aboveTop
                : Math.min(rect.bottom + 8, Math.max(margin, window.innerHeight - panelRect.height - margin));
            setPosition({ left, top });
        };
        const schedule = () => {
            if (frame === undefined) {
                frame = requestAnimationFrame(() => {
                    frame = undefined;
                    update();
                });
            }
        };
        update();
        window.addEventListener('resize', schedule);
        window.addEventListener('scroll', schedule, true);
        return () => {
            if (frame !== undefined) cancelAnimationFrame(frame);
            window.removeEventListener('resize', schedule);
            window.removeEventListener('scroll', schedule, true);
        };
    }, [open, agent, modelOptions.length, effortOptions.length]);

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                data-testid="sidechat-agent-picker-trigger"
                aria-expanded={open}
                aria-label={t('sideChat.switchAgent')}
                onClick={() => setOpen(value => !value)}
                style={{
                    border: `1px solid ${open ? c.accent : c.divider}`,
                    background: open ? c.surfaceSelected : c.surfaceHigh,
                    color: c.text,
                    borderRadius: 999,
                    padding: '5px 10px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    font: 'inherit',
                    fontSize: 12,
                    cursor: 'pointer',
                    maxWidth: 220,
                    minWidth: 0,
                }}
            >
                <span style={{ fontWeight: 600, flexShrink: 0 }}>{AGENT_DISPLAY_LABELS[agent]}</span>
                <span style={{ color: c.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {selectedModelLabel}
                </span>
                <span aria-hidden="true" style={{ color: c.textSecondary, fontSize: 10 }}>▾</span>
            </button>
            {open && createPortal(
                <div
                    ref={popoverRef}
                    role="dialog"
                    aria-label={t('sideChat.switchAgent')}
                    data-testid="sidechat-agent-picker"
                    style={{
                        position: 'fixed',
                        left: position.left,
                        top: position.top,
                        zIndex: 10010,
                        width: 'min(320px, calc(100vw - 24px))',
                        maxHeight: 'min(420px, 60dvh)',
                        overflowY: 'auto',
                        boxSizing: 'border-box',
                        background: c.surface,
                        color: c.text,
                        border: `1px solid ${c.divider}`,
                        borderRadius: 14,
                        padding: 12,
                        boxShadow: `0 10px 32px ${c.shadow.color}`,
                        fontFamily: 'inherit',
                        fontSize: 12,
                    }}
                >
                    <div style={{ fontWeight: 600, color: c.textSecondary, marginBottom: 8 }}>
                        {t('sideChat.switchAgent')}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                        {agentChoices.map(choice => {
                            const selected = choice.key === agent;
                            return (
                                <button
                                    key={choice.key}
                                    type="button"
                                    data-testid={`sidechat-agent-option-${choice.key}`}
                                    aria-pressed={selected}
                                    onClick={() => {
                                        if (choice.key === agent) return;
                                        onChange({
                                            agent: choice.key,
                                            modelMode: null,
                                            effortLevel: null,
                                        });
                                    }}
                                    style={{
                                        border: `1px solid ${selected ? c.accent : c.divider}`,
                                        background: selected ? c.surfaceSelected : c.surfaceHigh,
                                        color: selected ? c.accent : c.text,
                                        borderRadius: 999,
                                        padding: '5px 10px',
                                        font: 'inherit',
                                        fontSize: 12,
                                        fontWeight: selected ? 600 : 500,
                                        cursor: 'pointer',
                                    }}
                                >
                                    {choice.label}
                                </button>
                            );
                        })}
                    </div>
                    <div style={{ borderTop: `1px solid ${c.divider}`, paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
                        {modelOptions.map(opt => {
                            const selected = opt.key === selectedModelKey;
                            return (
                                <button
                                    key={opt.key}
                                    type="button"
                                    data-testid={`sidechat-model-option-${opt.key}`}
                                    aria-pressed={selected}
                                    onClick={() => {
                                        onChange({
                                            agent,
                                            modelMode: opt.key === 'default' ? null : opt.key,
                                            effortLevel: null,
                                        });
                                        close(true);
                                    }}
                                    style={{
                                        border: 0,
                                        background: selected ? c.surfaceSelected : 'transparent',
                                        color: selected ? c.accent : c.text,
                                        borderRadius: 8,
                                        padding: '7px 9px',
                                        textAlign: 'left',
                                        cursor: 'pointer',
                                        font: 'inherit',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: 8,
                                    }}
                                >
                                    <span style={{ fontWeight: selected ? 600 : 400 }}>{opt.name}</span>
                                    {selected && <span aria-hidden="true">✓</span>}
                                </button>
                            );
                        })}
                    </div>
                    {effortOptions.length > 0 && (
                        <div style={{ borderTop: `1px solid ${c.divider}`, marginTop: 8, paddingTop: 8 }}>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                                {effortOptions.map(level => {
                                    const selected = (effortLevel ?? effortOptions[0]?.key) === level.key;
                                    return (
                                        <button
                                            key={level.key}
                                            type="button"
                                            aria-pressed={selected}
                                            onClick={() => onChange({ agent, modelMode, effortLevel: level.key })}
                                            style={{
                                                border: `1px solid ${selected ? c.accent : c.divider}`,
                                                background: selected ? c.surfaceSelected : c.surfaceHigh,
                                                color: selected ? c.accent : c.textSecondary,
                                                borderRadius: 999,
                                                padding: '3px 8px',
                                                font: 'inherit',
                                                fontSize: 11,
                                                cursor: 'pointer',
                                            }}
                                        >
                                            {level.name}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>,
                document.body,
            )}
        </>
    );
}

function SideChatLauncherView({
    parentSessionId,
    canShowFilePanel,
    linkedCount,
    onCreateSideChat,
    onOpenFiles,
    onOpenCapabilities,
    onOpenLinked,
    onDropCreateSideChat,
}: {
    parentSessionId: string;
    canShowFilePanel: boolean;
    linkedCount: number;
    onCreateSideChat: () => void;
    onOpenFiles: (mode: 'allFiles' | 'changes') => void;
    onOpenCapabilities: () => void;
    onOpenLinked: () => void;
    onDropCreateSideChat: (sourceSessionId: string, annotationIds: readonly string[]) => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const activeDrag = useActiveAnnotationDrag();
    const [dragOver, setDragOver] = React.useState(false);
    const dropRef = React.useRef<HTMLDivElement>(null);
    const onDropRef = React.useRef(onDropCreateSideChat);
    onDropRef.current = onDropCreateSideChat;

    React.useEffect(() => {
        const el = dropRef.current;
        if (!el) return;
        return registerAnnotationDropTarget({
            element: el,
            targetKey: `launcher:${parentSessionId}`,
            onDragEnter: () => setDragOver(true),
            onDragLeave: () => setDragOver(false),
            onDrop: (payload) => {
                setDragOver(false);
                onDropRef.current(payload.sourceSessionId, payload.annotationIds);
            },
        });
    }, [parentSessionId]);

    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) return;
            if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
            if (hasOpenWebDialog()) return;
            const key = event.key.toLowerCase();
            if (key === 's') {
                event.preventDefault();
                onCreateSideChat();
            } else if (key === 'f' && canShowFilePanel) {
                event.preventDefault();
                onOpenFiles('allFiles');
            } else if (key === 'd' && canShowFilePanel) {
                event.preventDefault();
                onOpenFiles('changes');
            } else if (key === 'c') {
                event.preventDefault();
                onOpenCapabilities();
            } else if (key === 'l') {
                event.preventDefault();
                onOpenLinked();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [canShowFilePanel, onCreateSideChat, onOpenCapabilities, onOpenFiles, onOpenLinked]);

    const items: Array<{ key: string; testId: string; label: string; shortcut: string; badge?: number; onClick: () => void }> = [
        { key: 'sidechat', testId: 'sidechat-launcher-new', label: t('sideChat.newSideChat'), shortcut: 'S', onClick: onCreateSideChat },
        ...(canShowFilePanel ? [
            { key: 'files', testId: 'sidechat-launcher-files', label: t('sideChat.filesItem'), shortcut: 'F', onClick: () => onOpenFiles('allFiles') },
            { key: 'diff', testId: 'sidechat-launcher-diff', label: t('sideChat.diffItem'), shortcut: 'D', onClick: () => onOpenFiles('changes') },
        ] : []),
        { key: 'capabilities', testId: 'sidechat-launcher-capabilities', label: t('sideChat.capabilitiesItem'), shortcut: 'C', onClick: onOpenCapabilities },
        { key: 'linked', testId: 'sidechat-launcher-linked', label: t('sideChat.linkedItems'), shortcut: 'L', badge: linkedCount > 0 ? linkedCount : undefined, onClick: onOpenLinked },
    ];

    return (
        <div
            ref={dropRef}
            data-testid="sidechat-launcher"
            style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 24,
                minHeight: 0,
                position: 'relative',
                background: dragOver ? c.surfaceSelected : 'transparent',
                outline: dragOver ? `2px dashed ${c.accent}` : activeDrag ? `1px dashed ${c.divider}` : 'none',
                outlineOffset: -8,
                borderRadius: 12,
                transition: 'background-color 140ms ease',
            }}
        >
            <div style={{ width: '100%', maxWidth: 260 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: c.textSecondary, textAlign: 'center', marginBottom: 14 }}>
                    {t('sideChat.openPanel')}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {items.map(item => (
                        <button
                            key={item.key}
                            type="button"
                            data-testid={item.testId}
                            onClick={item.onClick}
                            style={{
                                border: 0,
                                background: 'transparent',
                                color: c.text,
                                borderRadius: 10,
                                padding: '9px 12px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 10,
                                cursor: 'pointer',
                                font: 'inherit',
                                fontSize: 13,
                            }}
                            onMouseEnter={e => { e.currentTarget.style.background = c.surfacePressed; }}
                            onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
                        >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                                <span>{item.label}</span>
                                {item.badge !== undefined && (
                                    <span style={{ fontSize: 11, color: c.textLink, background: c.surfaceSelected, borderRadius: 999, padding: '1px 6px' }}>
                                        {item.badge}
                                    </span>
                                )}
                            </span>
                            <kbd style={{
                                fontSize: 11,
                                color: c.textSecondary,
                                background: c.surfaceHigh,
                                border: `1px solid ${c.divider}`,
                                borderRadius: 6,
                                padding: '2px 6px',
                                fontFamily: 'inherit',
                            }}>
                                {item.shortcut}
                            </kbd>
                        </button>
                    ))}
                </div>
                {activeDrag && (
                    <div
                        data-testid="sidechat-launcher-drop-hint"
                        style={{
                            marginTop: 18,
                            padding: '10px 12px',
                            borderRadius: 10,
                            border: `1px dashed ${c.accent}`,
                            background: c.surfaceSelected,
                            color: c.accent,
                            fontSize: 12,
                            textAlign: 'center',
                        }}
                    >
                        {t('sideChat.dropToCreateHint')}
                    </div>
                )}
            </div>
        </div>
    );
}

function SideChatDraftView({
    parentSessionId,
    parentSession,
    tab,
    onTransferAnnotationsToTarget,
}: {
    parentSessionId: string;
    parentSession: Session;
    tab: SideChatDraftTab;
    onTransferAnnotationsToTarget: SideChatWorkspaceProps['onTransferAnnotationsToTarget'];
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const activeDrag = useActiveAnnotationDrag();
    const [dragOver, setDragOver] = React.useState(false);
    const dropRef = React.useRef<HTMLDivElement>(null);
    const composingRef = React.useRef(false);
    const draftAnnotations = useMessageAnnotations(tab.draftKey);
    const updateDraft = useSideChatWorkspaceStore(state => state.updateDraft);
    const promoteDraftToSession = useSideChatWorkspaceStore(state => state.promoteDraftToSession);
    const parentTitle = getSessionName(parentSession);
    const onTransferRef = React.useRef(onTransferAnnotationsToTarget);
    onTransferRef.current = onTransferAnnotationsToTarget;

    React.useEffect(() => {
        const el = dropRef.current;
        if (!el) return;
        return registerAnnotationDropTarget({
            element: el,
            targetKey: tab.draftKey,
            onDragEnter: () => setDragOver(true),
            onDragLeave: () => setDragOver(false),
            onDrop: (payload) => {
                setDragOver(false);
                onTransferRef.current(payload.sourceSessionId, payload.annotationIds, {
                    tabId: tab.id,
                    targetKey: tab.draftKey,
                    targetTitle: tab.title,
                });
            },
        });
    }, [tab.draftKey, tab.id, tab.title]);

    const handleReturnAnnotation = (annotationId: string) => {
        try {
            annotationDraftStore.transfer(tab.draftKey, parentSessionId, [annotationId]);
            removeTransferredAnnotation(parentSessionId, annotationId);
        } catch {
            // Keep draft intact if persistence fails
        }
    };

    const canSend = !tab.materializing && (tab.draftText.trim().length > 0 || draftAnnotations.length > 0);

    const handleSendDraft = async () => {
        if (!canSend) return;
        const promptText = tab.draftText;
        updateDraft(parentSessionId, tab.id, { materializing: true, error: null });
        try {
            const spawned = await materializeSideChatSession({
                parentSessionId,
                targetAgent: tab.agent,
                targetModelMode: tab.modelMode,
                targetEffortLevel: tab.effortLevel,
                targetFastMode: tab.fastMode,
            });
            if (spawned.type !== 'success') {
                const detail = spawned.type === 'error'
                    ? (describeSpawnSessionError(spawned, t('sideChat.startFailed')) || spawned.errorMessage)
                    : t('sideChat.startFailed');
                updateDraft(parentSessionId, tab.id, {
                    materializing: false,
                    error: detail || t('sideChat.startFailed'),
                });
                return;
            }

            const newSessionId = spawned.sessionId;
            const snippetSeed = promptText.trim() || draftAnnotations[0]?.comment || draftAnnotations[0]?.quote || t('sideChat.tabTitle');
            const derivedTitle = snippetSeed.replace(/\s+/g, ' ').slice(0, 32);
            const annotated = prepareAnnotatedMessage(tab.draftKey, promptText);
            rebindTransferredTarget(parentSessionId, tab.draftKey, newSessionId, derivedTitle);

            try {
                await stageSessionMessage(
                    newSessionId,
                    annotated.text,
                    undefined,
                    'queue',
                    annotated.annotations.length > 0
                        ? {
                            draftText: promptText,
                            displayText: annotated.displayText,
                            annotations: annotated.annotations,
                            annotationReview: annotated.annotationReview,
                        }
                        : undefined,
                );
                annotated.commit();
            } catch {
                // Keep the created side chat and move unsent annotations + text onto it so the user never spawns a duplicate
                if (annotated.annotations.length > 0) {
                    annotationDraftStore.transfer(
                        tab.draftKey,
                        newSessionId,
                        annotated.annotations.map(item => item.id),
                    );
                }
                if (promptText.trim()) {
                    storage.getState().updateSessionDraft(newSessionId, promptText);
                }
            }

            promoteDraftToSession(parentSessionId, tab.id, newSessionId, derivedTitle, tab.agent);
        } catch (error) {
            updateDraft(parentSessionId, tab.id, {
                materializing: false,
                error: error instanceof Error && error.message ? error.message : t('sideChat.startFailed'),
            });
        }
    };

    return (
        <div
            ref={dropRef}
            data-testid="sidechat-draft-view"
            style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                padding: 14,
                gap: 12,
                background: dragOver ? c.surfaceSelected : 'transparent',
                outline: dragOver ? `2px dashed ${c.accent}` : activeDrag ? `1px dashed ${c.divider}` : 'none',
                outlineOffset: -6,
                borderRadius: 12,
            }}
        >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: c.textSecondary, fontSize: 11 }}>
                <span style={{ flex: 1, height: 1, background: c.divider }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '80%' }}>
                    {t('sideChat.contextFrom', { title: parentTitle })}
                </span>
                <span style={{ flex: 1, height: 1, background: c.divider }} />
            </div>

            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '12px 16px', textAlign: 'center', gap: 10 }}>
                <div style={{ fontSize: 13, color: c.textSecondary, lineHeight: 1.65, maxWidth: 320 }}>
                    {tab.materializing ? t('sideChat.startingSideChat') : t('sideChat.emptyHint')}
                </div>
                {activeDrag && (
                    <div
                        data-testid="sidechat-draft-drop-hint"
                        style={{
                            padding: '8px 12px',
                            borderRadius: 10,
                            border: `1px dashed ${c.accent}`,
                            background: c.surfaceSelected,
                            color: c.accent,
                            fontSize: 12,
                        }}
                    >
                        {t('sideChat.dropHint', { title: tab.title })}
                    </div>
                )}
            </div>

            {draftAnnotations.length > 0 && (
                <div data-testid="sidechat-draft-annotations" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {draftAnnotations.map((item, index) => {
                        const snippet = (item.comment || item.quote).replace(/\s+/g, ' ').trim().slice(0, 36);
                        return (
                            <span
                                key={item.id}
                                data-testid="sidechat-draft-annotation-pill"
                                style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    padding: '4px 8px',
                                    borderRadius: 999,
                                    background: c.surfaceHigh,
                                    border: `1px solid ${c.divider}`,
                                    fontSize: 12,
                                    color: c.text,
                                    maxWidth: '100%',
                                }}
                            >
                                <span style={{ fontWeight: 600, color: c.accent }}>#{index + 1}</span>
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 180 }}>
                                    {snippet}
                                </span>
                                <button
                                    type="button"
                                    data-testid="sidechat-draft-return-annotation"
                                    aria-label={t('sideChat.returnAnnotation')}
                                    title={t('sideChat.returnAnnotation')}
                                    onClick={() => handleReturnAnnotation(item.id)}
                                    style={{
                                        border: 0,
                                        background: 'transparent',
                                        color: c.textSecondary,
                                        cursor: 'pointer',
                                        padding: '0 2px',
                                        font: 'inherit',
                                        lineHeight: 1,
                                    }}
                                >
                                    ×
                                </button>
                            </span>
                        );
                    })}
                </div>
            )}

            {tab.error && (
                <div role="alert" data-testid="sidechat-draft-error" style={{ fontSize: 12, color: c.textDestructive }}>
                    {tab.error}
                </div>
            )}

            <div
                style={{
                    borderRadius: 14,
                    border: `1px solid ${dragOver ? c.accent : c.divider}`,
                    background: c.surfaceHigh,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                }}
            >
                <textarea
                    data-testid="sidechat-draft-input"
                    aria-label={t('sideChat.tabTitle')}
                    disabled={tab.materializing}
                    value={tab.draftText}
                    placeholder={t('sideChat.inputPlaceholder')}
                    onCompositionStart={() => { composingRef.current = true; }}
                    onCompositionEnd={() => { composingRef.current = false; }}
                    onChange={event => updateDraft(parentSessionId, tab.id, { draftText: event.target.value })}
                    onKeyDown={event => {
                        if (event.key === 'Enter' && !event.shiftKey) {
                            if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
                            event.preventDefault();
                            void handleSendDraft();
                        }
                    }}
                    style={{
                        width: '100%',
                        minHeight: 72,
                        maxHeight: 180,
                        boxSizing: 'border-box',
                        resize: 'none',
                        border: 0,
                        outline: 'none',
                        background: 'transparent',
                        color: c.text,
                        font: 'inherit',
                        fontSize: 13,
                        lineHeight: 1.6,
                    }}
                />
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <SideChatAgentPicker
                        parentSession={parentSession}
                        agent={tab.agent}
                        modelMode={tab.modelMode}
                        effortLevel={tab.effortLevel}
                        onChange={patch => updateDraft(parentSessionId, tab.id, patch)}
                    />
                    <button
                        type="button"
                        data-testid="sidechat-draft-send"
                        disabled={!canSend}
                        onClick={() => { void handleSendDraft(); }}
                        style={{
                            border: 0,
                            borderRadius: 999,
                            padding: '6px 14px',
                            background: canSend ? c.button.primary.background : c.surfacePressed,
                            color: canSend ? c.button.primary.tint : c.textSecondary,
                            opacity: canSend ? 1 : 0.6,
                            cursor: canSend ? 'pointer' : 'default',
                            font: 'inherit',
                            fontSize: 12,
                            fontWeight: 600,
                            flexShrink: 0,
                        }}
                    >
                        {tab.materializing ? t('common.loading') : t('sideChat.send')}
                    </button>
                </div>
            </div>
        </div>
    );
}

function SideChatLiveSessionView({
    parentSessionId,
    tab,
    liveSession,
    renderEmbeddedSession,
    onTransferAnnotationsToTarget,
    onCloseTab,
}: {
    parentSessionId: string;
    tab: SideChatSessionTab;
    liveSession: Session | undefined;
    renderEmbeddedSession: (sessionId: string) => React.ReactNode;
    onTransferAnnotationsToTarget: SideChatWorkspaceProps['onTransferAnnotationsToTarget'];
    onCloseTab: () => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const activeDrag = useActiveAnnotationDrag();
    const [dragOver, setDragOver] = React.useState(false);
    const [notice, setNotice] = React.useState<string | null>(null);
    const [promoting, setPromoting] = React.useState(false);
    const [archiving, setArchiving] = React.useState(false);
    const [addedFeedback, setAddedFeedback] = React.useState(false);
    const dropRef = React.useRef<HTMLDivElement>(null);
    const onTransferRef = React.useRef(onTransferAnnotationsToTarget);
    onTransferRef.current = onTransferAnnotationsToTarget;

    const sessionTitle = liveSession ? getSessionName(liveSession) : tab.title;
    const resolvedAgent = resolvePortableForkAgent(liveSession?.metadata?.flavor) ?? tab.agent;
    const agentLabel = AGENT_DISPLAY_LABELS[resolvedAgent];
    const isPromoted = liveSession?.metadata?.sideChat?.promotedAt !== undefined;

    React.useEffect(() => {
        if (!addedFeedback) return;
        const timer = setTimeout(() => setAddedFeedback(false), 1800);
        return () => clearTimeout(timer);
    }, [addedFeedback]);

    React.useEffect(() => {
        if (!notice) return;
        const timer = setTimeout(() => setNotice(null), 2600);
        return () => clearTimeout(timer);
    }, [notice]);

    React.useEffect(() => {
        const el = dropRef.current;
        if (!el) return;
        return registerAnnotationDropTarget({
            element: el,
            targetKey: tab.sessionId,
            onDragEnter: () => setDragOver(true),
            onDragLeave: () => setDragOver(false),
            onDrop: (payload) => {
                setDragOver(false);
                onTransferRef.current(payload.sourceSessionId, payload.annotationIds, {
                    tabId: tab.id,
                    targetKey: tab.sessionId,
                    targetTitle: sessionTitle,
                });
            },
        });
    }, [sessionTitle, tab.id, tab.sessionId]);

    const handleBringSummaryBack = React.useCallback(() => {
        const messages = storage.getState().sessionMessages[tab.sessionId]?.messages ?? [];
        const variants = buildSideChatSummaryVariants(messages);
        if (!variants) {
            setNotice(t('sideChat.noMessagesToSummarize'));
            return;
        }
        bringBackDraftStore.add(parentSessionId, {
            sourceSessionId: tab.sessionId,
            sourceTitle: t('sideChat.bringBackSummaryTitle', { title: sessionTitle }),
            sourceAgentLabel: agentLabel,
            kind: 'summary',
            variants,
        });
        setAddedFeedback(true);
    }, [agentLabel, parentSessionId, sessionTitle, tab.sessionId]);

    const handleBringSingleMessage = React.useCallback((message: AgentTextMessage) => {
        const variants = buildSingleReplyVariants(message.text);
        if (!variants) return;
        bringBackDraftStore.add(parentSessionId, {
            sourceSessionId: tab.sessionId,
            sourceTitle: t('sideChat.bringBackSingleTitle', { title: sessionTitle }),
            sourceAgentLabel: agentLabel,
            kind: 'single-reply',
            variants,
        });
        setAddedFeedback(true);
    }, [agentLabel, parentSessionId, sessionTitle, tab.sessionId]);

    const handlePromote = React.useCallback(async () => {
        if (promoting || isPromoted) return;
        setPromoting(true);
        try {
            await promoteSideChatSession(tab.sessionId);
            setNotice(t('sideChat.promoted'));
        } catch {
            setNotice(t('common.error'));
        } finally {
            setPromoting(false);
        }
    }, [isPromoted, promoting, tab.sessionId]);

    const handleDiscard = React.useCallback(async () => {
        if (archiving) return;
        setArchiving(true);
        try {
            await archiveSideChatSession(tab.sessionId);
            clearTransferredForTarget(parentSessionId, tab.sessionId);
            onCloseTab();
        } catch {
            setNotice(t('common.error'));
            setArchiving(false);
        }
    }, [archiving, onCloseTab, parentSessionId, tab.sessionId]);

    const contextValue = React.useMemo(() => ({
        parentSessionId,
        sideSessionId: tab.sessionId,
        sideChatTitle: sessionTitle,
        sideChatAgentLabel: agentLabel,
        onBringSingleMessage: handleBringSingleMessage,
    }), [agentLabel, handleBringSingleMessage, parentSessionId, sessionTitle, tab.sessionId]);

    return (
        <div
            ref={dropRef}
            data-testid="sidechat-live-view"
            style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                position: 'relative',
                outline: dragOver ? `2px dashed ${c.accent}` : 'none',
                outlineOffset: -4,
            }}
        >
            <div
                style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '6px 10px',
                    borderBottom: `1px solid ${c.divider}`,
                    background: c.surface,
                    flexShrink: 0,
                }}
            >
                <span style={{ fontSize: 11, fontWeight: 600, color: c.textSecondary, background: c.surfaceHigh, borderRadius: 999, padding: '2px 7px', flexShrink: 0 }}>
                    {agentLabel}
                </span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: c.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {sessionTitle}
                </span>
                <button
                    type="button"
                    data-testid="sidechat-add-to-conversation"
                    onClick={handleBringSummaryBack}
                    style={{
                        border: `1px solid ${addedFeedback ? c.accent : c.divider}`,
                        background: addedFeedback ? c.surfaceSelected : c.surfaceHigh,
                        color: addedFeedback ? c.accent : c.text,
                        borderRadius: 8,
                        padding: '4px 9px',
                        font: 'inherit',
                        fontSize: 11,
                        fontWeight: 500,
                        cursor: 'pointer',
                        flexShrink: 0,
                    }}
                >
                    {addedFeedback ? `✓ ${t('sideChat.addToConversation')}` : t('sideChat.addToConversation')}
                </button>
                <button
                    type="button"
                    data-testid="sidechat-promote"
                    disabled={isPromoted || promoting}
                    title={isPromoted ? t('sideChat.promoted') : t('sideChat.promoteToSession')}
                    onClick={() => { void handlePromote(); }}
                    style={{
                        border: `1px solid ${c.divider}`,
                        background: 'transparent',
                        color: isPromoted ? c.accent : c.textSecondary,
                        opacity: promoting ? 0.5 : 1,
                        borderRadius: 8,
                        padding: '4px 8px',
                        font: 'inherit',
                        fontSize: 11,
                        cursor: isPromoted || promoting ? 'default' : 'pointer',
                        flexShrink: 0,
                    }}
                >
                    {isPromoted ? t('sideChat.promoted') : t('sideChat.promoteToSession')}
                </button>
                <button
                    type="button"
                    data-testid="sidechat-discard"
                    disabled={archiving}
                    aria-label={t('sideChat.discard')}
                    title={t('sideChat.discard')}
                    onClick={() => { void handleDiscard(); }}
                    style={{
                        border: 0,
                        background: 'transparent',
                        color: c.textSecondary,
                        borderRadius: 6,
                        padding: '4px 6px',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: archiving ? 'default' : 'pointer',
                        flexShrink: 0,
                    }}
                >
                    🗑
                </button>
            </div>
            {notice && (
                <div role="status" style={{ padding: '5px 10px', fontSize: 11, color: c.textLink, background: c.surfaceSelected, borderBottom: `1px solid ${c.divider}` }}>
                    {notice}
                </div>
            )}
            {activeDrag && (
                <div
                    style={{
                        padding: '6px 10px',
                        fontSize: 11,
                        color: c.accent,
                        background: c.surfaceSelected,
                        borderBottom: `1px dashed ${c.accent}`,
                        textAlign: 'center',
                    }}
                >
                    {t('sideChat.dropHint', { title: sessionTitle })}
                </div>
            )}
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                <SideChatMessageContext.Provider value={contextValue}>
                    {renderEmbeddedSession(tab.sessionId)}
                </SideChatMessageContext.Provider>
            </div>
        </div>
    );
}

function SideChatLinkedView({
    linkedSessions,
    onSelectSession,
    onCreateNew,
}: {
    linkedSessions: readonly Session[];
    onSelectSession: (session: Session) => void;
    onCreateNew: () => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    return (
        <div data-testid="sidechat-linked-view" style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: c.text }}>{t('sideChat.linkedItems')}</span>
                <button
                    type="button"
                    onClick={onCreateNew}
                    style={{
                        border: `1px solid ${c.divider}`,
                        background: c.surfaceHigh,
                        color: c.text,
                        borderRadius: 8,
                        padding: '5px 10px',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                    }}
                >
                    + {t('sideChat.newSideChat')}
                </button>
            </div>
            {linkedSessions.length === 0 ? (
                <div style={{ fontSize: 12, color: c.textSecondary, padding: '24px 8px', textAlign: 'center' }}>
                    {t('sideChat.emptyLinked')}
                </div>
            ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {linkedSessions.map(session => {
                        const agent = resolvePortableForkAgent(session.metadata?.flavor) ?? 'claude';
                        const promoted = session.metadata?.sideChat?.promotedAt !== undefined;
                        return (
                            <button
                                key={session.id}
                                type="button"
                                data-testid={`sidechat-linked-item-${session.id}`}
                                onClick={() => onSelectSession(session)}
                                style={{
                                    border: `1px solid ${c.divider}`,
                                    background: c.surfaceHigh,
                                    color: c.text,
                                    borderRadius: 10,
                                    padding: '10px 12px',
                                    textAlign: 'left',
                                    cursor: 'pointer',
                                    font: 'inherit',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: 8,
                                }}
                            >
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 500 }}>
                                    {getSessionName(session)}
                                </span>
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, fontSize: 11, color: c.textSecondary }}>
                                    <span>{AGENT_DISPLAY_LABELS[agent]}</span>
                                    {promoted && <span style={{ color: c.accent }}>· {t('sideChat.promoted')}</span>}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

export function SideChatWorkspace({
    parentSessionId,
    parentSession,
    canShowFilePanel,
    onOpenFiles,
    onOpenCapabilities,
    renderEmbeddedSession,
    onTransferAnnotationsToTarget,
}: SideChatWorkspaceProps) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const allSessions = useAllSessions();
    const linkedSessions = React.useMemo(() => {
        const record: Record<string, Session> = {};
        for (const entry of allSessions) {
            if (typeof entry !== 'string') record[entry.id] = entry;
        }
        return listSessionSideChats(record, parentSessionId);
    }, [allSessions, parentSessionId]);

    const workspace = useSideChatWorkspaceStore(state => state.workspaces[parentSessionId]);
    const syncPersistedSideChats = useSideChatWorkspaceStore(state => state.syncPersistedSideChats);
    const openLauncher = useSideChatWorkspaceStore(state => state.openLauncher);
    const openNewDraft = useSideChatWorkspaceStore(state => state.openNewDraft);
    const openSessionTab = useSideChatWorkspaceStore(state => state.openSessionTab);
    const openLinkedTab = useSideChatWorkspaceStore(state => state.openLinkedTab);
    const setActiveTab = useSideChatWorkspaceStore(state => state.setActiveTab);
    const closeTab = useSideChatWorkspaceStore(state => state.closeTab);
    const toggleMaximized = useSideChatWorkspaceStore(state => state.toggleMaximized);

    React.useEffect(() => {
        syncPersistedSideChats(parentSessionId, linkedSessions, t('sideChat.openPanel'));
    }, [linkedSessions, parentSessionId, syncPersistedSideChats]);

    const draftDefaults = React.useCallback((): SideChatDraftDefaults => ({
        agent: resolvePortableForkAgent(parentSession.metadata?.flavor) ?? 'claude',
        modelMode: parentSession.modelMode ?? parentSession.metadata?.currentModelCode ?? null,
        effortLevel: parentSession.effortLevel ?? parentSession.metadata?.currentThoughtLevelCode ?? null,
        fastMode: parentSession.fastMode ?? false,
        title: t('sideChat.tabTitle'),
    }), [parentSession]);

    const handleCloseTab = React.useCallback((tabId: string) => {
        const { closedDraftKey } = closeTab(parentSessionId, tabId, t('sideChat.openPanel'));
        if (closedDraftKey) {
            const unsent = annotationDraftStore.getSnapshot(closedDraftKey);
            if (unsent.length > 0) {
                try {
                    annotationDraftStore.transfer(
                        closedDraftKey,
                        parentSessionId,
                        unsent.map(item => item.id),
                    );
                } catch {
                    // Best-effort return
                }
            }
            clearTransferredForTarget(parentSessionId, closedDraftKey);
        }
    }, [closeTab, parentSessionId]);

    const handleCreateSideChat = React.useCallback(() => {
        openNewDraft(parentSessionId, draftDefaults());
    }, [draftDefaults, openNewDraft, parentSessionId]);

    const handleDropCreateSideChat = React.useCallback((sourceSessionId: string, annotationIds: readonly string[]) => {
        const created = openNewDraft(parentSessionId, draftDefaults());
        onTransferAnnotationsToTarget(sourceSessionId, annotationIds, {
            tabId: created.id,
            targetKey: created.draftKey,
            targetTitle: created.title,
        });
    }, [draftDefaults, onTransferAnnotationsToTarget, openNewDraft, parentSessionId]);

    const tabs: SideChatTab[] = workspace?.tabs ?? [];
    const activeTab = tabs.find(tab => tab.id === workspace?.activeTabId) ?? tabs[0];
    const maximized = workspace?.maximized ?? false;
    const linkedById = React.useMemo(() => new Map(linkedSessions.map(item => [item.id, item])), [linkedSessions]);

    return (
        <div
            data-testid="sidechat-workspace"
            style={{
                flex: 1,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                background: c.surface,
                color: c.text,
            }}
        >
            <div
                data-testid="sidechat-tab-bar"
                role="tablist"
                style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '6px 8px',
                    borderBottom: `1px solid ${c.divider}`,
                    background: c.surface,
                    flexShrink: 0,
                }}
            >
                <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto' }}>
                    {tabs.map(tab => {
                        const isActive = tab.id === activeTab?.id;
                        const canClose = tabs.length > 1 || tab.kind !== 'launcher';
                        return (
                            <div
                                key={tab.id}
                                style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    maxWidth: 180,
                                    borderRadius: 8,
                                    background: isActive ? c.surfaceHigh : 'transparent',
                                    border: `1px solid ${isActive ? c.divider : 'transparent'}`,
                                    flexShrink: 0,
                                }}
                            >
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={isActive}
                                    data-testid={`sidechat-tab-${tab.id}`}
                                    onClick={() => setActiveTab(parentSessionId, tab.id)}
                                    style={{
                                        border: 0,
                                        background: 'transparent',
                                        color: isActive ? c.text : c.textSecondary,
                                        padding: '4px 8px',
                                        font: 'inherit',
                                        fontSize: 12,
                                        fontWeight: isActive ? 600 : 400,
                                        cursor: 'pointer',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        maxWidth: canClose ? 148 : 176,
                                    }}
                                >
                                    {tab.title}
                                </button>
                                {canClose && (
                                    <button
                                        type="button"
                                        data-testid={`sidechat-tab-close-${tab.id}`}
                                        aria-label={t('sideChat.close')}
                                        onClick={() => handleCloseTab(tab.id)}
                                        style={{
                                            border: 0,
                                            background: 'transparent',
                                            color: c.textSecondary,
                                            padding: '4px 6px 4px 2px',
                                            cursor: 'pointer',
                                            font: 'inherit',
                                            fontSize: 12,
                                            lineHeight: 1,
                                        }}
                                    >
                                        ×
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </div>
                <button
                    type="button"
                    data-testid="sidechat-add-tab"
                    aria-label={t('sideChat.openPanel')}
                    title={t('sideChat.openPanel')}
                    onClick={() => openLauncher(parentSessionId, t('sideChat.openPanel'))}
                    style={{
                        border: 0,
                        background: 'transparent',
                        color: c.textSecondary,
                        borderRadius: 8,
                        width: 28,
                        height: 28,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        font: 'inherit',
                        fontSize: 16,
                        flexShrink: 0,
                    }}
                >
                    +
                </button>
                <button
                    type="button"
                    data-testid="sidechat-maximize-toggle"
                    aria-pressed={maximized}
                    aria-label={t(maximized ? 'sideChat.restore' : 'sideChat.maximize')}
                    title={t(maximized ? 'sideChat.restore' : 'sideChat.maximize')}
                    onClick={() => toggleMaximized(parentSessionId)}
                    style={{
                        border: 0,
                        background: maximized ? c.surfaceSelected : 'transparent',
                        color: maximized ? c.accent : c.textSecondary,
                        borderRadius: 8,
                        width: 28,
                        height: 28,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        font: 'inherit',
                        fontSize: 13,
                        flexShrink: 0,
                    }}
                >
                    {maximized ? '⤡' : '⤢'}
                </button>
            </div>

            {activeTab?.kind === 'launcher' && (
                <SideChatLauncherView
                    parentSessionId={parentSessionId}
                    canShowFilePanel={canShowFilePanel}
                    linkedCount={linkedSessions.length}
                    onCreateSideChat={handleCreateSideChat}
                    onOpenFiles={onOpenFiles}
                    onOpenCapabilities={onOpenCapabilities}
                    onOpenLinked={() => openLinkedTab(parentSessionId, t('sideChat.linkedItems'))}
                    onDropCreateSideChat={handleDropCreateSideChat}
                />
            )}

            {activeTab?.kind === 'sidechat-draft' && (
                <SideChatDraftView
                    key={activeTab.id}
                    parentSessionId={parentSessionId}
                    parentSession={parentSession}
                    tab={activeTab}
                    onTransferAnnotationsToTarget={onTransferAnnotationsToTarget}
                />
            )}

            {activeTab?.kind === 'sidechat-session' && (
                <SideChatLiveSessionView
                    key={activeTab.sessionId}
                    parentSessionId={parentSessionId}
                    tab={activeTab}
                    liveSession={linkedById.get(activeTab.sessionId)}
                    renderEmbeddedSession={renderEmbeddedSession}
                    onTransferAnnotationsToTarget={onTransferAnnotationsToTarget}
                    onCloseTab={() => handleCloseTab(activeTab.id)}
                />
            )}

            {activeTab?.kind === 'linked' && (
                <SideChatLinkedView
                    linkedSessions={linkedSessions}
                    onSelectSession={session => openSessionTab(parentSessionId, session)}
                    onCreateNew={handleCreateSideChat}
                />
            )}
        </div>
    );
}
