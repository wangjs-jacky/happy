import type { CodexAccountProfile, CodexMachineBinding } from '@/sync/apiCodexAccounts';
import type { Machine } from '@/sync/storageTypes';
import { t } from '@/text';

export type AgentUsageProviderId = 'codex' | 'antigravity' | 'claude';
export type AgentUsageStatus = 'ok' | 'unauthenticated' | 'unavailable' | 'error';
export type UsagePercentageDisplay = 'used' | 'remaining';
export type UsageRosterMode = 'detailed' | 'compact';
export type UsageHealthTone = 'healthy' | 'warning' | 'critical';

export type AgentUsageErrorCode =
    | 'not-installed'
    | 'not-signed-in'
    | 'api-key-mode'
    | 'rate-limited'
    | 'unsupported-version'
    | 'network'
    | 'probe-failed'
    | 'timeout';

export interface AgentUsageWindow {
    id: string;
    label?: string;
    group?: string;
    windowMinutes: number;
    usedPercent: number;
    resetsAt: number | null;
}

export interface AgentUsageProviderSnapshot {
    provider: AgentUsageProviderId;
    status: AgentUsageStatus;
    planType?: string | null;
    updatedAt: number;
    windows: AgentUsageWindow[];
    accountLabel?: string | null;
    errorCode?: AgentUsageErrorCode | null;
    errorMessage?: string | null;
}

export interface CodexAccountWindowSnapshot {
    profileId: string;
    planType?: string | null;
    updatedAt: number;
    windows: AgentUsageWindow[];
}

export interface AgentUsageSnapshot {
    version: 1;
    scannedAt: number;
    providers: Partial<Record<AgentUsageProviderId, AgentUsageProviderSnapshot>>;
    codexAccountWindows?: Record<string, CodexAccountWindowSnapshot>;
}

export interface CodexAccountUsageEntry {
    profile: CodexAccountProfile;
    planType: string | null;
    windows: AgentUsageWindow[];
    updatedAt: number | null;
    boundMachineNames: string[];
    refreshableMachineId: string | null;
    quotaStale: boolean;
    quotaReset: boolean;
}

export interface UnifiedProviderUsage {
    provider: AgentUsageProviderId;
    displayName: string;
    status: AgentUsageStatus;
    planType: string | null;
    accountLabel: string | null;
    updatedAt: number | null;
    windows: AgentUsageWindow[];
    tightestWindow: AgentUsageWindow | null;
    errorCode: AgentUsageErrorCode | null;
    /** True when the provider CLI is installed on the machine but no reading has arrived yet. */
    awaitingInitialRead: boolean;
    codexAccounts?: CodexAccountUsageEntry[];
}

export const PROVIDER_DISPLAY_NAMES: Record<AgentUsageProviderId, string> = {
    codex: 'Codex',
    antigravity: 'Antigravity',
    claude: 'Claude',
};

