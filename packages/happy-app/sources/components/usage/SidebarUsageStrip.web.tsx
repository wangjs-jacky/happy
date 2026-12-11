import * as React from 'react';
import { createPortal } from 'react-dom';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { useAgentUsage } from '@/hooks/useAgentUsage';
import {
    getDisplayPercent,
    getHealthTone,
    type AgentUsageProviderId,
} from './agentUsageModel';
import { AgentProviderIcon } from './AgentProviderIcon';
import { AgentUsageRosterView } from './AgentUsageRosterView';
import { getUsageToneColor } from './UsageProgressBar';
import type { SidebarUsageStripProps } from './SidebarUsageStrip';

const POPOVER_WIDTH = 368;
const POPOVER_GUTTER = 12;

type PopoverPosition = {
    left: number;
    bottom: number;
    maxHeight: number;
};

function computePopoverPosition(
    anchorRect: { left: number; right: number; top: number; bottom: number; width: number },
    viewport: { width: number; height: number },
    railMode: boolean,
): PopoverPosition {
    const width = Math.min(POPOVER_WIDTH, Math.max(260, viewport.width - POPOVER_GUTTER * 2));
    const preferredLeft = railMode ? anchorRect.right + 8 : anchorRect.left;
    const left = Math.max(
        POPOVER_GUTTER,
        Math.min(preferredLeft, viewport.width - width - POPOVER_GUTTER),
    );
    const bottom = railMode
        ? Math.max(POPOVER_GUTTER, viewport.height - anchorRect.bottom)
        : Math.max(POPOVER_GUTTER, viewport.height - anchorRect.top + 8);
    const maxHeight = Math.max(220, viewport.height - bottom - POPOVER_GUTTER);
    return { left, bottom, maxHeight };
}

