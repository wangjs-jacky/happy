import * as React from 'react';
import { View } from 'react-native';
import { useKeyboardState, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle, useDerivedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@/utils/responsive';
import { FloatingComposer } from './FloatingComposer';
import { FloatingComposerInsetContext } from './FloatingComposerContext';

interface AgentContentViewProps {
    input?: React.ReactNode | null;
    content?: React.ReactNode | null;
    placeholder?: React.ReactNode | null;
}

export const AgentContentView = React.memo(({ input, content, placeholder }: AgentContentViewProps) => {
    const safeArea = useSafeAreaInsets();
    const headerHeight = useHeaderHeight();
    const keyboard = useReanimatedKeyboardAnimation();
    const state = useKeyboardState();
    const [size, setSize] = React.useState({ width: 0, height: 0 });
    const [inset, setInset] = React.useState(0);
    // KeyboardProvider keeps the native root edge-to-edge. Do not resize or
    // translate the composer parent: it always uses this full-height coordinate space.
    const keyboardInset = useDerivedValue(() => Math.max(0, -keyboard.height.value - safeArea.bottom * keyboard.progress.value));
    const contentMotion = useAnimatedStyle(() => ({ paddingBottom: keyboardInset.value }));
    const placeholderMotion = useAnimatedStyle(() => ({ bottom: keyboardInset.value }));

    return <FloatingComposerInsetContext.Provider value={inset}>
        <View style={{ flex: 1, overflow: 'hidden' }} onLayout={event => setSize(event.nativeEvent.layout)}>
            {content && <Animated.View testID="session-keyboard-content" style={[
                { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }, contentMotion,
            ]}>{content}</Animated.View>}
            {placeholder && <Animated.ScrollView style={[
                { position: 'absolute', top: safeArea.top + headerHeight, left: 0, right: 0, bottom: 0 }, placeholderMotion,
            ]} contentContainerStyle={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center' }}
                keyboardShouldPersistTaps="handled" alwaysBounceVertical={false}>
                {placeholder}
            </Animated.ScrollView>}
            {input && <FloatingComposer width={size.width} height={size.height}
                topInset={safeArea.top + headerHeight} keyboardVisible={state.isVisible}
                keyboardInset={keyboardInset}
                onInsetChange={setInset}>{input}</FloatingComposer>}
        </View>
    </FloatingComposerInsetContext.Provider>;
});
