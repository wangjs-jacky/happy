import * as React from 'react';
import { createPortal } from 'react-dom';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { useAgentUsage, type AgentUsageController } from '@/hooks/useAgentUsage';
import {
    formatProviderStatusLabel,
    getDisplayPercent,
    getHealthTone,
    type AgentUsageProviderId,
} from './agentUsageModel';
import { AgentProviderIcon } from './AgentProviderIcon';
import { AgentUsageRosterView } from './AgentUsageRosterView';
import { getUsageToneColor } from './UsageProgressBar';
import type {
    SidebarUsageProviderProps,
    SidebarUsageStripProps,
    UsagePopoverCloseReason,
} from './SidebarUsageStrip';

const POPOVER_WIDTH = 368;
const POPOVER_GUTTER = 12;
const PREFERRED_MIN_VISIBLE_HEIGHT = 180;

export type PopoverPosition = {
    left: number;
    bottom: number;
    width: number;
    maxHeight: number;
};

type SharedSidebarUsageContextValue = {
    controller: AgentUsageController;
    selectedProvider: AgentUsageProviderId | null;
    setSelectedProvider: React.Dispatch<React.SetStateAction<AgentUsageProviderId | null>>;
};

const SidebarUsageContext = React.createContext<SharedSidebarUsageContextValue | null>(null);

function SidebarUsageProviderActive({
    popoverOpen,
    children,
}: {
    popoverOpen?: boolean;
    children: React.ReactNode;
}) {
    const controller = useAgentUsage();
    const [selectedProvider, setSelectedProvider] = React.useState<AgentUsageProviderId | null>(null);
    const prevOpenRef = React.useRef(Boolean(popoverOpen));

    React.useEffect(() => {
        const wasOpen = prevOpenRef.current;
        prevOpenRef.current = Boolean(popoverOpen);
        if (wasOpen && !popoverOpen) {
            setSelectedProvider(null);
        }
    }, [popoverOpen]);

    const value = React.useMemo<SharedSidebarUsageContextValue>(
        () => ({
            controller,
            selectedProvider,
            setSelectedProvider,
        }),
        [controller, selectedProvider],
    );

    return (
        <SidebarUsageContext.Provider value={value}>
            {children}
        </SidebarUsageContext.Provider>
    );
}

/**
 * Keeps a single stable multi-agent usage controller across collapsed icon-rail and expanded
 * sidebar strip transitions so toggling the sidebar neither refetches accounts nor drops drill-down state.
 */
export function SidebarUsageProvider({
    enabled = true,
    popoverOpen = false,
    children,
}: SidebarUsageProviderProps) {
    if (!enabled) {
        return <>{children}</>;
    }
    return (
        <SidebarUsageProviderActive popoverOpen={popoverOpen}>
            {children}
        </SidebarUsageProviderActive>
    );
}

export function computePopoverPosition(
    anchorRect: { left: number; right: number; top: number; bottom: number; width: number },
    viewport: { width: number; height: number },
    railMode: boolean,
): PopoverPosition {
    const availableWidth = Math.max(0, viewport.width - POPOVER_GUTTER * 2);
    const width = Math.min(POPOVER_WIDTH, availableWidth);
    const preferredLeft = railMode ? anchorRect.right + 8 : anchorRect.left;
    const maxLeft = Math.max(POPOVER_GUTTER, viewport.width - width - POPOVER_GUTTER);
    const left = Math.max(POPOVER_GUTTER, Math.min(preferredLeft, maxLeft));

    const availableHeight = Math.max(0, viewport.height - POPOVER_GUTTER * 2);
    const rawBottom = railMode
        ? Math.max(POPOVER_GUTTER, viewport.height - anchorRect.bottom)
        : Math.max(POPOVER_GUTTER, viewport.height - anchorRect.top + 8);
    const reserveHeight = Math.min(PREFERRED_MIN_VISIBLE_HEIGHT, availableHeight);
    const maxBottom = Math.max(POPOVER_GUTTER, viewport.height - POPOVER_GUTTER - reserveHeight);
    const bottom = Math.min(rawBottom, maxBottom);
    const maxHeight = Math.max(0, Math.min(availableHeight, viewport.height - bottom - POPOVER_GUTTER));

    return { left, bottom, width, maxHeight };
}