export const SidebarUsageStrip = React.memo(function SidebarUsageStrip({
    open,
    onOpenChange,
    onOpenUsageDialog,
    onManageAccounts,
    railMode = false,
    restoreFocusOnClose = true,
    triggerRef: externalTriggerRef,
    popoverRef: externalPopoverRef,
}: SidebarUsageStripProps) {
    const { theme } = useUnistyles();
    const controller = useAgentUsage();
    const internalTriggerRef = React.useRef<any>(null);
    const triggerRef = externalTriggerRef ?? internalTriggerRef;
    const internalPopoverRef = React.useRef<any>(null);
    const popoverRef = externalPopoverRef ?? internalPopoverRef;
    const firstFocusableRef = React.useRef<any>(null);
    const wasOpenRef = React.useRef(false);
    const [selectedProvider, setSelectedProvider] = React.useState<AgentUsageProviderId | null>(null);
    const [hovered, setHovered] = React.useState(false);
    const [focused, setFocused] = React.useState(false);
    const [refreshHovered, setRefreshHovered] = React.useState(false);
    const [position, setPosition] = React.useState<PopoverPosition>({
        left: POPOVER_GUTTER,
        bottom: 52,
        maxHeight: 540,
    });

    const machineOffline = !controller.selectedMachine || controller.selectedMachine.active === false;

    // Reset drill-down when popover closes, and manage keyboard focus cleanly.
    React.useEffect(() => {
        const wasOpen = wasOpenRef.current;
        wasOpenRef.current = open;
        if (!open) {
            setSelectedProvider(null);
        }
        const timeout = setTimeout(() => {
            if (open) {
                firstFocusableRef.current?.focus?.();
            } else if (wasOpen && restoreFocusOnClose) {
                triggerRef.current?.focus?.();
            }
        }, 0);
        return () => clearTimeout(timeout);
    }, [open, restoreFocusOnClose, triggerRef]);

    // Measure trigger anchor for portal positioning; stay responsive to resizes.
    const updatePosition = React.useCallback(() => {
        if (typeof window === 'undefined') return;
        const node = triggerRef.current as HTMLElement | null;
        if (!node || typeof node.getBoundingClientRect !== 'function') return;
        const rect = node.getBoundingClientRect();
        setPosition(
            computePopoverPosition(
                rect,
                { width: window.innerWidth, height: window.innerHeight },
                railMode,
            ),
        );
    }, [railMode, triggerRef]);

    React.useLayoutEffect(() => {
        if (!open) return;
        updatePosition();
        if (typeof window === 'undefined') return;
        window.addEventListener('resize', updatePosition);
        window.addEventListener('scroll', updatePosition, true);
        let observer: ResizeObserver | undefined;
        const node = triggerRef.current as HTMLElement | null;
        if (node && typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(updatePosition);
            observer.observe(node);
        }
        return () => {
            window.removeEventListener('resize', updatePosition);
            window.removeEventListener('scroll', updatePosition, true);
            observer?.disconnect();
        };
    }, [open, triggerRef, updatePosition]);

    // Escape: first step backs out of provider detail; second step closes popover.
    React.useEffect(() => {
        if (!open || typeof window === 'undefined') return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (selectedProvider !== null) {
                setSelectedProvider(null);
                return;
            }
            onOpenChange(false);
        };
        window.addEventListener('keydown', handleKeyDown, true);
        return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [onOpenChange, open, selectedProvider]);

    const highestUsed = React.useMemo(() => {
        let max = 0;
        for (const provider of controller.providers) {
            if (provider.tightestWindow && provider.tightestWindow.usedPercent > max) {
                max = provider.tightestWindow.usedPercent;
            }
        }
        return max;
    }, [controller.providers]);
    const highestTone = getHealthTone(highestUsed);

    const handleOpenHistory = React.useCallback(() => {
        onOpenChange(false);
        onOpenUsageDialog({ initialTab: 'history' });
    }, [onOpenChange, onOpenUsageDialog]);

    const handleManageAccounts = React.useCallback(() => {
        onOpenChange(false);
        onManageAccounts();
    }, [onManageAccounts, onOpenChange]);

    const popoverPortal = open && typeof document !== 'undefined'
        ? createPortal(
            <div
                ref={popoverRef}
                role="dialog"
                aria-label={t('usage.title')}
                data-testid="sidebar-usage-popover"
                style={{
                    position: 'fixed',
                    left: position.left,
                    bottom: position.bottom,
                    width: Math.min(POPOVER_WIDTH, Math.max(260, (typeof window !== 'undefined' ? window.innerWidth : 1280) - POPOVER_GUTTER * 2)),
                    maxHeight: position.maxHeight,
                    overflowY: 'auto',
                    zIndex: 1000,
                    borderRadius: 14,
                    boxShadow: `0 12px 32px ${theme.colors.shadow.color}`,
                }}
            >
                <AgentUsageRosterView
                    controller={controller}
                    variant="popover"
                    selectedProvider={selectedProvider}
                    onSelectProvider={setSelectedProvider}
                    onOpenDetailsAndHistory={handleOpenHistory}
                    onManageAccounts={handleManageAccounts}
                    firstFocusableRef={firstFocusableRef}
                />
            </div>,
            document.body,
        )
        : null;

    if (railMode) {
        return (
            <View style={styles.railFooter} testID="sidebar-usage-rail-footer">
                <Pressable
                    ref={triggerRef}
                    accessibilityLabel={t('usage.openUsagePopover')}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: open }}
                    aria-expanded={open}
                    aria-haspopup="dialog"
                    onBlur={() => setFocused(false)}
                    onFocus={() => setFocused(true)}
                    onHoverIn={() => setHovered(true)}
                    onHoverOut={() => setHovered(false)}
                    onPress={() => onOpenChange(!open)}
                    style={({ pressed }) => [
                        styles.railTrigger,
                        open && styles.surfaceSelected,
                        (pressed || hovered) && styles.surfacePressed,
                        focused && styles.focusedOutline,
                    ]}
                    testID="sidebar-usage-rail-trigger"
                    {...({ title: t('usage.title') } as any)}
                >
                    <Ionicons
                        name="speedometer-outline"
                        size={19}
                        color={highestTone !== 'healthy' ? getUsageToneColor(highestTone, theme.colors) : theme.colors.textSecondary}
                    />
                    {highestTone !== 'healthy' ? (
                        <View
                            style={[
                                styles.railStatusDot,
                                { backgroundColor: getUsageToneColor(highestTone, theme.colors) },
                            ]}
                        />
                    ) : null}
                </Pressable>
                {popoverPortal}
            </View>
        );
    }

    return (
        <View style={styles.stripContainer} testID="sidebar-usage-strip">
            <Pressable
                ref={triggerRef}
                accessibilityLabel={t('usage.openUsagePopover')}
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                aria-expanded={open}
                aria-haspopup="dialog"
                onBlur={() => setFocused(false)}
                onFocus={() => setFocused(true)}
                onHoverIn={() => setHovered(true)}
                onHoverOut={() => setHovered(false)}
                onPress={() => onOpenChange(!open)}
                style={({ pressed }) => [
                    styles.stripButton,
                    open && styles.surfaceSelected,
                    (pressed || hovered) && styles.surfacePressed,
                    focused && styles.focusedOutline,
                ]}
                testID="sidebar-usage-strip-trigger"
            >
                <Text style={styles.unitLabel} numberOfLines={1}>
                    {controller.percentageDisplay === 'used' ? t('usage.usedLabel') : t('usage.remainingLabel')}
                </Text>
                <View style={styles.chipsRow}>
                    {controller.providers.map((provider) => {
                        const tightest = provider.tightestWindow;
                        const hasLive = tightest !== null;
                        const displayPct = hasLive
                            ? getDisplayPercent(tightest.usedPercent, controller.percentageDisplay)
                            : null;
                        const tone = hasLive ? getHealthTone(tightest.usedPercent) : 'healthy';
                        const pctColor = tone === 'healthy'
                            ? theme.colors.text
                            : getUsageToneColor(tone, theme.colors);

                        return (
                            <View
                                key={provider.provider}
                                style={styles.providerChip}
                                testID={`sidebar-usage-chip-${provider.provider}`}
                            >
                                <AgentProviderIcon provider={provider.provider} size={14} framed={false} />
                                {hasLive ? (
                                    <Text style={[styles.chipPercent, { color: pctColor }]} numberOfLines={1}>
                                        {`${displayPct}%`}
                                    </Text>
                                ) : provider.status === 'unauthenticated' || provider.status === 'error' ? (
                                    <Ionicons
                                        name="warning-outline"
                                        size={12}
                                        color={theme.colors.textSecondary}
                                    />
                                ) : (
                                    <Text style={styles.chipMuted} numberOfLines={1}>--</Text>
                                )}
                            </View>
                        );
                    })}
                </View>
            </Pressable>

            <Pressable
                accessibilityLabel={t('usage.refreshAll')}
                accessibilityRole="button"
                accessibilityState={{ disabled: machineOffline || controller.isRefreshingAll }}
                disabled={machineOffline || controller.isRefreshingAll}
                onHoverIn={() => setRefreshHovered(true)}
                onHoverOut={() => setRefreshHovered(false)}
                onPress={(event) => {
                    event?.stopPropagation?.();
                    void controller.refreshAll();
                }}
                style={({ pressed }) => [
                    styles.refreshButton,
                    (pressed || refreshHovered) && !machineOffline && styles.surfacePressed,
                    (machineOffline || controller.isRefreshingAll) && styles.disabled,
                ]}
                testID="sidebar-usage-strip-refresh"
            >
                {controller.isRefreshingAll ? (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                ) : (
                    <Ionicons name="refresh-outline" size={14} color={theme.colors.textSecondary} />
                )}
            </Pressable>

            {popoverPortal}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    stripContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        paddingHorizontal: 8,
        paddingVertical: 5,
        gap: 4,
        backgroundColor: 'transparent',
    },
    stripButton: {
        flex: 1,
        minWidth: 0,
        minHeight: 30,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 6,
        paddingVertical: 4,
        borderRadius: 7,
    },
    surfacePressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    surfaceSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    focusedOutline: {
        outlineWidth: 1,
        outlineColor: theme.colors.textLink,
    } as any,
    disabled: {
        opacity: 0.45,
    },
    unitLabel: {
        color: theme.colors.textSecondary,
        fontSize: 11,
        flexShrink: 0,
        ...Typography.default('semiBold'),
    },
    chipsRow: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        overflow: 'hidden',
    },
    providerChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        flexShrink: 0,
    },
    chipPercent: {
        fontSize: 12,
        fontVariant: ['tabular-nums'],
        ...Typography.default('semiBold'),
    },
    chipMuted: {
        color: theme.colors.textSecondary,
        fontSize: 11,
        ...Typography.default(),
    },
    refreshButton: {
        width: 26,
        height: 26,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    railFooter: {
        alignItems: 'center',
        paddingVertical: 2,
    },
    railTrigger: {
        width: 38,
        height: 38,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
    },
    railStatusDot: {
        position: 'absolute',
        top: 7,
        right: 7,
        width: 6,
        height: 6,
        borderRadius: 3,
    },
}));