export const PROVIDER_ORDER: readonly AgentUsageProviderId[] = ['codex', 'antigravity', 'claude'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampPercent(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.min(100, Math.max(0, Math.round(value)));
}

function parseWindow(raw: unknown): AgentUsageWindow | null {
    if (!isRecord(raw)) return null;
    if (typeof raw.id !== 'string' || !raw.id) return null;
    if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return null;
    const windowMinutes = typeof raw.windowMinutes === 'number' && Number.isFinite(raw.windowMinutes) && raw.windowMinutes >= 0
        ? raw.windowMinutes
        : 0;
    const resetsAt = typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0
        ? raw.resetsAt
        : null;
    return {
        id: raw.id,
        ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
        ...(typeof raw.group === 'string' && raw.group ? { group: raw.group } : {}),
        windowMinutes,
        usedPercent: clampPercent(raw.usedPercent),
        resetsAt,
    };
}

function parseProviderSnapshot(raw: unknown): AgentUsageProviderSnapshot | null {
    if (!isRecord(raw)) return null;
    if (raw.provider !== 'codex' && raw.provider !== 'antigravity' && raw.provider !== 'claude') return null;
    if (raw.status !== 'ok' && raw.status !== 'unauthenticated' && raw.status !== 'unavailable' && raw.status !== 'error') {
        return null;
    }
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
    const windows = Array.isArray(raw.windows)
        ? raw.windows.map(parseWindow).filter((item): item is AgentUsageWindow => item !== null)
        : [];
    return {
        provider: raw.provider,
        status: raw.status,
        planType: typeof raw.planType === 'string' && raw.planType ? raw.planType : null,
        updatedAt,
        windows,
        accountLabel: typeof raw.accountLabel === 'string' && raw.accountLabel ? raw.accountLabel : null,
        errorCode: typeof raw.errorCode === 'string' ? raw.errorCode as AgentUsageErrorCode : null,
        errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : null,
    };
}

export function parseAgentUsageSnapshot(daemonState: unknown): AgentUsageSnapshot | null {
    if (!isRecord(daemonState)) return null;
    const raw = daemonState.agentUsage;
    if (!isRecord(raw) || raw.version !== 1 || typeof raw.scannedAt !== 'number') return null;
    const providersRaw = isRecord(raw.providers) ? raw.providers : {};
    const providers: AgentUsageSnapshot['providers'] = {};
    for (const id of PROVIDER_ORDER) {
        const parsed = parseProviderSnapshot(providersRaw[id]);
        if (parsed) providers[id] = parsed;
    }

    let codexAccountWindows: Record<string, CodexAccountWindowSnapshot> | undefined;
    if (isRecord(raw.codexAccountWindows)) {
        const parsedAccounts: Record<string, CodexAccountWindowSnapshot> = {};
        for (const [profileId, entry] of Object.entries(raw.codexAccountWindows)) {
            if (!isRecord(entry) || typeof entry.updatedAt !== 'number') continue;
            const windows = Array.isArray(entry.windows)
                ? entry.windows.map(parseWindow).filter((item): item is AgentUsageWindow => item !== null)
                : [];
            parsedAccounts[profileId] = {
                profileId,
                planType: typeof entry.planType === 'string' && entry.planType ? entry.planType : null,
                updatedAt: entry.updatedAt,
                windows,
            };
        }
        if (Object.keys(parsedAccounts).length > 0) {
            codexAccountWindows = parsedAccounts;
        }
    }

    return {
        version: 1,
        scannedAt: raw.scannedAt,
        providers,
        ...(codexAccountWindows ? { codexAccountWindows } : {}),
    };
}

export function isWindowExpired(window: AgentUsageWindow, now: number): boolean {
    return window.resetsAt !== null && window.resetsAt <= now;
}

export function getActiveWindows(windows: readonly AgentUsageWindow[], now: number): AgentUsageWindow[] {
    return windows.filter((window) => !isWindowExpired(window, now));
}

export function getTightestWindow(windows: readonly AgentUsageWindow[], now: number): AgentUsageWindow | null {
    const active = getActiveWindows(windows, now);
    if (active.length === 0) return null;
    return [...active].sort((a, b) => {
        if (b.usedPercent !== a.usedPercent) return b.usedPercent - a.usedPercent;
        const resetA = a.resetsAt ?? Number.POSITIVE_INFINITY;
        const resetB = b.resetsAt ?? Number.POSITIVE_INFINITY;
        return resetA - resetB;
    })[0];
}

export function getDisplayPercent(usedPercent: number, display: UsagePercentageDisplay): number {
    const clamped = clampPercent(usedPercent);
    return display === 'used' ? clamped : clampPercent(100 - clamped);
}

export function getHealthTone(usedPercent: number): UsageHealthTone {
    if (usedPercent >= 95) return 'critical';
    if (usedPercent >= 80) return 'warning';
    return 'healthy';
}

export function formatCountdownDuration(resetsAt: number | null, now: number): string | null {
    if (resetsAt === null || !Number.isFinite(resetsAt)) return null;
    const diffMs = resetsAt - now;
    if (diffMs <= 0) return null;
    const totalMinutes = Math.floor(diffMs / 60_000);
    if (totalMinutes < 1) return t('usage.durationSoon');
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) {
        return t('usage.durationDaysHours', { days, hours });
    }
    if (hours > 0) {
        return t('usage.durationHoursMinutes', { hours, minutes });
    }
    return t('usage.durationMinutes', { minutes });
}

