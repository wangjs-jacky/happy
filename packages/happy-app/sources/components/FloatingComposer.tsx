import * as React from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Keyboard, Platform, Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { DrawerGestureContext } from 'react-native-drawer-layout';
import Animated, { Easing, cancelAnimation, type SharedValue, interpolate, interpolateColor, runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { useUnistyles } from 'react-native-unistyles';
import { ExternalHorizontalGestureContext } from './ExternalHorizontalGestureContext';
import { FloatingComposerCollapseContext, FloatingComposerEditingContext, FloatingComposerDragActiveContext, FloatingComposerPanContext, FloatingComposerRevealContext } from './FloatingComposerContext';
import { hapticsLight } from './haptics';
import { layout } from './layout';
import { t } from '@/text';
import { clampComposerLift, COMPOSER_EDGE_GAP, COMPOSER_HOLD_MS, shouldDockComposer } from './floatingComposerGeometry';

const PICKUP = { damping: 24, stiffness: 400, mass: 0.6 };
const MORPH = { duration: 420, easing: Easing.bezier(0.4, 0, 0.2, 1) };
const SETTLE = { damping: 24, stiffness: 280, mass: 0.8 };
const TAB_HEIGHT = 56;
const TAB_WIDTH = 32;
function ComposerFocusGuard({ hidden, children }: { hidden: boolean; children: React.ReactNode }) {
    // Opacity preserves native layout for morphing; inert also removes hidden
    // web descendants from sequential focus without unmounting their drafts.
    return Platform.OS === 'web' ? React.createElement('div', { inert: hidden, style: { width: '100%' } }, children) : <>{children}</>;
}

type Phase = 'expanded' | 'dragging' | 'docking' | 'docked' | 'expanding';

export function FloatingComposer({ children, width, height, topInset, keyboardVisible, keyboardInset, onInsetChange }: {
    children: React.ReactNode;
    width: number;
    height: number;
    topInset: number;
    keyboardVisible: boolean;
    keyboardInset?: SharedValue<number>;
    onInsetChange: (height: number) => void;
}) {
    const { theme } = useUnistyles();
    const drawerPan = React.useContext(DrawerGestureContext);
    const externalGestures = React.useContext(ExternalHorizontalGestureContext);
    const [phase, setPhase] = React.useState<Phase>('expanded');
    const [editing, setEditing] = React.useState(false);
    const [panelHeight, setPanelHeight] = React.useState(0);
    const [lift, setLift] = React.useState(0);
    const safeLift = clampComposerLift(lift, height, panelHeight, topInset);
    const panelWidth = Math.min(Math.max(0, width - 24), layout.maxWidth);
    const dockX = width / 2 - TAB_WIDTH / 2;
    const x = useSharedValue(0);
    const y = useSharedValue(0);
    const pickup = useSharedValue(0);
    const morph = useSharedValue(0);
    const lean = useSharedValue(0);
    const startLift = useSharedValue(0);
    const startX = useSharedValue(0);
    const touchStartX = useSharedValue(0);
    const touchStartY = useSharedValue(0);
    const active = useSharedValue(false);
    const phaseRef = React.useRef(phase);
    phaseRef.current = phase;
    const pendingFocus = React.useRef<(() => void) | null>(null);
    const generation = React.useRef(0);
    const tucked = phase === 'docking' || phase === 'docked';

    React.useEffect(() => {
        // Reserve only the card height, not the empty space below a raised card.
        // Keyboard motion belongs to the reading viewport, never this footer.
        onInsetChange(tucked ? COMPOSER_EDGE_GAP : panelHeight + COMPOSER_EDGE_GAP);
    }, [tucked, panelHeight, onInsetChange]);

    const finishExpansion = React.useCallback((token: number) => {
        if (generation.current !== token) return;
        setPhase('expanded');
    }, []);
    React.useLayoutEffect(() => {
        if (phase !== 'expanded') return;
        const focus = pendingFocus.current;
        pendingFocus.current = null;
        focus?.();
    }, [phase]);
    const expand = React.useCallback((focus?: () => void) => {
        if (phaseRef.current === 'expanded') { focus?.(); return; }
        pendingFocus.current = focus ?? null;
        setPhase('expanding');
    }, []);
    React.useLayoutEffect(() => {
        if (phase !== 'expanding') return;
        const token = ++generation.current;
        x.value = withTiming(0, MORPH);
        y.value = -safeLift;
        pickup.value = withSpring(0, SETTLE);
        lean.value = withSpring(0, SETTLE);
        morph.value = withTiming(0, MORPH, finished => {
            if (finished) runOnJS(finishExpansion)(token);
        });
    }, [phase, safeLift, x, y, pickup, lean, morph, finishExpansion]);
    React.useEffect(() => () => { generation.current++; pendingFocus.current = null; }, []);

    const finishDock = React.useCallback((token: number) => {
        if (generation.current === token) setPhase('docked');
    }, []);
    const dock = React.useCallback((nextLift = safeLift) => {
        const token = ++generation.current;
        Keyboard.dismiss();
        setLift(nextLift);
        setPhase('docking');
        x.value = withTiming(dockX, MORPH);
        y.value = -nextLift;
        pickup.value = withSpring(0, SETTLE);
        lean.value = withSpring(0, SETTLE);
        morph.value = withTiming(1, MORPH, finished => {
            if (finished) runOnJS(finishDock)(token);
        });
    }, [safeLift, dockX, x, y, pickup, lean, morph, finishDock]);
    const beginDrag = React.useCallback(() => {
        ++generation.current;
        setPhase('dragging');
        Keyboard.dismiss();
        hapticsLight();
    }, []);
    const settle = React.useCallback((dx: number, dy: number, cancelled: boolean) => {
        Keyboard.dismiss();
        const nextLift = cancelled ? safeLift : clampComposerLift(startLift.value - dy, height, panelHeight, topInset);
        if (!cancelled && shouldDockComposer(dx, width)) { dock(nextLift); return; }
        setLift(nextLift);
        setPhase('expanded');
        x.value = withSpring(0, SETTLE);
        y.value = withSpring(-nextLift, SETTLE);
        pickup.value = withSpring(0, SETTLE);
        lean.value = withSpring(0, SETTLE);
    }, [safeLift, startLift, height, panelHeight, topInset, width, dock, x, y, pickup, lean]);

    React.useEffect(() => {
        // Only viewport bounds change the saved position. Keyboard movement is
        // composed below on the UI thread, never a second spring or lift reset.
        if (phaseRef.current === 'dragging') return;
        y.value = -safeLift;
    }, [safeLift, y]);
    React.useEffect(() => {
        if (phaseRef.current === 'docked') x.value = dockX;
    }, [dockX, x]);
    React.useEffect(() => {
        if (keyboardVisible && phaseRef.current === 'docked') expand();
    }, [keyboardVisible, expand]);

    const dragEnabled = !editing && !keyboardVisible && (phase === 'expanded' || phase === 'dragging');
    const pan = React.useMemo(() => {
        const gesture = Gesture.Pan().activateAfterLongPress(COMPOSER_HOLD_MS)
            .enabled(dragEnabled)
            .onBegin(event => {
                touchStartX.value = event.absoluteX;
                touchStartY.value = event.absoluteY;
            })
            .onStart(() => {
                active.value = true;
                cancelAnimation(x);
                cancelAnimation(y);
                startX.value = x.value;
                startLift.value = -y.value;
                pickup.value = withSpring(1, PICKUP);
                runOnJS(beginDrag)();
            })
            .onUpdate(event => {
                // A gesture is a direct manipulation: never restart a spring per frame.
                x.value = Math.max(-32, Math.min(width / 2, startX.value + event.absoluteX - touchStartX.value));
                const nextLift = clampComposerLift(startLift.value - (event.absoluteY - touchStartY.value), height, panelHeight, topInset);
                y.value = -nextLift;
                lean.value = Math.max(-1, Math.min(1, event.velocityX / 1800));
            })
            .onEnd(event => {
                active.value = false;
                runOnJS(settle)(startX.value + event.absoluteX - touchStartX.value, event.absoluteY - touchStartY.value, false);
            })
            .onFinalize(() => {
                if (active.value) { active.value = false; runOnJS(settle)(0, 0, true); }
            });
        const blockers = drawerPan ? [drawerPan, ...externalGestures] : externalGestures;
        if (blockers.length) gesture.blocksExternalGesture(...blockers);
        return gesture;
    }, [dragEnabled, safeLift, width, height, panelHeight, topInset, x, y, pickup, lean, active, startLift, startX, touchStartX, touchStartY, beginDrag, settle, drawerPan, externalGestures]);

    const panelMotion = useAnimatedStyle(() => ({
        opacity: interpolate(morph.value, [0, 0.94, 1], [1, 1, 0]),
        backgroundColor: interpolateColor(morph.value, [0, 1], [theme.colors.input.background, theme.colors.surface]),
        transform: [
            { translateX: x.value }, { translateY: -Math.max(-y.value, keyboardInset?.value ?? 0) }, { rotateZ: `${lean.value}deg` },
            { scaleX: (1 - pickup.value * 0.02) * interpolate(morph.value, [0, 1], [1, TAB_WIDTH / Math.max(1, panelWidth)]) },
            { scaleY: (1 - pickup.value * 0.02) * interpolate(morph.value, [0, 1], [1, TAB_HEIGHT / Math.max(1, panelHeight)]) },
        ],
    }));
    const contentMotion = useAnimatedStyle(() => ({ opacity: interpolate(morph.value, [0, 0.6, 1], [1, 0.7, 0]) }));
    const railMotion = useAnimatedStyle(() => ({
        opacity: interpolate(morph.value, [0, 0.7, 1], [0, 0, 1]),
        transform: [{ translateY: -Math.max(-y.value, keyboardInset?.value ?? 0) }, { scaleY: interpolate(morph.value, [0, 1], [0.5, 1]) }],
    }));

    return <View pointerEvents="box-none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: COMPOSER_EDGE_GAP, zIndex: 20 }}>
        <GestureDetector gesture={pan} touchAction={editing ? 'auto' : 'none'}>
            <Animated.View
                testID="floating-composer-panel"
                pointerEvents={tucked || phase === 'expanding' ? 'none' : 'auto'}
                accessibilityElementsHidden={tucked}
                importantForAccessibility={tucked ? 'no-hide-descendants' : 'auto'}
                accessibilityHint={t('session.composerDragHint')}
                style={[{ position: 'absolute', width: panelWidth, alignSelf: 'center', bottom: 0,
                    borderRadius: 24,
                    borderWidth: 1, borderColor: theme.colors.divider,
                    shadowColor: theme.colors.shadow.color, shadowOffset: { width: 0, height: 6 },
                    shadowOpacity: phase === 'dragging' ? 0.22 : 0.12, shadowRadius: phase === 'dragging' ? 18 : 10,
                    elevation: phase === 'dragging' ? 12 : 5,
                }, panelMotion]}
                onLayout={event => { if (event.nativeEvent.layout.height > 0) setPanelHeight(event.nativeEvent.layout.height); }}
            >
                <Animated.View style={contentMotion}>
                    <ComposerFocusGuard hidden={tucked || phase === 'expanding'}>
                    <FloatingComposerRevealContext.Provider value={expand}>
                        <FloatingComposerCollapseContext.Provider value={() => dock()}>
                            <FloatingComposerEditingContext.Provider value={setEditing}>
                                <FloatingComposerPanContext.Provider value={pan}>
                                    <FloatingComposerDragActiveContext.Provider value={phase === 'dragging'}>{children}</FloatingComposerDragActiveContext.Provider>
                                </FloatingComposerPanContext.Provider>
                            </FloatingComposerEditingContext.Provider>
                        </FloatingComposerCollapseContext.Provider>
                    </FloatingComposerRevealContext.Provider>
                    </ComposerFocusGuard>
                </Animated.View>
            </Animated.View>
        </GestureDetector>
        <Animated.View aria-hidden={phase !== 'docked'} pointerEvents={phase === 'docked' ? 'box-none' : 'none'} style={[{
            position: 'absolute', right: 0, bottom: Math.max(0, panelHeight / 2 - 32), width: 44, height: 64,
        }, railMotion]}>
            <Pressable testID="floating-composer-expand" accessibilityRole="button" accessibilityLabel={t('session.composerExpand')}
                accessibilityElementsHidden={phase !== 'docked'} importantForAccessibility={phase === 'docked' ? 'auto' : 'no-hide-descendants'}
                disabled={phase !== 'docked'} hitSlop={{ left: 16, top: 4, bottom: 4 }} onPress={() => expand()}
                style={{ flex: 1, alignItems: 'flex-end', justifyContent: 'center', paddingRight: 0 }}>
                {({ pressed }) => <View style={{ width: TAB_WIDTH, height: TAB_HEIGHT, borderTopLeftRadius: 16, borderBottomLeftRadius: 16,
                    alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRightWidth: 0, borderColor: theme.colors.divider,
                    backgroundColor: pressed ? theme.colors.surfacePressed : theme.colors.surface }}>
                    <Ionicons name="chevron-back" size={20} color={theme.colors.textSecondary} />
                </View>}
            </Pressable>
        </Animated.View>
    </View>;
}
