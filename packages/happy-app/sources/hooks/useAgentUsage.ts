import * as React from 'react';
import { apiSocket } from '@/sync/apiSocket';
import { storage, useAllMachines, useLocalSettingMutable } from '@/sync/storage';
import { useCodexAccounts } from '@/hooks/useCodexAccounts';
import {
    buildUnifiedProviders,
    parseAgentUsageSnapshot,
    type AgentUsageProviderId,
    type AgentUsageSnapshot,
    type UnifiedProviderUsage,
    type UsagePercentageDisplay,
    type UsageRosterMode,
} from '@/components/usage/agentUsageModel';

const AGENT_USAGE_REFRESH_RPC_TIMEOUT_MS = 40_000;

export interface AgentUsageController {
    machines: ReturnType<typeof useAllMachines>;
    selectedMachine: ReturnType<typeof useAllMachines>[number] | undefined;
    selectedMachineId: string | null;
    setSelectedMachineId: (machineId: string) => void;
    providers: UnifiedProviderUsage[];
    codexAccounts: ReturnType<typeof useCodexAccounts>;
    activeCodexProfileId: string | null;
    setSelectedCodexProfileId: (profileId: string | null) => void;
    percentageDisplay: UsagePercentageDisplay;
    togglePercentageDisplay: () => void;
    rosterMode: UsageRosterMode;
    setRosterMode: (mode: UsageRosterMode) => void;
    isRefreshingAll: boolean;
    isProviderRefreshing: (provider: AgentUsageProviderId) => boolean;
    isCodexProfileRefreshing: (profileId: string) => boolean;
    refreshAll: () => Promise<void>;
    refreshProvider: (provider: AgentUsageProviderId) => Promise<void>;
    refreshCodexProfile: (profileId: string) => Promise<void>;
    now: number;
}

