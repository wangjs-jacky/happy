import * as React from 'react';
import { t } from '@/text';
import { useAllSessions, useMachine, useSetting } from '@/sync/storage';
import type { Metadata, Session } from '@/sync/storageTypes';
import { resolvePortableForkAgent, type PortableForkAgent } from '@/sync/portableForkRuntime';
import { enabledCodingAgents } from '@/utils/codingAgentSelection';
import { getLatestSessionModelMetadata } from '@/utils/newSessionModelMetadata';
import { resolveNewSessionModeSelection } from '@/utils/newSessionModeSelection';
import { getEffortLevelsForModel, getSuggestedModelModes, type ModeOption } from '@/components/modelModeOptions';
import { isMachineOnline } from '@/utils/machineUtils';
import { supportsCodexFast } from '@/utils/codexFast';
import { useCodexAccounts } from '@/hooks/useCodexAccounts';
import { useClaudeModelCatalog } from '@/hooks/useClaudeModelCatalog';
import { useAntigravityModelCatalog } from '@/hooks/useAntigravityModelCatalog';
import { useMagpieModelCatalog } from '@/hooks/useMagpieModelCatalog';
import type { SessionComposerModeSelectorConfig } from '@/components/SessionComposerModeSelector';

export const SIDE_CHAT_AGENT_DISPLAY_LABELS: Record<PortableForkAgent, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude Code',
    opencode: 'OpenCode',
    gemini: 'Gemini',
};

const SELECTABLE_SIDE_CHAT_AGENTS: Array<{ key: PortableForkAgent; label: string }> = [
    { key: 'antigravity', label: 'Antigravity' },
    { key: 'codex', label: 'Codex' },
    { key: 'claude', label: 'Claude Code' },
    { key: 'opencode', label: 'OpenCode' },
];

export type SideChatDraftSelectionPatch = {
    agent: PortableForkAgent;
    modelMode: string | null;
    effortLevel: string | null;
    fastMode: boolean;
    expectedCodexAccountProfileId?: string | null;
    magpieModel?: string | null;
    targetPermissionMode?: string | null;
};

/**
 * Builds Paws's real `SessionComposerModeSelectorConfig` for an unmaterialized
 * side-chat draft so the draft composer reuses the exact same model, effort,
 * fast-mode, Magpie, and coding-agent switcher UI as the main session.
 */
