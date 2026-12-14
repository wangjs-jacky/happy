import { describe, expect, it, vi } from 'vitest';
import {
    LIVE_ACTIVITY_STALL_MS,
    LIVE_ACTIVITY_WARNING_MS,
    computeLiveActivitySilentMs,
    liveActivityAnchorKey,
    resolveLiveActivityDisplay,
} from './sessionLiveActivity';

vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) => {
        switch (key) {
            case 'liveActivity.thinking': return 'Thinking';
            case 'liveActivity.responding': return 'Responding';
            case 'liveActivity.runningCommand': return 'Running command';
            case 'liveActivity.runningTool': return 'Running tool';
            case 'liveActivity.possibleStall': return 'Possibly stuck';
            case 'liveActivity.progressJustNow': return 'Active just now';
            case 'liveActivity.progressMinutesAgo': return `${params?.count}m since progress`;
            case 'liveActivity.progressHoursAgo': return `${params?.count}h since progress`;
            case 'liveActivity.noProgressCompact': return `${params?.duration} no progress`;
            case 'liveActivity.durationMinutes': return `${params?.count}m`;
            case 'liveActivity.durationHours': return `${params?.count}h`;
            case 'liveActivity.durationHoursMinutes': return `${params?.hours}h ${params?.minutes}m`;
            default: return key;
        }
    },
}));

describe('sessionLiveActivity', () => {
    it('is immune to cross-device clock skew when computing silent duration', () => {
        const cliTime = 1_000_000;
        const activity = {
            turnId: 'turn-1',
            phase: 'running_command' as const,
            label: 'pnpm test',
            toolCallId: 'cmd-1',
            toolName: 'run_command',
            interruptible: true,
            phaseStartedAt: cliTime,
            lastProgressAt: cliTime,
            reportedAt: cliTime,
        };
        // Phone clock is 12 minutes ahead of the execution machine.
        const phoneReceivedAt = cliTime + 12 * 60_000;
        const anchor = {
            key: liveActivityAnchorKey(activity),
            receivedAtLocal: phoneReceivedAt,
        };

        // Immediately upon receiving the snapshot, silence is 0ms (NOT 12m!).
        expect(computeLiveActivitySilentMs(activity, phoneReceivedAt, anchor)).toBe(0);

        // 2 minutes later on the phone clock -> 2m silence (still normal, no false stall).
        const display = resolveLiveActivityDisplay(activity, {
            nowLocal: phoneReceivedAt + 2 * 60_000,
            anchor,
        });
        expect(display).toMatchObject({
            stallLevel: 'none',
            compactText: 'Running command',
            detailText: 'Running command: pnpm test · 2m since progress',
            interruptTarget: null,
        });
    });

    it('surfaces warning at 3m, stalled at 8m, and exposes interruptTarget only for stalled interruptible commands', () => {
        const t0 = 5_000_000;
        const commandActivity = {
            turnId: 'turn-2',
            phase: 'running_command' as const,
            label: 'pnpm test',
            toolCallId: 'call-99',
            toolName: 'run_command',
            interruptible: true,
            phaseStartedAt: t0,
            lastProgressAt: t0,
            reportedAt: t0,
        };
        const anchor = { key: liveActivityAnchorKey(commandActivity), receivedAtLocal: t0 };

        const atWarning = resolveLiveActivityDisplay(commandActivity, {
            nowLocal: t0 + LIVE_ACTIVITY_WARNING_MS,
            anchor,
        });
        expect(atWarning).toMatchObject({
            stallLevel: 'warning',
            compactText: 'Running command · 3m no progress',
            detailText: 'Running command: pnpm test · 3m no progress',
            interruptTarget: { turnId: 'turn-2', toolCallId: 'call-99', label: 'pnpm test' },
        });

        const atStalled = resolveLiveActivityDisplay(commandActivity, {
            nowLocal: t0 + LIVE_ACTIVITY_STALL_MS + 4 * 60_000,
            anchor,
        });
        expect(atStalled).toMatchObject({
            stallLevel: 'stalled',
            compactText: 'Possibly stuck · 12m',
            detailText: 'Possibly stuck: pnpm test · 12m no progress',
            interruptTarget: { turnId: 'turn-2', toolCallId: 'call-99', label: 'pnpm test' },
        });

        // Non-interruptible tool (e.g., MCP/API call) must NOT expose interruptTarget even when stalled.
        const mcpActivity = {
            ...commandActivity,
            phase: 'running_tool' as const,
            label: 'mcp_search: docs',
            interruptible: false,
        };
        const mcpStalled = resolveLiveActivityDisplay(mcpActivity, {
            nowLocal: t0 + LIVE_ACTIVITY_STALL_MS,
            anchor,
        });
        expect(mcpStalled?.stallLevel).toBe('stalled');
        expect(mcpStalled?.interruptTarget).toBeNull();
    });

    it('suppresses stall warning and interruptTarget while paused', () => {
        const t0 = 6_000_000;
        const activity = {
            turnId: 'turn-3',
            phase: 'running_command' as const,
            label: 'pnpm test',
            toolCallId: 'call-1',
            toolName: 'Bash',
            interruptible: true,
            phaseStartedAt: t0,
            lastProgressAt: t0,
            reportedAt: t0,
            stallState: 'stalled' as const,
        };
        const paused = resolveLiveActivityDisplay(activity, {
            nowLocal: t0 + 20 * 60_000,
            paused: true,
        });
        expect(paused?.stallLevel).toBe('none');
        expect(paused?.interruptTarget).toBeNull();
    });
});