export function useAgentUsage(options?: { sessionId?: string }): AgentUsageController {
    const machines = useAllMachines({ includeOffline: true });
    const codexAccounts = useCodexAccounts();
    const [percentageDisplay, setPercentageDisplay] = useLocalSettingMutable('usagePercentageDisplay');
    const [rosterMode, setRosterMode] = useLocalSettingMutable('usageRosterMode');
    const [manualMachineId, setManualMachineId] = React.useState<string | null>(null);
    const [selectedCodexProfileId, setSelectedCodexProfileId] = React.useState<string | null>(null);
    const [liveSnapshotsByMachine, setLiveSnapshotsByMachine] = React.useState<Record<string, AgentUsageSnapshot>>({});
    const [refreshingProviders, setRefreshingProviders] = React.useState<Record<string, boolean>>({});
    const [refreshingProfiles, setRefreshingProfiles] = React.useState<Record<string, boolean>>({});
    const [isRefreshingAll, setIsRefreshingAll] = React.useState(false);
    const [now, setNow] = React.useState(() => Date.now());

    // Keep relative countdowns & "Updated Xm ago" captions fresh every 60s.
    React.useEffect(() => {
        const interval = setInterval(() => setNow(Date.now()), 60_000);
        return () => clearInterval(interval);
    }, []);

    const currentSessionMachineId = storage((state) => {
        const currentSessionId = options?.sessionId || state.currentViewingSessionId;
        return currentSessionId ? state.sessions[currentSessionId]?.metadata?.machineId || null : null;
    });
    const currentSessionCodexProfileId = storage((state) => {
        const currentSessionId = options?.sessionId || state.currentViewingSessionId;
        return currentSessionId ? state.sessions[currentSessionId]?.metadata?.codexAccountProfileId || null : null;
    });

    const selectedMachine = React.useMemo(() => {
        if (manualMachineId) {
            const manual = machines.find((machine) => machine.id === manualMachineId);
            if (manual) return manual;
        }
        if (currentSessionMachineId) {
            const fromSession = machines.find((machine) => machine.id === currentSessionMachineId);
            if (fromSession) return fromSession;
        }
        const online = machines.filter((machine) => machine.active);
        if (online.length > 0) return online[0];
        return machines[0];
    }, [manualMachineId, currentSessionMachineId, machines]);

    const selectedMachineId = selectedMachine?.id ?? null;

    // Validate selected Codex profile still exists.
    React.useEffect(() => {
        if (
            selectedCodexProfileId
            && !codexAccounts.profiles.some((profile) => profile.id === selectedCodexProfileId)
        ) {
            setSelectedCodexProfileId(null);
        }
    }, [codexAccounts.profiles, selectedCodexProfileId]);

    const preferredCodexProfileId = currentSessionCodexProfileId
        || codexAccounts.bindings.find((binding) => binding.machineId === selectedMachineId)?.profileId
        || null;
    const suggestedCodexProfileId = codexAccounts.profiles.some((profile) => profile.id === preferredCodexProfileId)
        ? preferredCodexProfileId
        : codexAccounts.profiles[0]?.id ?? null;
    const activeCodexProfileId = selectedCodexProfileId || suggestedCodexProfileId;

    const daemonSnapshot = React.useMemo(
        () => parseAgentUsageSnapshot(selectedMachine?.daemonState),
        [selectedMachine?.daemonState],
    );
    const liveOverride = selectedMachineId ? liveSnapshotsByMachine[selectedMachineId] ?? null : null;
    const effectiveSnapshot = React.useMemo(() => {
        if (!daemonSnapshot) return liveOverride;
        if (!liveOverride) return daemonSnapshot;
        return liveOverride.scannedAt >= daemonSnapshot.scannedAt ? liveOverride : daemonSnapshot;
    }, [daemonSnapshot, liveOverride]);

    const providers = React.useMemo(
        () => buildUnifiedProviders({
            machine: selectedMachine,
            machines,
            snapshot: effectiveSnapshot,
            codexProfiles: codexAccounts.profiles,
            codexBindings: codexAccounts.bindings,
            activeCodexProfileId,
            now,
        }),
        [
            selectedMachine,
            machines,
            effectiveSnapshot,
            codexAccounts.profiles,
            codexAccounts.bindings,
            activeCodexProfileId,
            now,
        ],
    );

    const togglePercentageDisplay = React.useCallback(() => {
        setPercentageDisplay(percentageDisplay === 'used' ? 'remaining' : 'used');
    }, [percentageDisplay, setPercentageDisplay]);

    const applyRpcSnapshot = React.useCallback((machineId: string, raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const parsed = parseAgentUsageSnapshot({ agentUsage: (raw as { agentUsage?: unknown }).agentUsage });
        if (parsed) {
            setLiveSnapshotsByMachine((previous) => ({ ...previous, [machineId]: parsed }));
            setNow(Date.now());
        }
    }, []);

    const refreshCodexProfile = React.useCallback(async (profileId: string) => {
        const boundMachine = machines.find((machine) => (
            machine.active !== false
            && codexAccounts.bindings.some((binding) => binding.machineId === machine.id && binding.profileId === profileId)
        ));
        if (!boundMachine) return;
        setRefreshingProfiles((prev) => ({ ...prev, [profileId]: true }));
        try {
            await codexAccounts.refresh(profileId, boundMachine.id);
            setNow(Date.now());
        } finally {
            setRefreshingProfiles((prev) => ({ ...prev, [profileId]: false }));
        }
    }, [codexAccounts, machines]);

    const refreshProvider = React.useCallback(async (provider: AgentUsageProviderId) => {
        if (!selectedMachineId || selectedMachine?.active === false) return;
        setRefreshingProviders((prev) => ({ ...prev, [provider]: true }));
        try {
            if (provider === 'codex') {
                const boundProfileId = codexAccounts.bindings.find((b) => b.machineId === selectedMachineId)?.profileId;
                const boundProfile = boundProfileId
                    ? codexAccounts.profiles.find((p) => p.id === boundProfileId && p.status === 'available')
                    : undefined;
                if (boundProfile) {
                    await codexAccounts.refresh(boundProfile.id, selectedMachineId);
                }
            }
            const response = await apiSocket.machineRPC<
                { type: 'success'; agentUsage?: unknown },
                { providers: AgentUsageProviderId[]; force: boolean }
            >(
                selectedMachineId,
                'refresh-agent-usage',
                { providers: [provider], force: true },
                { timeoutMs: AGENT_USAGE_REFRESH_RPC_TIMEOUT_MS },
            ).catch(() => null);
            if (response) applyRpcSnapshot(selectedMachineId, response);
        } finally {
            setRefreshingProviders((prev) => ({ ...prev, [provider]: false }));
        }
    }, [applyRpcSnapshot, codexAccounts, selectedMachine?.active, selectedMachineId]);

    const refreshAll = React.useCallback(async () => {
        if (!selectedMachineId || selectedMachine?.active === false) return;
        setIsRefreshingAll(true);
        try {
            const boundProfileId = codexAccounts.bindings.find((b) => b.machineId === selectedMachineId)?.profileId;
            const boundProfile = boundProfileId
                ? codexAccounts.profiles.find((p) => p.id === boundProfileId && p.status === 'available')
                : undefined;
            const tasks: Promise<unknown>[] = [
                apiSocket.machineRPC<
                    { type: 'success'; agentUsage?: unknown },
                    { force: boolean }
                >(
                    selectedMachineId,
                    'refresh-agent-usage',
                    { force: true },
                    { timeoutMs: AGENT_USAGE_REFRESH_RPC_TIMEOUT_MS },
                ).then((response) => applyRpcSnapshot(selectedMachineId, response)).catch(() => undefined),
            ];
            if (boundProfile) {
                tasks.push(codexAccounts.refresh(boundProfile.id, selectedMachineId).catch(() => false));
            }
            await Promise.allSettled(tasks);
            setNow(Date.now());
        } finally {
            setIsRefreshingAll(false);
        }
    }, [applyRpcSnapshot, codexAccounts, selectedMachine?.active, selectedMachineId]);

    return {
        machines,
        selectedMachine,
        selectedMachineId,
        setSelectedMachineId: setManualMachineId,
        providers,
        codexAccounts,
        activeCodexProfileId,
        setSelectedCodexProfileId,
        percentageDisplay,
        togglePercentageDisplay,
        rosterMode,
        setRosterMode,
        isRefreshingAll,
        isProviderRefreshing: (provider) => Boolean(refreshingProviders[provider] || isRefreshingAll),
        isCodexProfileRefreshing: (profileId) => Boolean(refreshingProfiles[profileId] || codexAccounts.busy),
        refreshAll,
        refreshProvider,
        refreshCodexProfile,
        now,
    };
}