export function useSideChatDraftModeSelector({
    parentSession,
    draftId,
    agent,
    modelMode,
    effortLevel,
    fastMode,
    expectedCodexAccountProfileId,
    magpieModel,
    launchLocked,
    onChange,
}: {
    parentSession: Session;
    draftId: string;
    agent: PortableForkAgent;
    modelMode: string | null;
    effortLevel: string | null;
    fastMode: boolean;
    expectedCodexAccountProfileId?: string | null;
    magpieModel?: string | null;
    launchLocked: boolean;
    onChange: (patch: SideChatDraftSelectionPatch) => void;
}): {
    modeSelector: SessionComposerModeSelectorConfig;
    liveCodexProfile: string | null | undefined;
    codexProfileUnresolved: boolean;
    machineOnline: boolean;
} {
    const machineId = parentSession.metadata?.machineId ?? null;
    const directory = parentSession.metadata?.path ?? null;
    const machine = useMachine(machineId ?? '');
    const online = Boolean(machine && isMachineOnline(machine));
    const configured = useSetting('codingAgentMachines');
    const defaults = useSetting('agentDefaultOverrides');
    const sessions = useAllSessions();
    const accounts = useCodexAccounts();
    const accountProfile: string | null | undefined = accounts.loading || accounts.error
        ? undefined
        : accounts.bindings.find(b => b.machineId === machineId)?.profileId ?? null;
    const parentAgent = resolvePortableForkAgent(parentSession.metadata?.flavor) ?? 'claude';
    const useMagpie = agent === 'codex' && Boolean(magpieModel);

    const agentChoices = React.useMemo(() => {
        const selectable = enabledCodingAgents(
            SELECTABLE_SIDE_CHAT_AGENTS,
            machineId,
            configured,
            machine?.metadata?.cliAvailability,
        );
        const byKey = new Map<PortableForkAgent, { key: PortableForkAgent; label: string }>();
        for (const item of selectable) {
            byKey.set(item.key as PortableForkAgent, { key: item.key as PortableForkAgent, label: item.label });
        }
        if (!byKey.has(parentAgent)) {
            byKey.set(parentAgent, { key: parentAgent, label: SIDE_CHAT_AGENT_DISPLAY_LABELS[parentAgent] });
        }
        if (!byKey.has(agent)) {
            byKey.set(agent, { key: agent, label: SIDE_CHAT_AGENT_DISPLAY_LABELS[agent] });
        }
        return [
            ...SELECTABLE_SIDE_CHAT_AGENTS,
            ...(byKey.has('gemini') ? [{ key: 'gemini' as const, label: SIDE_CHAT_AGENT_DISPLAY_LABELS.gemini }] : []),
        ].filter(item => byKey.has(item.key));
    }, [agent, configured, machine?.metadata?.cliAvailability, machineId, parentAgent]);

    const discoverMagpie = agent === 'codex' && online && Boolean(machine?.metadata?.magpieModelCatalog);
    const magpie = useMagpieModelCatalog(machineId, directory, discoverMagpie);
    const magpieMetadata: Metadata | null = magpie.catalog
        ? { path: directory ?? '', host: '', flavor: 'codex', ...magpie.catalog }
        : null;
    const magpieModels = React.useMemo(
        () => (magpieMetadata ? getSuggestedModelModes('codex', magpieMetadata, t) : []),
        [magpieMetadata],
    );

    const claude = useClaudeModelCatalog({ machineId, directory, enabled: agent === 'claude' && online });
    const antigravity = useAntigravityModelCatalog({ machineId, directory, enabled: agent === 'antigravity' && online });

    const latestMetadata = React.useMemo(() => {
        if (agent === parentAgent && parentSession.metadata?.models?.length) {
            // Only reuse parent Codex catalog when connection & profile still match the live machine binding (R1-P1-5).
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
    }, [accountProfile, agent, machineId, parentAgent, parentSession.metadata, sessions]);

    const modelMetadata: Metadata | null = React.useMemo(() => {
        if (useMagpie) return magpieMetadata;
        if (agent === 'antigravity' && antigravity.catalog) {
            return {
                host: latestMetadata?.host ?? '',
                path: directory ?? '',
                flavor: 'antigravity',
                ...antigravity.catalog,
                modelsUpdatedAt: antigravity.catalog.observedAt,
            };
        }
        if (agent === 'claude' && claude.catalog) {
            return {
                ...latestMetadata,
                host: latestMetadata?.host ?? '',
                path: directory ?? '',
                flavor: 'claude',
                models: claude.catalog.models,
                modelsUpdatedAt: claude.catalog.observedAt,
            };
        }
        return latestMetadata;
    }, [agent, antigravity.catalog, claude.catalog, directory, latestMetadata, magpieMetadata, useMagpie]);

    const nativeModels = React.useMemo<ModeOption[]>(() => {
        if (agent === 'antigravity' && antigravity.catalog?.models.length === 0) return [];
        if (agent === 'codex' && (accountProfile === undefined || !latestMetadata?.models?.length)) {
            return [{ key: 'default', name: t('agentInput.model.cliAutomatic'), description: null }];
        }
        const suggested = getSuggestedModelModes(agent, useMagpie ? latestMetadata : modelMetadata, t);
        return suggested.length > 0
            ? suggested
            : [{ key: 'default', name: t('agentInput.model.cliAutomatic'), description: null }];
    }, [accountProfile, agent, antigravity.catalog?.models.length, latestMetadata, modelMetadata, useMagpie]);

    const magpieRoutes = React.useMemo<ModeOption[]>(
        () => (agent === 'codex'
            ? magpieModels.map(model => ({ ...model, key: `magpie::${model.key}`, connectionLabel: 'Magpie' }))
            : []),
        [agent, magpieModels],
    );

    const activeModels = useMagpie ? magpieModels : nativeModels;
    const selection = React.useMemo(() => resolveNewSessionModeSelection({
        agent,
        permissionMode: undefined,
        modelMode: useMagpie ? magpieModel : modelMode,
        effortLevel,
        agentDefaultOverrides: defaults,
        modelOptions: activeModels,
        effortMetadata: modelMetadata,
    }), [activeModels, agent, defaults, effortLevel, magpieModel, modelMetadata, modelMode, useMagpie]);

    const effortOptions = React.useMemo(
        () => getEffortLevelsForModel(agent, useMagpie ? (magpieModel ?? 'default') : (selection.modelMode ?? 'default'), modelMetadata),
        [agent, magpieModel, modelMetadata, selection.modelMode, useMagpie],
    );

    const options = React.useMemo<ModeOption[]>(() => {
        const sourceModels = nativeModels.map(model => ({
            ...model,
            ...(magpieRoutes.length && agent === 'codex'
                ? { connectionLabel: accountProfile ? 'ChatGPT' : 'Codex' }
                : {}),
        }));
        return [...sourceModels, ...magpieRoutes];
    }, [accountProfile, agent, magpieRoutes, nativeModels]);

    const displayedModel: ModeOption | null = React.useMemo(() => {
        if (useMagpie && magpieModel) {
            const matched = magpieModels.find(model => model.key === magpieModel);
            return { key: `magpie::${magpieModel}`, name: matched?.name ?? magpieModel };
        }
        if (modelMode && modelMode !== 'default') {
            return nativeModels.find(model => model.key === modelMode) ?? { key: modelMode, name: modelMode };
        }
        return nativeModels.find(model => model.key === selection.modelMode)
            ?? nativeModels[0]
            ?? { key: 'default', name: t('agentInput.model.cliAutomatic') };
    }, [magpieModel, magpieModels, modelMode, nativeModels, selection.modelMode, useMagpie]);

    const displayedEffort = React.useMemo(
        () => effortOptions.find(option => option.key === (effortLevel ?? selection.effortLevel)) ?? null,
        [effortLevel, effortOptions, selection.effortLevel],
    );

    const supportsFast = supportsCodexFast(modelMetadata, useMagpie ? (magpieModel ?? 'default') : (modelMode ?? selection.modelMode));
    const codexProfileUnresolved = agent === 'codex'
        && !useMagpie
        && expectedCodexAccountProfileId === undefined
        && accountProfile === undefined;

    const handleSelectAgent = React.useCallback((nextKey: string) => {
        if (launchLocked) return;
        const target = agentChoices.find(choice => choice.key === nextKey);
        if (!target || (target.key === agent && !useMagpie)) return;
        onChange({
            agent: target.key,
            modelMode: null,
            effortLevel: null,
            fastMode: false,
            magpieModel: null,
            targetPermissionMode: undefined,
            expectedCodexAccountProfileId: target.key === 'codex' ? accountProfile : undefined,
        });
    }, [accountProfile, agent, agentChoices, launchLocked, onChange, useMagpie]);

    const handleModelChange = React.useCallback((key: string) => {
        if (launchLocked) return;
        if (key.startsWith('magpie::')) {
            const modelId = key.slice('magpie::'.length);
            if (!magpieModels.some(model => model.key === modelId)) return;
            onChange({
                agent: 'codex',
                modelMode: modelId,
                effortLevel: null,
                fastMode: fastMode && supportsCodexFast(magpieMetadata, modelId),
                magpieModel: modelId,
                expectedCodexAccountProfileId: null,
            });
            return;
        }
        const nextModelMode = key === 'default' ? null : key;
        onChange({
            agent,
            modelMode: nextModelMode,
            effortLevel: null,
            fastMode: false,
            magpieModel: null,
            expectedCodexAccountProfileId: agent === 'codex' ? accountProfile : undefined,
        });
    }, [accountProfile, agent, fastMode, launchLocked, magpieMetadata, magpieModels, onChange]);

    const handleEffortChange = React.useCallback((key: string) => {
        if (launchLocked) return;
        onChange({
            agent,
            modelMode,
            effortLevel: key,
            fastMode,
            magpieModel,
            expectedCodexAccountProfileId: agent === 'codex' ? (useMagpie ? null : accountProfile) : undefined,
        });
    }, [accountProfile, agent, fastMode, launchLocked, magpieModel, modelMode, onChange, useMagpie]);

    const handleFastModeChange = React.useCallback((enabled: boolean) => {
        if (launchLocked) return;
        onChange({
            agent,
            modelMode,
            effortLevel,
            fastMode: enabled,
            magpieModel,
            expectedCodexAccountProfileId: agent === 'codex' ? (useMagpie ? null : accountProfile) : undefined,
        });
    }, [accountProfile, agent, effortLevel, launchLocked, magpieModel, modelMode, onChange, useMagpie]);

    const refreshCurrent = agent === 'claude' ? claude.refresh : agent === 'antigravity' ? antigravity.refresh : undefined;
    const onRefreshModels = React.useMemo(() => {
        if (!discoverMagpie && !refreshCurrent) return undefined;
        return async () => {
            await Promise.all([discoverMagpie ? magpie.refresh() : undefined, refreshCurrent?.()]);
        };
    }, [discoverMagpie, magpie.refresh, refreshCurrent]);

    const modeSelector = React.useMemo<SessionComposerModeSelectorConfig>(() => ({
        ownerScope: `sidechat-draft:${draftId}`,
        refreshScope: `sidechat-draft:${draftId}:${agent}`,
        online: online && !launchLocked,
        unifiedCodex: agent === 'codex',
        preferModelList: options.length > 1,
        model: displayedModel,
        modelOptions: options,
        modelsLoading: agent === 'antigravity' && antigravity.loading,
        modelsError: (agent === 'antigravity' && antigravity.error) || (agent === 'claude' && claude.error),
        effort: displayedEffort,
        effortOptions,
        fastMode: fastMode && supportsFast,
        supportsFast,
        onModelChange: handleModelChange,
        onEffortChange: handleEffortChange,
        onFastModeChange: handleFastModeChange,
        onRefreshModels,
        onOpenModels: agent === 'antigravity' ? antigravity.ensureFresh : undefined,
        agentSwitcher: {
            id: agent,
            current: useMagpie ? 'Magpie' : SIDE_CHAT_AGENT_DISPLAY_LABELS[agent],
            options: launchLocked ? [] : agentChoices,
            onSelect: handleSelectAgent,
        },
    }), [
        agent,
        agentChoices,
        antigravity.ensureFresh,
        antigravity.error,
        antigravity.loading,
        claude.error,
        displayedEffort,
        displayedModel,
        draftId,
        effortOptions,
        fastMode,
        handleEffortChange,
        handleFastModeChange,
        handleModelChange,
        handleSelectAgent,
        launchLocked,
        onRefreshModels,
        online,
        options,
        supportsFast,
        useMagpie,
    ]);

    return {
        modeSelector,
        liveCodexProfile: accountProfile,
        codexProfileUnresolved,
        machineOnline: online,
    };
}