/**
 * Ensures Escape only targets the usage popover when it is the top-most dismissible surface
 * and no modal dialog (Settings, UsageDialog, CommandPalette, etc.) is mounted above it.
 */
export function isEventOwnedByUsagePopover(
    popoverNode: unknown,
    triggerNode: unknown,
    target: EventTarget | null,
    doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): boolean {
    if (!doc) return true;
    const popover = popoverNode as Element | null;
    const trigger = triggerNode as Element | null;

    if (typeof doc.querySelectorAll === 'function') {
        const followingBit = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
        const overlays = doc.querySelectorAll(
            '[aria-modal="true"], [data-testid="desktop-modal-root"], [role="dialog"]',
        );
        for (const overlay of Array.from(overlays)) {
            if (popover && (overlay === popover || popover.contains(overlay) || overlay.contains(popover))) {
                continue;
            }
            const isModalSurface = overlay.getAttribute('aria-modal') === 'true'
                || overlay.getAttribute('data-testid') === 'desktop-modal-root';
            if (isModalSurface) {
                return false;
            }
            if (
                popover
                && typeof popover.compareDocumentPosition === 'function'
                && (popover.compareDocumentPosition(overlay) & followingBit) !== 0
            ) {
                return false;
            }
        }
    }

    if (
        typeof Node !== 'undefined'
        && target instanceof Node
        && target !== doc.body
        && target !== doc.documentElement
    ) {
        const inPopover = Boolean(popover?.contains?.(target));
        const inTrigger = Boolean(trigger?.contains?.(target));
        if (!inPopover && !inTrigger) {
            return false;
        }
    }

    return true;
}

function getViewportSize(): { width: number; height: number } {
    if (typeof window === 'undefined') {
        return { width: 1280, height: 800 };
    }
    const visual = window.visualViewport;
    if (visual && visual.width > 0 && visual.height > 0) {
        return {
            width: Math.min(window.innerWidth, visual.width),
            height: Math.min(window.innerHeight, visual.height),
        };
    }
    return {
        width: window.innerWidth,
        height: window.innerHeight,
    };
}

function getMachineDisplayName(machine: AgentUsageController['selectedMachine']): string | null {
    if (!machine) return null;
    return machine.metadata?.displayName || machine.metadata?.host || machine.id;
}

type SidebarUsageStripInnerProps = SidebarUsageStripProps & {
    controller: AgentUsageController;
    selectedProvider: AgentUsageProviderId | null;
    setSelectedProvider: React.Dispatch<React.SetStateAction<AgentUsageProviderId | null>>;
    managedByProvider: boolean;
};

