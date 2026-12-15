import * as React from 'react';
import type { LiveActivity, LiveActivityPhase, LiveActivityStallState } from '@/sync/storageTypes';
import { t } from '@/text';

/** Lightweight wall-clock tick hook active only while a running liveActivity is displayed. */
export function useLiveActivityTick(active: boolean, intervalMs = 15_000): number {
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        const timer = setInterval(() => {
            setNow(Date.now());
        }, intervalMs);
        return () => clearInterval(timer);
    }, [active, intervalMs]);
    return now;
}

export const LIVE_ACTIVITY_WARNING_MS = 3 * 60_000;
export const LIVE_ACTIVITY_STALL_MS = 8 * 60_000;

export type LiveActivityStallLevel = 'none' | LiveActivityStallState;

export type LiveActivityClockAnchor = {
    key: string;
    receivedAtLocal: number;
};

export type InterruptCommandTarget = {
    turnId?: string;
    toolCallId?: string;
    label: string;
};

export type ResolvedLiveActivityDisplay = {
    compactText: string;
    detailText: string;
    stallLevel: LiveActivityStallLevel;
    silentMs: number;
    interruptTarget: InterruptCommandTarget | null;
};

export function liveActivityAnchorKey(activity: Pick<LiveActivity, 'turnId' | 'lastProgressAt' | 'reportedAt' | 'stallState'>): string {
    return `${activity.turnId ?? ''}:${activity.lastProgressAt}:${activity.reportedAt}:${activity.stallState ?? ''}`;
}

/**
 * Computes elapsed time since last verified progress in a way that is immune
 * to clock skew between the execution machine (CLI) and viewing device (App).
 */
export function computeLiveActivitySilentMs(
    activity: Pick<LiveActivity, 'lastProgressAt' | 'reportedAt'>,
    nowLocal: number,
    anchor?: LiveActivityClockAnchor | null,
): number {
    const cliBaseSilentMs = Math.max(0, activity.reportedAt - activity.lastProgressAt);
    if (anchor) {
        return cliBaseSilentMs + Math.max(0, nowLocal - anchor.receivedAtLocal);
    }
    // Without a per-component local anchor (e.g. static row projection), only
    // advance by wall-clock delta when clocks are closely aligned (< 60s skew),
    // otherwise rely conservatively on the CLI's own reported silence duration.
    const rawDelta = nowLocal - activity.reportedAt;
    if (rawDelta >= 0 && rawDelta < 60_000) {
        return cliBaseSilentMs + rawDelta;
    }
    return cliBaseSilentMs;
}

export function formatCompactDuration(ms: number): string {
    const totalMinutes = Math.max(1, Math.floor(ms / 60_000));
    if (totalMinutes < 60) {
        return t('liveActivity.durationMinutes', { count: totalMinutes });
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (minutes === 0) {
        return t('liveActivity.durationHours', { count: hours });
    }
    return t('liveActivity.durationHoursMinutes', { hours, minutes });
}

export function formatProgressRecency(silentMs: number): string {
    if (silentMs < 60_000) {
        return t('liveActivity.progressJustNow');
    }
    const totalMinutes = Math.floor(silentMs / 60_000);
    if (totalMinutes < 60) {
        return t('liveActivity.progressMinutesAgo', { count: totalMinutes });
    }
    const hours = Math.floor(totalMinutes / 60);
    return t('liveActivity.progressHoursAgo', { count: hours });
}

export function getLiveActivityPhaseLabel(phase: LiveActivityPhase): string {
    switch (phase) {
        case 'thinking':
            return t('liveActivity.thinking');
        case 'responding':
            return t('liveActivity.responding');
        case 'running_command':
            return t('liveActivity.runningCommand');
        case 'running_tool':
            return t('liveActivity.runningTool');
    }
}

export function resolveLiveActivityStallLevel(
    activity: Pick<LiveActivity, 'lastProgressAt' | 'reportedAt' | 'stallState'>,
    silentMs: number,
): LiveActivityStallLevel {
    if (activity.stallState === 'stalled' || silentMs >= LIVE_ACTIVITY_STALL_MS) {
        return 'stalled';
    }
    if (activity.stallState === 'warning' || silentMs >= LIVE_ACTIVITY_WARNING_MS) {
        return 'warning';
    }
    return 'none';
}

export function resolveLiveActivityDisplay(
    activity: LiveActivity | null | undefined,
    opts: {
        nowLocal: number;
        anchor?: LiveActivityClockAnchor | null;
        paused?: boolean;
    },
): ResolvedLiveActivityDisplay | null {
    if (!activity) return null;

    const silentMs = opts.paused
        ? Math.max(0, activity.reportedAt - activity.lastProgressAt)
        : computeLiveActivitySilentMs(activity, opts.nowLocal, opts.anchor);
    const stallLevel: LiveActivityStallLevel = opts.paused
        ? 'none'
        : resolveLiveActivityStallLevel(activity, silentMs);

    const phaseLabel = getLiveActivityPhaseLabel(activity.phase);
    const label = activity.label?.trim() || undefined;
    const parallelSuffix = activity.activeToolCount && activity.activeToolCount > 1
        ? ` (+${activity.activeToolCount - 1})`
        : '';

    let compactText: string;
    let detailText: string;

    if (stallLevel === 'stalled') {
        const duration = formatCompactDuration(silentMs);
        compactText = `${t('liveActivity.possibleStall')} · ${duration}`;
        const quietText = t('liveActivity.noProgressCompact', { duration });
        detailText = label
            ? `${t('liveActivity.possibleStall')}: ${label}${parallelSuffix} · ${quietText}`
            : `${t('liveActivity.possibleStall')} · ${quietText}`;
    } else if (stallLevel === 'warning') {
        const duration = formatCompactDuration(silentMs);
        const quietText = t('liveActivity.noProgressCompact', { duration });
        compactText = `${phaseLabel} · ${quietText}`;
        detailText = label
            ? `${phaseLabel}: ${label}${parallelSuffix} · ${quietText}`
            : `${phaseLabel} · ${quietText}`;
    } else {
        compactText = phaseLabel;
        const recency = formatProgressRecency(silentMs);
        detailText = label
            ? `${phaseLabel}: ${label}${parallelSuffix} · ${recency}`
            : `${phaseLabel} · ${recency}`;
    }

    const interruptTarget: InterruptCommandTarget | null =
        !opts.paused
        && stallLevel !== 'none'
        && activity.interruptible === true
            ? {
                turnId: activity.turnId,
                toolCallId: activity.toolCallId,
                label: label || activity.toolName || phaseLabel,
            }
            : null;

    return {
        compactText,
        detailText,
        stallLevel,
        silentMs,
        interruptTarget,
    };
}
