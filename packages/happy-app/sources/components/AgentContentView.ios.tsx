import { FloatingComposer } from './FloatingComposer';
import { FloatingComposerInsetContext } from './FloatingComposerContext';
import { useHeaderHeight } from '@/utils/responsive';
import * as React from 'react';
import { View } from 'react-native';
import { useKeyboardState, useKeyboardHandler, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

interface AgentContentViewProps {
    input?: React.ReactNode | null;
    content?: React.ReactNode | null;
    placeholder?: React.ReactNode | null;
}

export const AgentContentView: React.FC<AgentContentViewProps> = React.memo(({ input, content, placeholder }) => {
    const safeArea = useSafeAreaInsets();
    const height = useReanimatedKeyboardAnimation();
    const headerHeight = useHeaderHeight();
    const animatedPadding = useSharedValue(0);
    useKeyboardHandler({
        onEnd(e) {
            'worklet';
            animatedPadding.value = e.progress === 1 ? (-height.height.value - safeArea.bottom) : 0;
        },
        onStart(e) {
            'worklet';
            animatedPadding.value = 0;
        },
    },[safeArea.bottom]);
    const animatedStyle = useAnimatedStyle(() => ({
        paddingTop: animatedPadding.value,
        transform: [{ translateY: height.height.value + safeArea.bottom * height.progress.value }]
    }), [safeArea.bottom]);
    const animatedInputStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: height.height.value + safeArea.bottom * height.progress.value }]
    }), [safeArea.bottom]);
    const animatePlaceholderdStyle = useAnimatedStyle(() => ({
        paddingTop: height.progress.value === 1 ? height.height.value : 0,
        transform: [{ translateY: (height.height.value  + safeArea.bottom * height.progress.value) / 2 }]
    }), [safeArea.bottom]);
    const keyboard = useKeyboardState();
    const [size, setSize] = React.useState({ width: 0, height: 0 });
    const [inset, setInset] = React.useState(0);
    return (
        <FloatingComposerInsetContext.Provider value={inset}>
        <View style={{ overflow: 'hidden', flexBasis:0, flexGrow:1 }} onLayout={event => setSize(event.nativeEvent.layout)}>
            <View style={{ flexBasis:0, flexGrow:1 }}>
                {content && (
                    <Animated.View style={[{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }, animatedStyle]}>
                        {content}
                    </Animated.View>
                )}
                {placeholder && (
                    <Animated.ScrollView 
                        style={[{ position: 'absolute', top: safeArea.top + headerHeight, left: 0, right: 0, bottom: 0 }, animatePlaceholderdStyle]}
                        contentContainerStyle={{ alignItems: 'center', justifyContent: 'center', flex: 1 }}
                        keyboardShouldPersistTaps="handled"
                        alwaysBounceVertical={false}
                    >
                        {placeholder}
                    </Animated.ScrollView>
                )}
            </View>
            <Animated.View pointerEvents="box-none" style={[{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }, animatedInputStyle]}>
                {input && <FloatingComposer width={size.width} height={Math.max(0, size.height - (keyboard.isVisible ? keyboard.height - safeArea.bottom : 0))}
                    topInset={safeArea.top + headerHeight} keyboardVisible={keyboard.isVisible} onInsetChange={setInset}>
                    {input}
                </FloatingComposer>}
            </Animated.View>
        </View>
        </FloatingComposerInsetContext.Provider>
    );
});