const SidebarUsageStripInner = React.memo(function SidebarUsageStripInner({
    open,
    onOpenChange,
    onOpenUsageDialog,
    onManageAccounts,
    railMode = false,
    restoreFocusOnClose = true,
    triggerRef: externalTriggerRef,
    popoverRef: externalPopoverRef,
    controller,
    selectedProvider,
    setSelectedProvider,
    managedByProvider,
}: SidebarUsageStripInnerProps) {
    const { theme } = useUnistyles();
    const internalTriggerRef = React.useRef<any>(null);
    const triggerRef = externalTriggerRef ?? internalTriggerRef;
    const internalPopoverRef = React.useRef<any>(null);
    const popoverRef = externalPopoverRef ?? internalPopoverRef;
    const firstFocusableRef = React.useRef<any>(null);
    const wasOpenRef = React.useRef(false);
    const localCloseReasonRef = React.useRef<UsagePopoverCloseReason>('trigger');
    const swallowEscapeRepeatRef = React.useRef(false);
    const swallowEscapeKeyUpRef = React.useRef(false);
    const pendingCloseKeyUpRef = React.useRef<((event: KeyboardEvent) => void) | null>(null);

    const clearPendingCloseKeyUp = React.useCallback(() => {
        if (pendingCloseKeyUpRef.current && typeof window !== 'undefined') {
            window.removeEventListener('keyup', pendingCloseKeyUpRef.current, true);
            pendingCloseKeyUpRef.current = null;
        }
    }, []);

    React.useEffect(() => () => {
        clearPendingCloseKeyUp();
    }, [clearPendingCloseKeyUp]);
    const [hovered, setHovered] = React.useState(false);
    const [focused, setFocused] = React.useState(false);
    const [refreshHovered, setRefreshHovered] = React.useState(false);
    const [position, setPosition] = React.useState<PopoverPosition>(() => ({
        left: POPOVER_GUTTER,
        bottom: 52,
        width: Math.min(POPOVER_WIDTH, Math.max(0, getViewportSize().width - POPOVER_GUTTER * 2)),
        maxHeight: Math.max(0, getViewportSize().height - 64),
    }));

    const machineOffline = !controller.selectedMachine || controller.selectedMachine.active === false;

    // Reset drill-down when standalone popover closes, and coordinate keyboard focus cleanly
    // without stealing focus from modals (UsageDialog / Settings) or outside-click targets.
    React.useEffect(() => {
        const wasOpen = wasOpenRef.current;
        wasOpenRef.current = open;
        if (open) {
            clearPendingCloseKeyUp();
            localCloseReasonRef.current = 'trigger';
            swallowEscapeRepeatRef.current = false;
            swallowEscapeKeyUpRef.current = false;
        } else if (!managedByProvider) {
            setSelectedProvider(null);
        }
        const closeReason = localCloseReasonRef.current;
        const shouldRestoreFocus = !open
            && wasOpen
            && restoreFocusOnClose
            && (closeReason === 'escape' || closeReason === 'trigger');

        const timeout = setTimeout(() => {
            if (open) {
                const popoverNode = popoverRef.current as Element | null;
                const active = typeof document !== 'undefined' ? document.activeElement : null;
                if (!popoverNode || !active || !popoverNode.contains(active)) {
                    firstFocusableRef.current?.focus?.();
                }
            } else if (shouldRestoreFocus) {
                const modalOpen = typeof document !== 'undefined'
                    && Boolean(document.querySelector('[aria-modal="true"], [data-testid="desktop-modal-root"]'));
                const triggerNode = triggerRef.current as (HTMLElement & { isConnected?: boolean }) | null;
                if (!modalOpen && triggerNode && triggerNode.isConnected !== false) {
                    triggerNode.focus?.();
                }
            }
        }, 0);
        return () => clearTimeout(timeout);
    }, [managedByProvider, open, popoverRef, restoreFocusOnClose, setSelectedProvider, triggerRef]);

    // Measure trigger anchor for portal positioning; respond to viewport, zoom, scroll, and sidebar transitions.
    const updatePosition = React.useCallback(() => {
        if (typeof window === 'undefined') return;
        const node = triggerRef.current as HTMLElement | null;
        if (!node || typeof node.getBoundingClientRect !== 'function') return;
        const rect = node.getBoundingClientRect();
        setPosition(computePopoverPosition(rect, getViewportSize(), railMode));
    }, [railMode, triggerRef]);

    React.useLayoutEffect(() => {
        if (!open) return;
        updatePosition();
        if (typeof window === 'undefined') return;
        const rafId = typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame(updatePosition)
            : null;
        window.addEventListener('resize', updatePosition);
        window.addEventListener('scroll', updatePosition, true);
        window.addEventListener('transitionend', updatePosition, true);
        const visualViewport = window.visualViewport;
        visualViewport?.addEventListener('resize', updatePosition);
        visualViewport?.addEventListener('scroll', updatePosition);

        let observer: ResizeObserver | undefined;
        const node = triggerRef.current as HTMLElement | null;
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(updatePosition);
            if (node) {
                observer.observe(node);
                if (node.parentElement) {
                    observer.observe(node.parentElement);
                }
            }
            if (typeof document !== 'undefined' && document.documentElement) {
                observer.observe(document.documentElement);
            }
        }
        return () => {
            if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(rafId);
            }
            window.removeEventListener('resize', updatePosition);
            window.removeEventListener('scroll', updatePosition, true);
            window.removeEventListener('transitionend', updatePosition, true);
            visualViewport?.removeEventListener('resize', updatePosition);
            visualViewport?.removeEventListener('scroll', updatePosition);
            observer?.disconnect();
        };
    }, [open, railMode, triggerRef, updatePosition]);

    // Dismiss when focus moves into an embedded iframe (whose pointer events do not bubble to parent document).
    React.useEffect(() => {
        if (!open || typeof window === 'undefined' || typeof document === 'undefined') return;
        const handleWindowBlur = () => {
            const active = document.activeElement;
            if (!active || active.tagName !== 'IFRAME') return;
            const popoverNode = popoverRef.current as Element | null;
            if (popoverNode?.contains?.(active)) return;
            localCloseReasonRef.current = 'outside';
            onOpenChange(false, 'outside');
        };
        window.addEventListener('blur', handleWindowBlur);
        return () => window.removeEventListener('blur', handleWindowBlur);
    }, [onOpenChange, open, popoverRef]);

    // Top-layer Escape: ignores IME composition, key-repeat, and events belonging to higher modals.
    // First Escape backs out of provider detail; second fresh Escape closes the popover.
    React.useEffect(() => {
        if (!open || typeof window === 'undefined') return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
                return;
            }
            if (!isEventOwnedByUsagePopover(popoverRef.current, triggerRef.current, event.target)) {
                return;
            }
            if (event.repeat) {
                if (swallowEscapeRepeatRef.current) {
                    event.preventDefault();
                    event.stopPropagation();
                    event.stopImmediatePropagation();
                }
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            swallowEscapeKeyUpRef.current = true;
            if (selectedProvider !== null) {
                swallowEscapeRepeatRef.current = true;
                setSelectedProvider(null);
                return;
            }
            // Swallow the matching keyup even after this effect unmounts on close.
            clearPendingCloseKeyUp();
            const onCloseKeyUp = (keyUpEvent: KeyboardEvent) => {
                if (keyUpEvent.key !== 'Escape') return;
                keyUpEvent.preventDefault();
                keyUpEvent.stopPropagation();
                keyUpEvent.stopImmediatePropagation();
                clearPendingCloseKeyUp();
            };
            pendingCloseKeyUpRef.current = onCloseKeyUp;
            window.addEventListener('keyup', onCloseKeyUp, true);
            localCloseReasonRef.current = 'escape';
            onOpenChange(false, 'escape');
        };
        const handleKeyUp = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            if (!swallowEscapeKeyUpRef.current && !swallowEscapeRepeatRef.current) return;
            swallowEscapeKeyUpRef.current = false;
            swallowEscapeRepeatRef.current = false;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
        };
        window.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('keyup', handleKeyUp, true);
        return () => {
            window.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('keyup', handleKeyUp, true);
            swallowEscapeRepeatRef.current = false;
            swallowEscapeKeyUpRef.current = false;
        };
    }, [clearPendingCloseKeyUp, onOpenChange, open, popoverRef, selectedProvider, setSelectedProvider, triggerRef]);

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

    const stripAccessibilityLabel = React.useMemo(() => {
        const modeLabel = controller.percentageDisplay === 'used'
            ? t('usage.usedLabel')
            : t('usage.remainingLabel');
        const deviceLabel = getMachineDisplayName(controller.selectedMachine);
        const providerSummaries = controller.providers.map((provider) => {
            if (provider.tightestWindow) {
                const pct = getDisplayPercent(provider.tightestWindow.usedPercent, controller.percentageDisplay);
                return `${provider.displayName} ${pct}%`;
            }
            return `${provider.displayName} ${formatProviderStatusLabel(provider)}`;
        });
        return [
            t('usage.openUsagePopover'),
            deviceLabel,
            modeLabel,
            providerSummaries.join(' · '),
        ].filter(Boolean).join(' · ');
    }, [controller.percentageDisplay, controller.providers, controller.selectedMachine]);

    const handleTriggerPress = React.useCallback(() => {
        if (open) {
            localCloseReasonRef.current = 'trigger';
            onOpenChange(false, 'trigger');
            return;
        }
        onOpenChange(true, 'trigger');
    }, [onOpenChange, open]);

    const handleOpenHistory = React.useCallback(() => {
        localCloseReasonRef.current = 'handoff';
        onOpenChange(false, 'handoff');
        onOpenUsageDialog({ initialTab: 'history' });
    }, [onOpenChange, onOpenUsageDialog]);

    const handleManageAccounts = React.useCallback(() => {
        localCloseReasonRef.current = 'handoff';
        onOpenChange(false, 'handoff');
        onManageAccounts();
    }, [onManageAccounts, onOpenChange]);

    const popoverPortal = open && typeof document !== 'undefined'
        ? createPortal(
            <div
                ref={popoverRef}
                role="dialog"
                aria-modal="false"
                aria-label={t('usage.title')}
                data-testid="sidebar-usage-popover"
                style={{
                    position: 'fixed',
                    left: position.left,
                    bottom: position.bottom,
                    width: position.width,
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
                    accessibilityLabel={stripAccessibilityLabel}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: open }}
                    aria-expanded={open}
                    aria-haspopup="dialog"
                    onBlur={() => setFocused(false)}
                    onFocus={() => setFocused(true)}
                    onHoverIn={() => setHovered(true)}
                    onHoverOut={() => setHovered(false)}
                    onPress={handleTriggerPress}
                    style={({ pressed }) => [
                        styles.railTrigger,
                        open && styles.surfaceSelected,
                        (pressed || hovered) && styles.surfacePressed,
                        focused && styles.focusedOutline,
                    ]}
                    testID="sidebar-usage-rail-trigger"
                    {...({ title: stripAccessibilityLabel } as any)}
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
                accessibilityLabel={stripAccessibilityLabel}
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                aria-expanded={open}
                aria-haspopup="dialog"
                onBlur={() => setFocused(false)}
                onFocus={() => setFocused(true)}
                onHoverIn={() => setHovered(true)}
                onHoverOut={() => setHovered(false)}
                onPress={handleTriggerPress}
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

function StandaloneSidebarUsageStrip(props: SidebarUsageStripProps) {
    const controller = useAgentUsage();
    const [selectedProvider, setSelectedProvider] = React.useState<AgentUsageProviderId | null>(null);
    return (
        <SidebarUsageStripInner
            {...props}
            controller={controller}
            selectedProvider={selectedProvider}
            setSelectedProvider={setSelectedProvider}
            managedByProvider={false}
        />
    );
}

export const SidebarUsageStrip = React.memo(function SidebarUsageStrip(props: SidebarUsageStripProps) {
    const shared = React.useContext(SidebarUsageContext);
    if (shared) {
        return (
            <SidebarUsageStripInner
                {...props}
                controller={shared.controller}
                selectedProvider={shared.selectedProvider}
                setSelectedProvider={shared.setSelectedProvider}
                managedByProvider
            />
        );
    }
    return <StandaloneSidebarUsageStrip {...props} />;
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
