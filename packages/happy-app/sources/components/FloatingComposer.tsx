import * as React from 'react';
import { Animated, Keyboard, Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { DrawerGestureContext } from 'react-native-drawer-layout';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { ExternalHorizontalGestureContext } from './ExternalHorizontalGestureContext';
import { FloatingComposerRevealContext } from './FloatingComposerContext';
import { hapticsLight } from './haptics';
import { t } from '@/text';
import { clampComposerLift, COMPOSER_EDGE_GAP, COMPOSER_HANDLE_HEIGHT, COMPOSER_HOLD_MS, shouldDockComposer } from './floatingComposerGeometry';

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
    const [collapsed, setCollapsed] = React.useState(false);
    const [panelHeight, setPanelHeight] = React.useState(0);
    const [lift, setLift] = React.useState(0);
    const [dragging, setDragging] = React.useState(false);
    const [dockReady, setDockReady] = React.useState(false);
    const translation = React.useRef(new Animated.ValueXY()).current;
    const safeLift = keyboardVisible ? 0 : clampComposerLift(lift, height, panelHeight, topInset);
    const dragStart = React.useRef(0);
    const suppressPressUntil = React.useRef(0);
    const collapse = React.useCallback(() => {
        Keyboard.dismiss();
        setCollapsed(true);
        translation.setValue({ x: 0, y: 0 });
    }, [translation]);
    React.useEffect(() => {
        onInsetChange(collapsed ? COMPOSER_HANDLE_HEIGHT + COMPOSER_EDGE_GAP : panelHeight + safeLift + COMPOSER_EDGE_GAP);
    }, [collapsed, panelHeight, safeLift, onInsetChange]);
    React.useEffect(() => {
        // Opening a keyboard programmatically must never focus an invisible composer.
        if (keyboardVisible) setCollapsed(false);
        translation.setValue({ x: 0, y: 0 });
        setDragging(false);
        setDockReady(false);
    }, [width, height, keyboardVisible, translation]);

    React.useEffect(() => {
        const subscription = Keyboard.addListener('keyboardWillShow', () => setLift(0));
        return () => subscription.remove();
    }, []);

    const pendingFocus = React.useRef<(() => void) | null>(null);
    const reveal = React.useCallback((focus: () => void) => {
        if (!collapsed) { focus(); return; }
        pendingFocus.current = focus;
        setCollapsed(false);
    }, [collapsed]);
    React.useLayoutEffect(() => {
        if (!collapsed && pendingFocus.current) {
            const focus = pendingFocus.current;
            pendingFocus.current = null;
            focus();
        }
    }, [collapsed]);

    const pan = React.useMemo(() => {
        const gesture = Gesture.Pan().activateAfterLongPress(COMPOSER_HOLD_MS).runOnJS(true)
            .enabled(!keyboardVisible)
            .onBegin(() => { dragStart.current = safeLift; suppressPressUntil.current = 0; })
            .onStart(() => { suppressPressUntil.current = Number.POSITIVE_INFINITY; setDragging(true); hapticsLight(); })
            .onUpdate(event => {
                const nextLift = clampComposerLift(dragStart.current - event.translationY, height, panelHeight, topInset);
                translation.setValue({ x: Math.max(0, event.translationX), y: dragStart.current - nextLift });
                setDockReady(shouldDockComposer(event.translationX, width));
            })
            .onEnd(event => {
                setLift(clampComposerLift(dragStart.current - event.translationY, height, panelHeight, topInset));
                if (shouldDockComposer(event.translationX, width)) collapse();
            })
            .onFinalize(() => {
                if (suppressPressUntil.current) suppressPressUntil.current = Date.now() + 250;
                setDragging(false);
                setDockReady(false);
                translation.setValue({ x: 0, y: 0 });
            });
        const blockers = drawerPan ? [drawerPan, ...externalGestures] : externalGestures;
        if (blockers.length) gesture.blocksExternalGesture(...blockers);
        return gesture;
    }, [keyboardVisible, safeLift, height, panelHeight, topInset, translation, width, collapse, drawerPan, externalGestures]);

    return <View pointerEvents="box-none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: COMPOSER_EDGE_GAP, zIndex: 20 }}>
        <Animated.View
            testID="floating-composer-panel"
            pointerEvents={collapsed ? 'none' : 'box-none'}
            accessibilityElementsHidden={collapsed}
            importantForAccessibility={collapsed ? 'no-hide-descendants' : 'auto'}
            // Keep the input mounted: drafts, attachments and native selection survive docking.
            style={{ position: 'absolute', left: 0, right: 0, bottom: 0, display: collapsed ? 'none' : 'flex', transform: [{ translateX: translation.x }, { translateY: Animated.subtract(translation.y, safeLift) }] }}
            onLayout={event => { if (event.nativeEvent.layout.height > 0) setPanelHeight(event.nativeEvent.layout.height); }}
        >
            <FloatingComposerRevealContext.Provider value={reveal}>{children}</FloatingComposerRevealContext.Provider>
            <GestureDetector gesture={pan}>
                <Pressable
                    testID="floating-composer-handle"
                    accessibilityRole="button"
                    accessibilityLabel={t('session.composerCollapse')}
                    accessibilityHint={t('session.composerDragHint')}
                    onAccessibilityTap={collapse}
                    onPress={() => { if (Date.now() >= suppressPressUntil.current) collapse(); }}
                    style={({ pressed }) => ({ alignSelf: 'center', minWidth: 96, height: COMPOSER_HANDLE_HEIGHT, alignItems: 'center', justifyContent: 'center', borderRadius: 22, backgroundColor: pressed || dragging ? theme.colors.surfacePressed : theme.colors.surface, borderWidth: 1, borderColor: dockReady ? theme.colors.textLink : theme.colors.divider })}
                >
                    <View style={{ width: dockReady ? 56 : 36, height: 4, borderRadius: 2, backgroundColor: dragging ? theme.colors.textLink : theme.colors.textSecondary }} />
                </Pressable>
            </GestureDetector>
        </Animated.View>
        {collapsed && <Pressable
            testID="floating-composer-expand"
            accessibilityRole="button"
            accessibilityLabel={t('session.composerExpand')}
            onPress={() => { suppressPressUntil.current = 0; setCollapsed(false); }}
            style={({ pressed }) => ({ position: 'absolute', right: 0, bottom: safeLift, width: 44, height: 48, borderTopLeftRadius: 24, borderBottomLeftRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? theme.colors.surfacePressed : theme.colors.surface, borderWidth: 1, borderColor: theme.colors.divider })}
        ><Ionicons name="create-outline" size={22} color={theme.colors.text} /></Pressable>}
    </View>;
}
