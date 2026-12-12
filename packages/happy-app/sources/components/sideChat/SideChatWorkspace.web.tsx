import * as React from 'react';
import { createPortal } from 'react-dom';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { storage, useAllSessions, useLocalSetting, useMachine, useSetting } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { Metadata, Session } from '@/sync/storageTypes';
import type { AgentTextMessage, Message } from '@/sync/typesMessage';
import {
    isRestrictivePermissionMode,
    resolveEffectiveSourcePermissionMode,
    type PortableForkAgent,
} from '@/sync/portableForkRuntime';
import { getConversationSessionChain, resolveConversationSessionId } from '@/sync/conversationSession';
import {
    archiveSideChatSession,
    listSessionSideChats,
    materializeSideChatSession,
    promoteSideChatSession,
    resolvePortableForkAgent,
} from '@/sync/sideChatSession';
import { messageStagingQueue, stageSessionMessage } from '@/sync/messageStagingQueueRuntime';
import { runDraftExclusive } from './sideChatDraftLocks';
import { getSessionName } from '@/utils/sessionUtils';
import { enabledCodingAgents } from '@/utils/codingAgentSelection';
import { getLatestSessionModelMetadata } from '@/utils/newSessionModelMetadata';
import { getEffortLevelsForModel, getSuggestedModelModes } from '@/components/modelModeOptions';
import { describeSpawnSessionError } from '@/utils/spawnSessionError';
import { useCodexAccounts } from '@/hooks/useCodexAccounts';
import { useMagpieModelCatalog } from '@/hooks/useMagpieModelCatalog';
import { isMachineOnline } from '@/utils/machineUtils';
import { useWebPopoverDismiss } from '@/hooks/useWebPopoverDismiss';
import {
    annotationDraftStore,
    listAnnotationStorageSessionIds,
    useMessageAnnotations,
} from '@/components/annotations/annotationRuntime';
import { formatAnnotatedMessageFromSnapshot } from '@/components/annotations/MessageAnnotations';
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
    magpieModel,
    disabled,
    onCodexAccountStateChange,
    onChange,
}: {
    parentSession: Session;
    agent: PortableForkAgent;
    modelMode: string | null;
    effortLevel: string | null;
    magpieModel?: string | null;
    disabled?: boolean;
    onCodexAccountStateChange?: (profile: string | null | undefined) => void;
    onChange: (patch: {
        agent: PortableForkAgent;
        modelMode: string | null;
        effortLevel: string | null;
        expectedCodexAccountProfileId?: string | null;
        magpieModel?: string | null;
    }) => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const [open, setOpen] = React.useState(false);
    const triggerRef = React.useRef<HTMLButtonElement>(null);
    const popoverRef = React.useRef<HTMLDivElement>(null);
    const [position, setPosition] = React.useState<{ left: number; top: number }>({ left: 16, top: 16 });

    const machineId = parentSession.metadata?.machineId ?? null;
    const directory = parentSession.metadata?.path ?? null;
    const machine = useMachine(machineId ?? '');
    const online = Boolean(machine && isMachineOnline(machine));
    const configured = useSetting('codingAgentMachines');
    const sessions = useAllSessions();
    const accounts = useCodexAccounts();
    const accountProfile: string | null | undefined = accounts.loading || accounts.error
        ? undefined
        : accounts.bindings.find(b => b.machineId === machineId)?.profileId ?? null;
    const parentAgent = resolvePortableForkAgent(parentSession.metadata?.flavor) ?? 'claude';
    const useMagpie = agent === 'codex' && Boolean(magpieModel);

    React.useEffect(() => {
        onCodexAccountStateChange?.(accountProfile);
    }, [accountProfile, onCodexAccountStateChange]);

    const discoverMagpie = agent === 'codex' && online && Boolean(machine?.metadata?.magpieModelCatalog);
    const magpie = useMagpieModelCatalog(machineId, directory, discoverMagpie);
    const magpieMetadata: Metadata | null = magpie.catalog
        ? { path: directory ?? '', host: '', flavor: 'codex', ...magpie.catalog }
        : null;
    const magpieModels = React.useMemo(
        () => (magpieMetadata ? getSuggestedModelModes('codex', magpieMetadata, t) : []),
        [magpieMetadata],
    );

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
        if (useMagpie && magpieMetadata) return magpieMetadata;
        if (agent === parentAgent && parentSession.metadata?.models?.length) {
            // Only reuse parent Codex catalog when connection & profile still match the live machine binding.
            if (agent !== 'codex' || (
                !parentSession.metadata?.codexMagpieConnection
                && (parentSession.metadata?.codexAccountProfileId ?? null) === accountProfile
            )) {
                return parentSession.metadata;
            }
        }
        return getLatestSessionModelMetadata({
            sessions,
            selectedMachineId: machineId,
            agent,
            codexAccountProfileId: accountProfile,
        });
    }, [accountProfile, agent, machineId, magpieMetadata, parentAgent, parentSession.metadata, sessions, useMagpie]);

    const modelOptions = React.useMemo(() => {
        if (agent === 'codex' && !useMagpie && (accountProfile === undefined || !modelMetadata?.models?.length)) {
            return [{ key: 'default', name: t('agentInput.model.cliAutomatic'), description: null as string | null }];
        }
        const suggested = getSuggestedModelModes(agent, modelMetadata, t);
        if (suggested.length > 0) return suggested;
        return [{ key: 'default', name: t('agentInput.model.cliAutomatic'), description: null as string | null }];
    }, [accountProfile, agent, modelMetadata, useMagpie]);

    const selectedModelKey = useMagpie ? `magpie::${magpieModel}` : (modelMode ?? 'default');
    const selectedModelLabel = useMagpie
        ? `Magpie · ${magpieModels.find(opt => opt.key === magpieModel)?.name ?? magpieModel}`
        : (modelOptions.find(opt => opt.key === selectedModelKey)?.name
            ?? (modelMode && modelMode !== 'default' ? modelMode : t('agentInput.model.cliAutomatic')));

    const effortOptions = React.useMemo(
        () => getEffortLevelsForModel(agent, useMagpie ? (magpieModel ?? 'default') : (modelMode ?? 'default'), modelMetadata),
        [agent, magpieModel, modelMetadata, modelMode, useMagpie],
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
        // Move focus into the opened picker so keyboard Tab/Arrow navigation stays inside (R2-P2-4).
        const panel = popoverRef.current;
        const preferred = panel?.querySelector<HTMLButtonElement>('[data-testid^="sidechat-agent-option-"][aria-pressed="true"]')
            ?? panel?.querySelector<HTMLButtonElement>('button:not(:disabled)');
        preferred?.focus({ preventScroll: true });

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close(true);
                return;
            }
            const container = popoverRef.current;
            if (!container) return;
            const focusables = Array.from(container.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
            if (focusables.length === 0) return;
            const currentIndex = focusables.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === 'Tab') {
                event.preventDefault();
                const delta = event.shiftKey ? -1 : 1;
                const nextIndex = currentIndex < 0
                    ? (event.shiftKey ? focusables.length - 1 : 0)
                    : (currentIndex + delta + focusables.length) % focusables.length;
                focusables[nextIndex]?.focus({ preventScroll: true });
                return;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
                if (!container.contains(document.activeElement)) return;
                event.preventDefault();
                let nextIndex = currentIndex;
                if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1 + focusables.length) % focusables.length;
                else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + focusables.length) % focusables.length;
                else if (event.key === 'Home') nextIndex = 0;
                else if (event.key === 'End') nextIndex = focusables.length - 1;
                focusables[nextIndex]?.focus({ preventScroll: true });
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
    }, [open, agent, modelOptions.length, magpieModels.length, effortOptions.length]);

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                disabled={disabled}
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
                    cursor: disabled ? 'default' : 'pointer',
                    opacity: disabled ? 0.6 : 1,
                    maxWidth: 230,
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
                                            magpieModel: null,
                                            expectedCodexAccountProfileId: choice.key === 'codex' ? accountProfile : undefined,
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
                            const selected = !useMagpie && opt.key === selectedModelKey;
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
                                            magpieModel: null,
                                            expectedCodexAccountProfileId: agent === 'codex' ? accountProfile : undefined,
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
                        {agent === 'codex' && magpieModels.map(opt => {
                            const selected = useMagpie && magpieModel === opt.key;
                            return (
                                <button
                                    key={`magpie::${opt.key}`}
                                    type="button"
                                    data-testid={`sidechat-model-option-magpie-${opt.key}`}
                                    aria-pressed={selected}
                                    onClick={() => {
                                        onChange({
                                            agent: 'codex',
                                            modelMode: opt.key,
                                            effortLevel: null,
                                            magpieModel: opt.key,
                                            expectedCodexAccountProfileId: null,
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
                                    <span style={{ fontWeight: selected ? 600 : 400 }}>{opt.name} · Magpie</span>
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
                                            onClick={() => onChange({
                                                agent,
                                                modelMode,
                                                effortLevel: level.key,
                                                magpieModel,
                                                expectedCodexAccountProfileId: agent === 'codex' ? (useMagpie ? null : accountProfile) : undefined,
                                            })}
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
    parentRootSessionId,
    active,
    canShowFilePanel,
    linkedCount,
    primaryButtonRef,
    onCreateSideChat,
    onOpenFiles,
    onOpenCapabilities,
    onOpenLinked,
    onDropCreateSideChat,
}: {
    parentRootSessionId: string;
    active: boolean;
    canShowFilePanel: boolean;
    linkedCount: number;
    primaryButtonRef?: React.RefObject<HTMLButtonElement | null>;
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
            targetKey: `launcher:${parentRootSessionId}`,
            onDragEnter: () => setDragOver(true),
            onDragLeave: () => setDragOver(false),
            onDrop: (payload) => {
                setDragOver(false);
                onDropRef.current(payload.sourceSessionId, payload.annotationIds);
            },
        });
    }, [parentRootSessionId]);

    // Single-letter shortcuts attach ONLY when this owning route, right panel, and launcher are visible and active.
    React.useEffect(() => {
        if (!active) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing || event.keyCode === 229) return;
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
    }, [active, canShowFilePanel, onCreateSideChat, onOpenCapabilities, onOpenFiles, onOpenLinked]);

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
                    {items.map((item, idx) => (
                        <button
                            key={item.key}
                            ref={idx === 0 ? primaryButtonRef : undefined}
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
    parentRootSessionId,
    parentExecutionSessionId,
    parentConversationSessionIds,
    parentSession,
    tab,
    onTransferAnnotationsToTarget,
}: {
    parentRootSessionId: string;
    parentExecutionSessionId: string;
    parentConversationSessionIds: readonly string[];
    parentSession: Session;
    tab: SideChatDraftTab;
    onTransferAnnotationsToTarget: SideChatWorkspaceProps['onTransferAnnotationsToTarget'];
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const activeDrag = useActiveAnnotationDrag();
    const [dragOver, setDragOver] = React.useState(false);
    const [liveCodexProfile, setLiveCodexProfile] = React.useState<string | null | undefined>(undefined);
    const dropRef = React.useRef<HTMLDivElement>(null);
    const composingRef = React.useRef(false);
    const sendQueuedRef = React.useRef(false);
    const materializingRef = React.useRef(tab.materializing);
    materializingRef.current = tab.materializing;

    const draftAnnotations = useMessageAnnotations(tab.draftKey);
    const updateDraft = useSideChatWorkspaceStore(state => state.updateDraft);
    const resetDraftLaunch = useSideChatWorkspaceStore(state => state.resetDraftLaunch);
    const promoteDraftToSession = useSideChatWorkspaceStore(state => state.promoteDraftToSession);
    const parentTitle = getSessionName(parentSession);
    const onTransferRef = React.useRef(onTransferAnnotationsToTarget);
    onTransferRef.current = onTransferAnnotationsToTarget;

    // Subscribe reactively to parent discussion mode and global permission overrides
    // so toggling read-only discussion mode immediately surfaces required policy choices (R3-P2-2).
    const discussionModes = useLocalSetting('sessionDiscussionModes');
    const agentDefaultOverrides = useSetting('agentDefaultOverrides');
    const sourceEffectivePermission = React.useMemo(
        () => resolveEffectiveSourcePermissionMode(
            parentSession,
            { agentDefaultOverrides },
            { sessionDiscussionModes: discussionModes },
        ),
        [agentDefaultOverrides, discussionModes, parentSession],
    );
    const needsPermissionPolicy = isRestrictivePermissionMode(sourceEffectivePermission)
        && tab.agent !== 'codex'
        && tab.agent !== 'claude'
        && !tab.targetPermissionMode;
    const launchLocked = tab.materializing || Boolean(tab.pendingTargetSessionId) || tab.spawnOutcomeUnknown;

    React.useEffect(() => {
        const el = dropRef.current;
        if (!el) return;
        return registerAnnotationDropTarget({
            element: el,
            targetKey: tab.draftKey,
            canDrop: () => !materializingRef.current,
            onDragEnter: () => { if (!materializingRef.current) setDragOver(true); },
            onDragLeave: () => setDragOver(false),
            onDrop: (payload) => {
                setDragOver(false);
                if (materializingRef.current) return;
                void onTransferRef.current(payload.sourceSessionId, payload.annotationIds, {
                    tabId: tab.id,
                    targetKey: tab.draftKey,
                    targetTitle: tab.title,
                });
            },
        });
    }, [tab.draftKey, tab.id, tab.title]);

    const handleReturnAnnotation = async (annotationId: string) => {
        if (materializingRef.current) return;
        await runDraftExclusive(tab.draftKey, async () => {
            if (materializingRef.current) return;
            try {
                const returned = await annotationDraftStore.transferAtomic(tab.draftKey, parentExecutionSessionId, [annotationId]);
                if (returned.length > 0) {
                    removeTransferredAnnotation(parentRootSessionId, annotationId);
                }
            } catch {
                updateDraft(parentRootSessionId, tab.id, { error: t('sideChat.transferFailed') });
            }
        });
    };

    const codexProfileUnresolved = tab.agent === 'codex'
        && !tab.magpieModel
        && tab.expectedCodexAccountProfileId === undefined
        && liveCodexProfile === undefined;
    const canSend = !tab.materializing
        && !codexProfileUnresolved
        && !needsPermissionPolicy
        && (tab.draftText.trim().length > 0 || draftAnnotations.length > 0);

    const handleSendDraft = async () => {
        if (!canSend || sendQueuedRef.current) return;
        // Guard duplicate Send clicks before the lock, but do NOT mark `materializingRef`
        // until Send actually acquires `runDraftExclusive` so any already-queued Return or
        // Drop ahead of Send completes cleanly instead of being silently cancelled (R3-P1-5).
        sendQueuedRef.current = true;
        try {
            await runDraftExclusive(tab.draftKey, async () => {
                materializingRef.current = true;
                try {
                    const ws = useSideChatWorkspaceStore.getState().workspaces[parentRootSessionId];
                    const liveTab = ws?.tabs.find(
                        (entry): entry is SideChatDraftTab => entry.id === tab.id && entry.kind === 'sidechat-draft',
                    );
                    if (!liveTab) return;

                    const frozenText = liveTab.draftText;
                    const frozenAnnotations = [...annotationDraftStore.getSnapshot(liveTab.draftKey)];
                    if (frozenText.trim().length === 0 && frozenAnnotations.length === 0 && !liveTab.firstTurnAccepted) return;

                    const frozenAgent = liveTab.agent;
                    const frozenModelMode = liveTab.modelMode;
                    const frozenEffortLevel = liveTab.effortLevel;
                    const frozenFastMode = liveTab.fastMode;
                    const frozenMagpieModel = liveTab.magpieModel ?? null;
                    const frozenExpectedCodexProfile = frozenAgent === 'codex'
                        ? (frozenMagpieModel ? null : (liveTab.expectedCodexAccountProfileId !== undefined ? liveTab.expectedCodexAccountProfileId : liveCodexProfile))
                        : undefined;
                    const frozenPermissionMode = liveTab.targetPermissionMode;
                    const frozenLaunchRequestId = liveTab.launchRequestId;
                    const firstTurnSubmissionId = `sidechat-first-turn:${frozenLaunchRequestId}`;
                    let existingTargetId = liveTab.pendingTargetSessionId ?? undefined;
                    let newSessionId = existingTargetId ?? '';

                    // Durably persist `spawnOutcomeUnknown: true` BEFORE calling spawn so reloading
                    // mid-launch keeps the picker locked and prevents launchRequestId config mismatch (R3-P1-3).
                    updateDraft(parentRootSessionId, liveTab.id, {
                        materializing: true,
                        ...(!liveTab.pendingTargetAttached ? { spawnOutcomeUnknown: true } : {}),
                        error: null,
                    });

                    if (!liveTab.pendingTargetAttached || !existingTargetId) {
                        // If a prior spawn had an unknown network outcome, refresh sessions first and
                        // include preparing children when reconciling by launchRequestId (R3-P0-4, R3-P1-3).
                        if (!existingTargetId && liveTab.spawnOutcomeUnknown) {
                            try {
                                await sync.refreshSessions?.();
                            } catch {
                                // Continue check against latest store snapshot
                            }
                            const liveLinked = listSessionSideChats(
                                storage.getState().sessions,
                                parentRootSessionId,
                                parentConversationSessionIds,
                                { includePreparing: true },
                            );
                            const matched = liveLinked.find(s => s.metadata?.sideChat?.launchRequestId === frozenLaunchRequestId);
                            if (matched) {
                                existingTargetId = matched.id;
                                updateDraft(parentRootSessionId, liveTab.id, {
                                    pendingTargetSessionId: matched.id,
                                    spawnOutcomeUnknown: false,
                                });
                            }
                        }

                        const spawned = await materializeSideChatSession({
                            parentRootSessionId,
                            sourceSessionId: parentExecutionSessionId,
                            targetAgent: frozenAgent,
                            targetModelMode: frozenModelMode,
                            targetEffortLevel: frozenEffortLevel,
                            targetFastMode: frozenFastMode,
                            targetPermissionMode: frozenPermissionMode,
                            expectedCodexAccountProfileId: frozenExpectedCodexProfile,
                            magpieModel: frozenMagpieModel,
                            launchRequestId: frozenLaunchRequestId,
                            existingTargetSessionId: existingTargetId,
                        });
                        if (spawned.type !== 'success') {
                            const rawError = spawned.type === 'error' ? spawned.errorMessage : undefined;
                            const isPermissionError = rawError === 'portable-fork-permission-policy-required';
                            const isPreSpawnError = isPermissionError
                                || rawError === 'portable-fork-machine-offline'
                                || rawError === 'portable-fork-source-changed'
                                || rawError === 'portable-fork-invalid-boundary';
                            const detail = isPermissionError
                                ? t('sideChat.permissionPolicyRequired')
                                : spawned.type === 'error'
                                    ? (describeSpawnSessionError(spawned, t('sideChat.startFailed')) || spawned.errorMessage)
                                    : t('sideChat.startFailed');
                            const spawnedSessionId = spawned.type === 'error' && 'sessionId' in spawned && typeof spawned.sessionId === 'string'
                                ? spawned.sessionId
                                : null;
                            const outcomeUnknown = spawned.type === 'error' && 'outcomeUnknown' in spawned && spawned.outcomeUnknown === true;
                            updateDraft(parentRootSessionId, liveTab.id, {
                                materializing: false,
                                error: detail || t('sideChat.startFailed'),
                                ...(spawnedSessionId
                                    ? { pendingTargetSessionId: spawnedSessionId, spawnOutcomeUnknown: false }
                                    : isPreSpawnError && !liveTab.pendingTargetSessionId && !liveTab.spawnOutcomeUnknown
                                        ? { spawnOutcomeUnknown: false }
                                        : outcomeUnknown
                                            ? { spawnOutcomeUnknown: true }
                                            : {}),
                            });
                            return;
                        }
                        newSessionId = spawned.sessionId;
                        updateDraft(parentRootSessionId, liveTab.id, {
                            pendingTargetSessionId: newSessionId,
                            pendingTargetAttached: true,
                            spawnOutcomeUnknown: false,
                        });
                    }

                    const snippetSeed = frozenText.trim() || frozenAnnotations[0]?.comment || frozenAnnotations[0]?.quote || t('sideChat.tabTitle');
                    const derivedTitle = snippetSeed.replace(/\s+/g, ' ').slice(0, 32);
                    const annotated = formatAnnotatedMessageFromSnapshot(liveTab.draftKey, frozenText, frozenAnnotations);

                    // Prevent duplicate first turns after reload or second-tab retries:
                    // check persisted acceptance, deterministic staging queue ID, pending outbox,
                    // and existing target transcript before calling stageSessionMessage (R3-P1-4).
                    let alreadyAccepted = liveTab.firstTurnAccepted
                        || Boolean(messageStagingQueue?.getSnapshot?.().messages.some(m => m.id === firstTurnSubmissionId))
                        || Boolean(sync.hasPendingOutboxMessagesForSession?.(newSessionId));
                    if (!alreadyAccepted && liveTab.pendingTargetAttached && existingTargetId) {
                        try {
                            await sync.ensureMessagesLoaded?.(newSessionId);
                        } catch {
                            // Proceed to check cached messages if load fails.
                        }
                        const existingMessages = storage.getState().sessionMessages?.[newSessionId]?.messages ?? [];
                        if (existingMessages.some(m => m.kind === 'user-text')) {
                            alreadyAccepted = true;
                        }
                    }

                    if (!alreadyAccepted) {
                        // SideChatDraftView has no composer reference picker: send quoted annotations
                        // (and any literal `<paws-context>` pasted text) via literalAnnotationPrefix so
                        // private conversation references can never be resolved from quotes (R2-P0-4).
                        const stageHasLiteralQuotes = annotated.annotations.length > 0 || frozenText.includes('<paws-context');
                        try {
                            await stageSessionMessage(
                                newSessionId,
                                stageHasLiteralQuotes ? '' : frozenText,
                                undefined,
                                'queue',
                                annotated.annotations.length > 0
                                    ? {
                                        submissionId: firstTurnSubmissionId,
                                        draftText: frozenText,
                                        displayText: annotated.displayText,
                                        annotations: annotated.annotations,
                                        annotationReview: annotated.annotationReview,
                                        literalAnnotationPrefix: annotated.text,
                                    }
                                    : stageHasLiteralQuotes
                                        ? {
                                            submissionId: firstTurnSubmissionId,
                                            draftText: frozenText,
                                            displayText: frozenText,
                                            literalAnnotationPrefix: frozenText,
                                        }
                                        : {
                                            submissionId: firstTurnSubmissionId,
                                        },
                            );
                        } catch {
                            // Never retire/promote the draft if staging fails (R2-P1-3): keep pendingTargetSessionId,
                            // pendingTargetAttached=true, draftText, and draftKey annotations intact for an idempotent retry.
                            updateDraft(parentRootSessionId, liveTab.id, {
                                materializing: false,
                                pendingTargetSessionId: newSessionId,
                                pendingTargetAttached: true,
                                error: t('common.retry'),
                            });
                            return;
                        }
                        updateDraft(parentRootSessionId, liveTab.id, { firstTurnAccepted: true });
                    }

                    // Cleanup runs strictly AFTER queue acceptance; a cleanup failure must never restore already-accepted work!
                    try {
                        annotated.commit();
                    } catch {
                        // Submitted revisions are already retired in memory by clearSubmitted; do not re-restore.
                    }

                    const nextTabId = promoteDraftToSession(parentRootSessionId, liveTab.id, newSessionId, derivedTitle, frozenAgent);
                    rebindTransferredTarget(parentRootSessionId, liveTab.draftKey, newSessionId, nextTabId, newSessionId, derivedTitle);
                } finally {
                    materializingRef.current = false;
                }
            });
        } catch (error) {
            updateDraft(parentRootSessionId, tab.id, {
                materializing: false,
                error: error instanceof Error && error.message ? error.message : t('sideChat.startFailed'),
            });
        } finally {
            sendQueuedRef.current = false;
            materializingRef.current = false;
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
                outline: dragOver ? `2px dashed ${c.accent}` : activeDrag && !tab.materializing ? `1px dashed ${c.divider}` : 'none',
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
                    {tab.materializing
                        ? t('sideChat.startingSideChat')
                        : codexProfileUnresolved
                            ? t('sideChat.codexAccountLoading')
                            : t('sideChat.emptyHint')}
                </div>
                {activeDrag && !tab.materializing && (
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
                                    disabled={tab.materializing}
                                    data-testid="sidechat-draft-return-annotation"
                                    aria-label={t('sideChat.returnAnnotation')}
                                    title={t('sideChat.returnAnnotation')}
                                    onClick={() => { void handleReturnAnnotation(item.id); }}
                                    style={{
                                        border: 0,
                                        background: 'transparent',
                                        color: c.textSecondary,
                                        opacity: tab.materializing ? 0.4 : 1,
                                        cursor: tab.materializing ? 'default' : 'pointer',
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

            {needsPermissionPolicy && (
                <div
                    role="alert"
                    data-testid="sidechat-permission-policy-picker"
                    style={{
                        borderRadius: 10,
                        border: `1px solid ${c.accent}`,
                        background: c.surfaceSelected,
                        padding: '8px 10px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                        fontSize: 12,
                        color: c.text,
                    }}
                >
                    <div>{t('sideChat.permissionPolicyRequired')}</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        <button
                            type="button"
                            data-testid="sidechat-permission-choice-confirm"
                            onClick={() => updateDraft(parentRootSessionId, tab.id, { targetPermissionMode: 'default', error: null })}
                            style={{
                                border: 0,
                                borderRadius: 8,
                                padding: '5px 10px',
                                background: c.button.primary.background,
                                color: c.button.primary.tint,
                                font: 'inherit',
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: 'pointer',
                            }}
                        >
                            {t('sideChat.useConfirmPolicy')}
                        </button>
                        {!launchLocked && (
                            <button
                                type="button"
                                data-testid="sidechat-permission-choice-codex"
                                onClick={() => updateDraft(parentRootSessionId, tab.id, {
                                    agent: 'codex',
                                    modelMode: null,
                                    effortLevel: null,
                                    magpieModel: null,
                                    expectedCodexAccountProfileId: liveCodexProfile,
                                    targetPermissionMode: undefined,
                                    error: null,
                                })}
                                style={{
                                    border: `1px solid ${c.divider}`,
                                    borderRadius: 8,
                                    padding: '5px 10px',
                                    background: c.surfaceHigh,
                                    color: c.text,
                                    font: 'inherit',
                                    fontSize: 12,
                                    cursor: 'pointer',
                                }}
                            >
                                Codex (read-only)
                            </button>
                        )}
                    </div>
                </div>
            )}

            {isRestrictivePermissionMode(sourceEffectivePermission) && tab.targetPermissionMode === 'default' && (
                <div data-testid="sidechat-permission-policy-badge" style={{ fontSize: 11, color: c.textSecondary }}>
                    {t('sideChat.permissionPolicySelected')}
                </div>
            )}

            {(tab.error || (!tab.materializing && (Boolean(tab.pendingTargetSessionId) || tab.spawnOutcomeUnknown))) && (
                <div
                    role="alert"
                    data-testid="sidechat-draft-error"
                    style={{ fontSize: 12, color: tab.error ? c.textDestructive : c.textSecondary, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
                >
                    <span style={{ flex: 1, minWidth: 160 }}>{tab.error || t('sideChat.resetLaunch')}</span>
                    {!tab.materializing && (Boolean(tab.pendingTargetSessionId) || tab.spawnOutcomeUnknown) && (
                        <button
                            type="button"
                            data-testid="sidechat-draft-reset-launch"
                            onClick={() => resetDraftLaunch(parentRootSessionId, tab.id)}
                            style={{
                                border: `1px solid ${c.divider}`,
                                borderRadius: 8,
                                padding: '3px 8px',
                                background: c.surfaceHigh,
                                color: c.text,
                                font: 'inherit',
                                fontSize: 11,
                                cursor: 'pointer',
                            }}
                        >
                            {t('sideChat.resetLaunch')}
                        </button>
                    )}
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
                    onChange={event => updateDraft(parentRootSessionId, tab.id, { draftText: event.target.value })}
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
                        magpieModel={tab.magpieModel}
                        disabled={launchLocked}
                        onCodexAccountStateChange={setLiveCodexProfile}
                        onChange={patch => {
                            if (launchLocked) return;
                            updateDraft(parentRootSessionId, tab.id, {
                                ...patch,
                                ...(patch.agent !== tab.agent ? { targetPermissionMode: undefined } : {}),
                            });
                        }}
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
    parentRootSessionId,
    tab,
    liveSession,
    renderEmbeddedSession,
    onTransferAnnotationsToTarget,
    onCloseTab,
}: {
    parentRootSessionId: string;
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
    const [summarizing, setSummarizing] = React.useState(false);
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

    const allSessions = useAllSessions();
    // Resolve the verified active execution ID for switched side chats while keeping
    // stable logical root `tab.sessionId` for tab identity and lifecycle actions (R2-P1-8).
    const resolvedExecutionId = React.useMemo(() => {
        const sessions = storage.getState().sessions;
        if (!sessions[tab.sessionId]) return tab.sessionId;
        return resolveConversationSessionId(sessions, tab.sessionId);
    }, [allSessions, tab.sessionId]);

    React.useEffect(() => {
        const el = dropRef.current;
        if (!el || !resolvedExecutionId) return;
        return registerAnnotationDropTarget({
            element: el,
            targetKey: resolvedExecutionId,
            onDragEnter: () => setDragOver(true),
            onDragLeave: () => setDragOver(false),
            onDrop: (payload) => {
                setDragOver(false);
                void onTransferRef.current(payload.sourceSessionId, payload.annotationIds, {
                    tabId: tab.id,
                    targetKey: resolvedExecutionId,
                    targetTitle: sessionTitle,
                    targetSessionId: tab.sessionId,
                });
            },
        });
    }, [resolvedExecutionId, sessionTitle, tab.id, tab.sessionId]);

    const handleBringSummaryBack = React.useCallback(async () => {
        if (summarizing) return;
        setSummarizing(true);
        try {
            const sessionsSnapshot = storage.getState().sessions;
            const activeExecId = sessionsSnapshot[tab.sessionId]
                ? resolveConversationSessionId(sessionsSnapshot, tab.sessionId)
                : tab.sessionId;
            if (!activeExecId) {
                setNotice(t('sideChat.loadingLatestFailed'));
                return;
            }
            let msgState = storage.getState().sessionMessages[activeExecId];
            // Never silently summarize a stale older history page: load the verified latest window on active execution first.
            if (!msgState?.isLoaded || msgState.hasMoreNewer || msgState.isAtLatest === false) {
                try {
                    if (msgState?.hasMoreNewer || msgState?.isAtLatest === false) {
                        await sync.jumpToLatestMessages?.(activeExecId);
                    } else {
                        await sync.ensureMessagesLoaded?.(activeExecId);
                    }
                } catch {
                    setNotice(t('sideChat.loadingLatestFailed'));
                    return;
                }
                msgState = storage.getState().sessionMessages[activeExecId];
                if (!msgState?.isLoaded || msgState.hasMoreNewer || msgState.isAtLatest === false) {
                    setNotice(t('sideChat.loadingLatestFailed'));
                    return;
                }
            }
            // Merge messages across the verified side-chat execution chain (newest execution + earlier loaded segments).
            const chain = sessionsSnapshot[tab.sessionId]
                ? (getConversationSessionChain(sessionsSnapshot, tab.sessionId) ?? [activeExecId])
                : [activeExecId];
            const allMessagesById = new Map<string, Message>();
            for (const segmentId of [...chain].reverse()) {
                const segmentMessages = storage.getState().sessionMessages[segmentId]?.messages ?? [];
                for (const message of segmentMessages) {
                    allMessagesById.set(message.id, message);
                }
            }
            const messages = [...allMessagesById.values()];
            const variants = buildSideChatSummaryVariants(messages);
            if (!variants) {
                setNotice(t('sideChat.noMessagesToSummarize'));
                return;
            }
            bringBackDraftStore.add(parentRootSessionId, {
                sourceSessionId: tab.sessionId,
                sourceTitle: t('sideChat.bringBackSummaryTitle', { title: sessionTitle }),
                sourceAgentLabel: agentLabel,
                kind: 'summary',
                variants,
            });
            setAddedFeedback(true);
        } finally {
            setSummarizing(false);
        }
    }, [agentLabel, parentRootSessionId, sessionTitle, summarizing, tab.sessionId]);

    const handleBringSingleMessage = React.useCallback((message: AgentTextMessage) => {
        const variants = buildSingleReplyVariants(message.text);
        if (!variants) return;
        bringBackDraftStore.add(parentRootSessionId, {
            sourceSessionId: tab.sessionId,
            sourceTitle: t('sideChat.bringBackSingleTitle', { title: sessionTitle }),
            sourceAgentLabel: agentLabel,
            kind: 'single-reply',
            variants,
        });
        setAddedFeedback(true);
    }, [agentLabel, parentRootSessionId, sessionTitle, tab.sessionId]);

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
            const sessionsSnapshot = storage.getState().sessions;
            const chainIds = sessionsSnapshot[tab.sessionId]
                ? (getConversationSessionChain(sessionsSnapshot, tab.sessionId) ?? [])
                : [];
            await archiveSideChatSession(tab.sessionId);
            // Clear moved annotation badges across root, active execution, and every verified chain member (R3-P2-4).
            const clearedTargets = new Set<string>([tab.sessionId, ...chainIds]);
            if (resolvedExecutionId) clearedTargets.add(resolvedExecutionId);
            for (const targetId of clearedTargets) {
                clearTransferredForTarget(parentRootSessionId, targetId);
            }
            onCloseTab();
        } catch {
            setNotice(t('common.error'));
            setArchiving(false);
        }
    }, [archiving, onCloseTab, parentRootSessionId, resolvedExecutionId, tab.sessionId]);

    const contextValue = React.useMemo(() => ({
        parentSessionId: parentRootSessionId,
        sideSessionId: tab.sessionId,
        sideChatTitle: sessionTitle,
        sideChatAgentLabel: agentLabel,
        onBringSingleMessage: handleBringSingleMessage,
    }), [agentLabel, handleBringSingleMessage, parentRootSessionId, sessionTitle, tab.sessionId]);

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
                    disabled={summarizing}
                    data-testid="sidechat-add-to-conversation"
                    onClick={() => { void handleBringSummaryBack(); }}
                    style={{
                        border: `1px solid ${addedFeedback ? c.accent : c.divider}`,
                        background: addedFeedback ? c.surfaceSelected : c.surfaceHigh,
                        color: addedFeedback ? c.accent : c.text,
                        borderRadius: 8,
                        padding: '4px 9px',
                        font: 'inherit',
                        fontSize: 11,
                        fontWeight: 500,
                        cursor: summarizing ? 'default' : 'pointer',
                        opacity: summarizing ? 0.65 : 1,
                        flexShrink: 0,
                    }}
                >
                    {summarizing
                        ? t('sideChat.addingSummary')
                        : addedFeedback
                            ? `✓ ${t('sideChat.addToConversation')}`
                            : t('sideChat.addToConversation')}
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
    parentRootSessionId,
    parentExecutionSessionId,
    parentConversationSessionIds,
    parentSession,
    active,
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
        return listSessionSideChats(record, parentRootSessionId, parentConversationSessionIds);
    }, [allSessions, parentConversationSessionIds, parentRootSessionId]);

    const workspace = useSideChatWorkspaceStore(state => state.workspaces[parentRootSessionId]);
    const syncPersistedSideChats = useSideChatWorkspaceStore(state => state.syncPersistedSideChats);
    const openLauncher = useSideChatWorkspaceStore(state => state.openLauncher);
    const openNewDraft = useSideChatWorkspaceStore(state => state.openNewDraft);
    const openSessionTab = useSideChatWorkspaceStore(state => state.openSessionTab);
    const openLinkedTab = useSideChatWorkspaceStore(state => state.openLinkedTab);
    const setActiveTab = useSideChatWorkspaceStore(state => state.setActiveTab);
    const updateDraft = useSideChatWorkspaceStore(state => state.updateDraft);
    const closeTab = useSideChatWorkspaceStore(state => state.closeTab);
    const toggleMaximized = useSideChatWorkspaceStore(state => state.toggleMaximized);

    const tabRefs = React.useRef(new Map<string, HTMLButtonElement | null>());
    const launcherPrimaryRef = React.useRef<HTMLButtonElement | null>(null);
    const pendingFocusRestoreRef = React.useRef(false);
    const reconciledOrphansRef = React.useRef<string | null>(null);

    React.useEffect(() => {
        syncPersistedSideChats(parentRootSessionId, linkedSessions, t('sideChat.openPanel'));
    }, [linkedSessions, parentRootSessionId, syncPersistedSideChats]);

    // Recover any orphaned draft annotations left behind by an unexpected crash/reload without a matching draft tab.
    React.useEffect(() => {
        if (!workspace?.restoredDrafts || reconciledOrphansRef.current === parentRootSessionId) return;
        reconciledOrphansRef.current = parentRootSessionId;
        const ownedDraftKeys = new Set(
            workspace.tabs
                .filter((tab): tab is SideChatDraftTab => tab.kind === 'sidechat-draft')
                .map(tab => tab.draftKey),
        );
        const orphanKeys = listAnnotationStorageSessionIds(`sidechat-draft:${parentRootSessionId}:`)
            .filter(key => !ownedDraftKeys.has(key));
        for (const key of orphanKeys) {
            const items = annotationDraftStore.getSnapshot(key);
            if (items.length > 0) {
                void annotationDraftStore.transferAtomic(
                    key,
                    parentExecutionSessionId,
                    items.map(item => item.id),
                ).catch(() => {});
            }
        }
    }, [parentExecutionSessionId, parentRootSessionId, workspace?.restoredDrafts, workspace?.tabs]);

    const draftDefaults = React.useCallback((): SideChatDraftDefaults => {
        const flavor = resolvePortableForkAgent(parentSession.metadata?.flavor) ?? 'claude';
        const parentMagpie = flavor === 'codex' && parentSession.metadata?.codexMagpieConnection === true
            ? (parentSession.modelMode ?? parentSession.metadata?.currentModelCode ?? null)
            : null;
        return {
            agent: flavor,
            modelMode: parentSession.modelMode ?? parentSession.metadata?.currentModelCode ?? null,
            effortLevel: parentSession.effortLevel ?? parentSession.metadata?.currentThoughtLevelCode ?? null,
            fastMode: parentSession.fastMode ?? false,
            ...(flavor === 'codex'
                ? (parentMagpie
                    ? { magpieModel: parentMagpie, expectedCodexAccountProfileId: null }
                    : { expectedCodexAccountProfileId: parentSession.metadata?.codexAccountProfileId ?? null })
                : {}),
            title: t('sideChat.tabTitle'),
        };
    }, [parentSession]);

    const handleCloseTab = React.useCallback(async (tabId: string, restoreFocus: boolean) => {
        const currentWs = useSideChatWorkspaceStore.getState().workspaces[parentRootSessionId];
        const target = currentWs?.tabs.find(tab => tab.id === tabId);
        if (!target) return;

        if (target.kind === 'sidechat-draft') {
            if (target.materializing) return;
            await runDraftExclusive(target.draftKey, async () => {
                const latestWs = useSideChatWorkspaceStore.getState().workspaces[parentRootSessionId];
                const latestTarget = latestWs?.tabs.find(
                    (tab): tab is SideChatDraftTab => tab.id === tabId && tab.kind === 'sidechat-draft',
                );
                if (!latestTarget || latestTarget.materializing) return;
                const unsent = annotationDraftStore.getSnapshot(latestTarget.draftKey);
                if (unsent.length > 0) {
                    try {
                        await annotationDraftStore.transferAtomic(
                            latestTarget.draftKey,
                            parentExecutionSessionId,
                            unsent.map(item => item.id),
                        );
                    } catch {
                        // Keep the draft open and accessible if atomic return failed!
                        updateDraft(parentRootSessionId, latestTarget.id, { error: t('sideChat.transferFailed') });
                        return;
                    }
                }
                clearTransferredForTarget(parentRootSessionId, latestTarget.draftKey);
                pendingFocusRestoreRef.current = restoreFocus;
                closeTab(parentRootSessionId, tabId, t('sideChat.openPanel'));
            });
            return;
        }

        pendingFocusRestoreRef.current = restoreFocus;
        closeTab(parentRootSessionId, tabId, t('sideChat.openPanel'));
    }, [closeTab, parentExecutionSessionId, parentRootSessionId, updateDraft]);

    const handleCreateSideChat = React.useCallback(() => {
        openNewDraft(parentRootSessionId, draftDefaults());
    }, [draftDefaults, openNewDraft, parentRootSessionId]);

    const handleDropCreateSideChat = React.useCallback((sourceSessionId: string, annotationIds: readonly string[]) => {
        const created = openNewDraft(parentRootSessionId, draftDefaults());
        void onTransferAnnotationsToTarget(sourceSessionId, annotationIds, {
            tabId: created.id,
            targetKey: created.draftKey,
            targetTitle: created.title,
        });
    }, [draftDefaults, onTransferAnnotationsToTarget, openNewDraft, parentRootSessionId]);

    const tabs: SideChatTab[] = workspace?.tabs ?? [];
    const activeTab = tabs.find(tab => tab.id === workspace?.activeTabId) ?? tabs[0];
    const maximized = workspace?.maximized ?? false;
    const linkedById = React.useMemo(() => new Map(linkedSessions.map(item => [item.id, item])), [linkedSessions]);

    // Restore keyboard focus cleanly to the surviving active tab (or launcher) after closing a tab.
    React.useEffect(() => {
        if (!pendingFocusRestoreRef.current || !activeTab) return;
        pendingFocusRestoreRef.current = false;
        const focusTarget = tabs.length === 1 && activeTab.kind === 'launcher'
            ? (launcherPrimaryRef.current ?? tabRefs.current.get(activeTab.id))
            : tabRefs.current.get(activeTab.id);
        focusTarget?.focus({ preventScroll: true });
    }, [activeTab?.id, activeTab?.kind, tabs.length]);

    const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
        if (tabs.length <= 1) return;
        let nextIndex: number | null = null;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = tabs.length - 1;
        if (nextIndex === null) return;
        event.preventDefault();
        const nextTab = tabs[nextIndex];
        setActiveTab(parentRootSessionId, nextTab.id);
        tabRefs.current.get(nextTab.id)?.focus({ preventScroll: true });
    };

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
                    {tabs.map((tab, index) => {
                        const isActive = tab.id === activeTab?.id;
                        const canClose = (tabs.length > 1 || tab.kind !== 'launcher')
                            && !(tab.kind === 'sidechat-draft' && tab.materializing);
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
                                    ref={el => { tabRefs.current.set(tab.id, el); }}
                                    type="button"
                                    role="tab"
                                    tabIndex={isActive ? 0 : -1}
                                    aria-selected={isActive}
                                    data-testid={`sidechat-tab-${tab.id}`}
                                    onClick={() => setActiveTab(parentRootSessionId, tab.id)}
                                    onKeyDown={event => handleTabKeyDown(event, index)}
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
                                        onClick={event => {
                                            const wasFocused = event.currentTarget === document.activeElement || isActive;
                                            void handleCloseTab(tab.id, wasFocused);
                                        }}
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
                    onClick={() => openLauncher(parentRootSessionId, t('sideChat.openPanel'))}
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
                    onClick={() => toggleMaximized(parentRootSessionId)}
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
                    parentRootSessionId={parentRootSessionId}
                    active={active}
                    canShowFilePanel={canShowFilePanel}
                    linkedCount={linkedSessions.length}
                    primaryButtonRef={launcherPrimaryRef}
                    onCreateSideChat={handleCreateSideChat}
                    onOpenFiles={onOpenFiles}
                    onOpenCapabilities={onOpenCapabilities}
                    onOpenLinked={() => openLinkedTab(parentRootSessionId, t('sideChat.linkedItems'))}
                    onDropCreateSideChat={handleDropCreateSideChat}
                />
            )}

            {activeTab?.kind === 'sidechat-draft' && (
                <SideChatDraftView
                    key={activeTab.id}
                    parentRootSessionId={parentRootSessionId}
                    parentExecutionSessionId={parentExecutionSessionId}
                    parentConversationSessionIds={parentConversationSessionIds}
                    parentSession={parentSession}
                    tab={activeTab}
                    onTransferAnnotationsToTarget={onTransferAnnotationsToTarget}
                />
            )}

            {activeTab?.kind === 'sidechat-session' && (
                <SideChatLiveSessionView
                    key={activeTab.sessionId}
                    parentRootSessionId={parentRootSessionId}
                    tab={activeTab}
                    liveSession={linkedById.get(activeTab.sessionId)}
                    renderEmbeddedSession={renderEmbeddedSession}
                    onTransferAnnotationsToTarget={onTransferAnnotationsToTarget}
                    onCloseTab={() => { void handleCloseTab(activeTab.id, true); }}
                />
            )}

            {activeTab?.kind === 'linked' && (
                <SideChatLinkedView
                    linkedSessions={linkedSessions}
                    onSelectSession={session => openSessionTab(parentRootSessionId, session)}
                    onCreateNew={handleCreateSideChat}
                />
            )}
        </div>
    );
}
