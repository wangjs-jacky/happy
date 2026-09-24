import * as React from 'react';
import { Keyboard, Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { DrawerGestureContext } from 'react-native-drawer-layout';
import Animated, { interpolate, interpolateColor, runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { useUnistyles } from 'react-native-unistyles';
import { ExternalHorizontalGestureContext } from './ExternalHorizontalGestureContext';
import { FloatingComposerCollapseContext, FloatingComposerEditingContext, FloatingComposerRevealContext } from './FloatingComposerContext';
import { hapticsLight } from './haptics';
import { layout } from './layout';
import { t } from '@/text';
import { clampComposerLift, COMPOSER_EDGE_GAP, COMPOSER_HOLD_MS, shouldDockComposer } from './floatingComposerGeometry';

const FOLLOW = { damping: 32, stiffness: 650, mass: 0.55 };
const SETTLE = { damping: 24, stiffness: 280, mass: 0.8 };
const LINE_HEIGHT = 44;
const LINE_WIDTH = 5;
type Phase = 'expanded' | 'dragging' | 'docking' | 'docked' | 'expanding';

export function FloatingComposer({ children, width, height, topInset, keyboardVisible, onInsetChange }: {
    children: React.ReactNode;
    width: number;
    height: number;
    topInset: number;
    keyboardVisible: boolean;
    onInsetChange: (height: number) => void;
}) {
    const { theme } = useUnistyles();
    const drawerPan = React.useContext(DrawerGestureContext);
    const externalGestures = React.useContext(ExternalHorizontalGestureContext);
    const [phase, setPhase] = React.useState<Phase>('expanded');
    const [editing, setEditing] = React.useState(false);
    const [panelHeight, setPanelHeight] = React.useState(0);
    const [lift, setLift] = React.useState(0);
    const safeLift = keyboardVisible ? 0 : clampComposerLift(lift, height, panelHeight, topInset);
    const panelWidth = Math.min(Math.max(0, width - 24), layout.maxWidth);
    const dockX = width / 2 - COMPOSER_EDGE_GAP - LINE_WIDTH / 2;
    const x = useSharedValue(0);
    const y = useSharedValue(0);
    const pickup = useSharedValue(0);
    const morph = useSharedValue(0);
    const lean = useSharedValue(0);
    const startLift = useSharedValue(0);
    const active = useSharedValue(false);
    const phaseRef = React.useRef(phase);
    phaseRef.current = phase;
    const pendingFocus = React.useRef<(() => void) | null>(null);
    const generation = React.useRef(0);
    const tucked = phase === 'docking' || phase === 'docked';

    React.useEffect(() => {
        // A side rail must not reserve a bottom toolbar's worth of reading space.
        onInsetChange(tucked ? COMPOSER_EDGE_GAP : panelHeight + safeLift + COMPOSER_EDGE_GAP);
    }, [tucked, panelHeight, safeLift, onInsetChange]);

    const finishExpansion = React.useCallback((token: number) => {
        if (generation.current !== token) return;
        setPhase('expanded');
        const focus = pendingFocus.current;
        pendingFocus.current = null;
        focus?.();
    }, []);
    const expand = React.useCallback((focus?: () => void) => {
        if (phaseRef.current === 'expanded') { focus?.(); return; }
        pendingFocus.current = focus ?? null;
        setPhase('expanding');
    }, []);
    React.useLayoutEffect(() => {
        if (phase !== 'expanding') return;
        const token = ++generation.current;
        x.value = withSpring(0, SETTLE);
        y.value = withSpring(-safeLift, SETTLE);
        pickup.value = withSpring(0, SETTLE);
        lean.value = withSpring(0, SETTLE);
        morph.value = withTiming(0, { duration: 280 }, finished => {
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
        x.value = withSpring(dockX, SETTLE);
        y.value = withSpring(-nextLift, SETTLE);
        pickup.value = withSpring(0, SETTLE);
        lean.value = withSpring(0, SETTLE);
        morph.value = withTiming(1, { duration: 300 }, finished => {
            if (finished) runOnJS(finishDock)(token);
        });
    }, [safeLift, dockX, x, y, pickup, lean, morph, finishDock]);
    const beginDrag = React.useCallback(() => {
        ++generation.current;
        setPhase('dragging');
        hapticsLight();
    }, []);
    const settle = React.useCallback((dx: number, dy: number, cancelled: boolean) => {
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
        // Resize/keyboard changes re-bound the parked position without teleporting.
        if (phaseRef.current === 'dragging') return;
        y.value = withSpring(-safeLift, SETTLE);
        if (phaseRef.current === 'docked') x.value = withSpring(dockX, SETTLE);
        if (keyboardVisible && phaseRef.current === 'docked') expand();
    }, [safeLift, keyboardVisible, dockX, phase, y, x, expand]);
    React.useEffect(() => {
        const subscription = Keyboard.addListener('keyboardWillShow', () => setLift(0));
        return () => subscription.remove();
    }, []);

    const dragEnabled = !editing && !keyboardVisible && (phase === 'expanded' || phase === 'dragging');
    const pan = React.useMemo(() => {
        const gesture = Gesture.Pan().activateAfterLongPress(COMPOSER_HOLD_MS)
            .enabled(dragEnabled)
            .onStart(() => {
                active.value = true;
                startLift.value = safeLift;
                pickup.value = withSpring(1, FOLLOW);
                runOnJS(beginDrag)();
            })
            .onUpdate(event => {
                // All per-frame motion runs on the UI thread. A short spring lag and
                // slight tilt make the card follow the finger without moving the text.
                x.value = withSpring(Math.max(-32, Math.min(width / 2, event.translationX)), FOLLOW);
                const nextLift = clampComposerLift(startLift.value - event.translationY, height, panelHeight, topInset);
                y.value = withSpring(-nextLift, FOLLOW);
                lean.value = withSpring(Math.max(-1.8, Math.min(1.8, event.velocityX / 900)), FOLLOW);
            })
            .onEnd(event => {
                active.value = false;
                runOnJS(settle)(event.translationX, event.translationY, false);
            })
            .onFinalize(() => {
                if (active.value) { active.value = false; runOnJS(settle)(0, 0, true); }
            });
        const blockers = drawerPan ? [drawerPan, ...externalGestures] : externalGestures;
        if (blockers.length) gesture.blocksExternalGesture(...blockers);
        return gesture;
    }, [dragEnabled, safeLift, width, height, panelHeight, topInset, x, y, pickup, lean, active, startLift, beginDrag, settle, drawerPan, externalGestures]);

    const panelMotion = useAnimatedStyle(() => ({
        opacity: interpolate(morph.value, [0, 0.8, 1], [1, 1, 0]),
        backgroundColor: interpolateColor(morph.value, [0, 1], [theme.colors.input.background, theme.colors.textSecondary]),
        transform: [
            { translateX: x.value }, { translateY: y.value }, { rotateZ: `${lean.value}deg` },
            { scaleX: (1 - pickup.value * 0.04) * interpolate(morph.value, [0, 1], [1, LINE_WIDTH / Math.max(1, panelWidth)]) },
            { scaleY: (1 - pickup.value * 0.04) * interpolate(morph.value, [0, 1], [1, LINE_HEIGHT / Math.max(1, panelHeight)]) },
        ],
    }));
    const contentMotion = useAnimatedStyle(() => ({ opacity: interpolate(morph.value, [0, 0.35, 1], [1, 0, 0]) }));
    const railMotion = useAnimatedStyle(() => ({
        opacity: interpolate(morph.value, [0, 0.7, 1], [0, 0, 1]),
        transform: [{ translateY: y.value }, { scaleY: interpolate(morph.value, [0, 1], [0.5, 1]) }],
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
                    display: phase === 'docked' ? 'none' : 'flex', borderRadius: 24,
                    borderWidth: 1, borderColor: theme.colors.divider,
                    shadowColor: theme.colors.shadow.color, shadowOffset: { width: 0, height: 6 },
                    shadowOpacity: phase === 'dragging' ? 0.22 : 0.12, shadowRadius: phase === 'dragging' ? 18 : 10,
                    elevation: phase === 'dragging' ? 12 : 5,
                }, panelMotion]}
                onLayout={event => { if (event.nativeEvent.layout.height > 0) setPanelHeight(event.nativeEvent.layout.height); }}
            >
                <Animated.View style={contentMotion}>
                    <FloatingComposerRevealContext.Provider value={expand}>
                        <FloatingComposerCollapseContext.Provider value={() => dock()}>
                            <FloatingComposerEditingContext.Provider value={setEditing}>{children}</FloatingComposerEditingContext.Provider>
                        </FloatingComposerCollapseContext.Provider>
                    </FloatingComposerRevealContext.Provider>
                </Animated.View>
            </Animated.View>
        </GestureDetector>
        <Animated.View aria-hidden={phase !== 'docked'} pointerEvents={phase === 'docked' ? 'box-none' : 'none'} style={[{
            position: 'absolute', right: 0, bottom: Math.max(0, panelHeight / 2 - 32), width: 44, height: 64,
        }, railMotion]}>
            <Pressable testID="floating-composer-expand" accessibilityRole="button" accessibilityLabel={t('session.composerExpand')}
                accessibilityElementsHidden={phase !== 'docked'} importantForAccessibility={phase === 'docked' ? 'auto' : 'no-hide-descendants'}
                disabled={phase !== 'docked'} hitSlop={{ left: 16, top: 4, bottom: 4 }} onPress={() => expand()}
                style={{ flex: 1, alignItems: 'flex-end', justifyContent: 'center', paddingRight: COMPOSER_EDGE_GAP }}>
                {({ pressed }) => <View style={{ width: LINE_WIDTH, height: LINE_HEIGHT, borderRadius: LINE_WIDTH / 2,
                    backgroundColor: pressed ? theme.colors.text : theme.colors.textSecondary }} />}
            </Pressable>
        </Animated.View>
    </View>;
}