export function formatRelativeUpdatedAt(updatedAt: number | null, now: number): string | null {
    if (updatedAt === null || !Number.isFinite(updatedAt)) return null;
    const diffMs = Math.max(0, now - updatedAt);
    const minutes = Math.floor(diffMs / 60_000);
    if (minutes < 1) return t('usage.updatedJustNow');
    if (minutes < 60) return t('usage.updatedMinutesAgo', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('usage.updatedHoursAgo', { count: hours });
    const days = Math.floor(hours / 24);
    return t('usage.updatedDaysAgo', { count: days });
}

export function formatWindowPeriodLabel(window: AgentUsageWindow): string {
    if (window.windowMinutes === 10_080) return t('usage.windowWeekly');
    if (window.windowMinutes === 300) return t('usage.window5h');
    if (window.windowMinutes > 0 && window.windowMinutes % 1440 === 0) {
        return `${window.windowMinutes / 1440}d`;
    }
    if (window.windowMinutes > 0 && window.windowMinutes % 60 === 0) {
        return `${window.windowMinutes / 60}h`;
    }
    return window.id;
}

export function formatWindowDisplayTitle(window: AgentUsageWindow): string {
    const period = formatWindowPeriodLabel(window);
    const prefix = window.group || window.label;
    if (!prefix) return period;
    return `${prefix} · ${period}`;
}

export function formatProviderStatusLabel(provider: UnifiedProviderUsage): string {
    if (provider.awaitingInitialRead) return t('usage.waitingRefresh');
    switch (provider.errorCode) {
        case 'not-signed-in':
            return t('usage.notSignedIn');
        case 'not-installed':
            return t('usage.notInstalled');
        case 'api-key-mode':
            return t('usage.apiKeyMode');
        case 'rate-limited':
            return t('usage.rateLimited');
        case 'unsupported-version':
            return t('usage.unsupportedVersion');
        case 'timeout':
        case 'network':
        case 'probe-failed':
            return t('usage.unavailable');
        default:
            return provider.status === 'unauthenticated'
                ? t('usage.notSignedIn')
                : t('usage.unavailable');
    }
}

export function buildCodexAccountEntries(params: {
    profiles: readonly CodexAccountProfile[];
    bindings: readonly CodexMachineBinding[];
    machines: readonly Machine[];
    codexAccountWindows?: Record<string, CodexAccountWindowSnapshot>;
    now: number;
}): CodexAccountUsageEntry[] {
    const { profiles, bindings, machines, codexAccountWindows, now } = params;
    const machineMap = new Map(machines.map((machine) => [machine.id, machine]));

    return profiles.map((profile) => {
        const daemonEntry = codexAccountWindows?.[profile.id];
        const serverObservedAt = profile.quota.observedAt ? Date.parse(profile.quota.observedAt) : null;
        const serverResetsAt = profile.quota.weeklyResetsAt ? Date.parse(profile.quota.weeklyResetsAt) : null;
        const serverExpired = serverResetsAt !== null && Number.isFinite(serverResetsAt) && serverResetsAt <= now;
        const serverReset = profile.quota.state === 'reset' || serverExpired;
        const serverStale = profile.quota.state === 'stale'
            || (serverObservedAt !== null && Number.isFinite(serverObservedAt) && now - serverObservedAt > 86_400_000);

        const windows: AgentUsageWindow[] = [];
        // Start with active daemon windows (which contain both 5h + weekly when observed).
        const daemonWindows = daemonEntry ? getActiveWindows(daemonEntry.windows, now) : [];
        for (const win of daemonWindows) {
            windows.push(win);
        }

        // Merge authoritative server weekly quota when newer or missing in daemon snapshot.
        const serverHasWeekly = !serverReset
            && typeof profile.quota.remainingPercent === 'number'
            && Number.isFinite(profile.quota.remainingPercent);
        if (serverHasWeekly) {
            const serverWeeklyWindow: AgentUsageWindow = {
                id: 'weekly',
                windowMinutes: 10_080,
                usedPercent: clampPercent(100 - profile.quota.remainingPercent!),
                resetsAt: serverResetsAt !== null && Number.isFinite(serverResetsAt) ? serverResetsAt : null,
            };
            const existingWeeklyIdx = windows.findIndex((win) => win.windowMinutes === 10_080 || win.id === 'weekly');
            const daemonUpdated = daemonEntry?.updatedAt ?? 0;
            if (existingWeeklyIdx === -1) {
                windows.unshift(serverWeeklyWindow);
            } else if (serverObservedAt !== null && serverObservedAt >= daemonUpdated) {
                windows[existingWeeklyIdx] = serverWeeklyWindow;
            }
        }

        // Keep weekly before 5h for stable visual hierarchy.
        windows.sort((a, b) => b.windowMinutes - a.windowMinutes);

        const matchingBindings = bindings.filter((binding) => binding.profileId === profile.id);
        const boundMachineNames: string[] = [];
        let refreshableMachineId: string | null = null;
        for (const binding of matchingBindings) {
            const machine = machineMap.get(binding.machineId);
            const label = machine?.metadata?.displayName || machine?.metadata?.host || binding.machineId;
            boundMachineNames.push(label);
            if (!refreshableMachineId && machine?.active !== false && machine) {
                refreshableMachineId = machine.id;
            }
        }

        const updatedCandidates = [
            daemonEntry?.updatedAt ?? null,
            serverObservedAt !== null && Number.isFinite(serverObservedAt) ? serverObservedAt : null,
        ].filter((value): value is number => value !== null);
        const updatedAt = updatedCandidates.length > 0 ? Math.max(...updatedCandidates) : null;

        return {
            profile,
            planType: daemonEntry?.planType ?? null,
            windows,
            updatedAt,
            boundMachineNames,
            refreshableMachineId,
            quotaStale: serverStale && (!daemonEntry || now - daemonEntry.updatedAt > 86_400_000),
            quotaReset: serverReset && windows.length === 0,
        };
    });
}

export function buildUnifiedProviders(params: {
    machine?: Machine;
    machines: readonly Machine[];
    snapshot: AgentUsageSnapshot | null;
    codexProfiles: readonly CodexAccountProfile[];
    codexBindings: readonly CodexMachineBinding[];
    activeCodexProfileId?: string | null;
    now: number;
}): UnifiedProviderUsage[] {
    const { machine, machines, snapshot, codexProfiles, codexBindings, activeCodexProfileId, now } = params;
    const cliAvailability = machine?.metadata?.cliAvailability;

    const codexEntries = buildCodexAccountEntries({
        profiles: codexProfiles,
        bindings: codexBindings,
        machines,
        codexAccountWindows: snapshot?.codexAccountWindows,
        now,
    });

    const rows: UnifiedProviderUsage[] = [];

    // 1. Codex provider row
    const activeCodexEntry = codexEntries.find((entry) => entry.profile.id === activeCodexProfileId)
        ?? codexEntries[0];
    const daemonCodex = snapshot?.providers.codex;

    if (activeCodexEntry) {
        const windows = activeCodexEntry.windows;
        const tightest = getTightestWindow(windows, now);
        rows.push({
            provider: 'codex',
            displayName: PROVIDER_DISPLAY_NAMES.codex,
            status: windows.length > 0
                ? 'ok'
                : activeCodexEntry.profile.status !== 'available'
                    ? 'unauthenticated'
                    : 'unavailable',
            planType: activeCodexEntry.planType ?? daemonCodex?.planType ?? null,
            accountLabel: activeCodexEntry.profile.displayName,
            updatedAt: activeCodexEntry.updatedAt ?? daemonCodex?.updatedAt ?? null,
            windows,
            tightestWindow: tightest,
            errorCode: windows.length > 0
                ? null
                : activeCodexEntry.profile.status !== 'available'
                    ? 'not-signed-in'
                    : null,
            awaitingInitialRead: windows.length === 0 && activeCodexEntry.profile.status === 'available',
            codexAccounts: codexEntries,
        });
    } else if (daemonCodex) {
        const activeWindows = getActiveWindows(daemonCodex.windows, now);
        rows.push({
            provider: 'codex',
            displayName: PROVIDER_DISPLAY_NAMES.codex,
            status: daemonCodex.status === 'ok' && activeWindows.length === 0 ? 'unavailable' : daemonCodex.status,
            planType: daemonCodex.planType ?? null,
            accountLabel: daemonCodex.accountLabel ?? null,
            updatedAt: daemonCodex.updatedAt,
            windows: activeWindows,
            tightestWindow: getTightestWindow(activeWindows, now),
            errorCode: daemonCodex.errorCode ?? null,
            awaitingInitialRead: false,
            codexAccounts: [],
        });
    } else {
        const installed = cliAvailability?.codex !== false;
        rows.push({
            provider: 'codex',
            displayName: PROVIDER_DISPLAY_NAMES.codex,
            status: 'unavailable',
            planType: null,
            accountLabel: null,
            updatedAt: null,
            windows: [],
            tightestWindow: null,
            errorCode: installed ? null : 'not-installed',
            awaitingInitialRead: installed,
            codexAccounts: [],
        });
    }

    // 2. Antigravity & 3. Claude provider rows
    for (const providerId of ['antigravity', 'claude'] as const) {
        const providerSnap = snapshot?.providers[providerId];
        const installedFlag = providerId === 'antigravity'
            ? cliAvailability?.antigravity
            : cliAvailability?.claude;

        if (providerSnap) {
            const activeWindows = getActiveWindows(providerSnap.windows, now);
            rows.push({
                provider: providerId,
                displayName: PROVIDER_DISPLAY_NAMES[providerId],
                status: providerSnap.status === 'ok' && activeWindows.length === 0 ? 'unavailable' : providerSnap.status,
                planType: providerSnap.planType ?? null,
                accountLabel: providerSnap.accountLabel ?? null,
                updatedAt: providerSnap.updatedAt,
                windows: activeWindows,
                tightestWindow: getTightestWindow(activeWindows, now),
                errorCode: providerSnap.errorCode ?? null,
                awaitingInitialRead: false,
            });
        } else if (installedFlag !== false) {
            rows.push({
                provider: providerId,
                displayName: PROVIDER_DISPLAY_NAMES[providerId],
                status: 'unavailable',
                planType: null,
                accountLabel: null,
                updatedAt: null,
                windows: [],
                tightestWindow: null,
                errorCode: null,
                awaitingInitialRead: Boolean(machine),
            });
        } else {
            rows.push({
                provider: providerId,
                displayName: PROVIDER_DISPLAY_NAMES[providerId],
                status: 'unavailable',
                planType: null,
                accountLabel: null,
                updatedAt: null,
                windows: [],
                tightestWindow: null,
                errorCode: 'not-installed',
                awaitingInitialRead: false,
            });
        }
    }

    // Sort like Orca: live providers first by tightest usedPercent desc, then non-live providers in stable order.
    return rows.sort((a, b) => {
        const aHas = a.tightestWindow !== null;
        const bHas = b.tightestWindow !== null;
        if (aHas !== bHas) return aHas ? -1 : 1;
        if (aHas && bHas) {
            const diff = b.tightestWindow!.usedPercent - a.tightestWindow!.usedPercent;
            if (diff !== 0) return diff;
        }
        return PROVIDER_ORDER.indexOf(a.provider) - PROVIDER_ORDER.indexOf(b.provider);
    });
}
