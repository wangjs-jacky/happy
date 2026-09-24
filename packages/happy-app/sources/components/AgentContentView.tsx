import { FloatingComposer } from './FloatingComposer';
import { FloatingComposerInsetContext } from './FloatingComposerContext';
import { useHeaderHeight } from '@/utils/responsive';
import * as React from 'react';
import { View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

interface AgentContentViewProps {
    input?: React.ReactNode | null;
    content?: React.ReactNode | null;
    placeholder?: React.ReactNode | null;
}

export const AgentContentView: React.FC<AgentContentViewProps> = React.memo(({ input, content, placeholder }) => {
    const safeArea = useSafeAreaInsets();
    const headerHeight = useHeaderHeight();
    const state = useKeyboardState();
    const [size, setSize] = React.useState({ width: 0, height: 0 });
    const [inset, setInset] = React.useState(0);
    return (
        <FloatingComposerInsetContext.Provider value={inset}>
        <View style={{ overflow: 'hidden', flexBasis:0, flexGrow:1, paddingBottom: state.isVisible ? Math.max(0, state.height - safeArea.bottom) : 0 }}>
            <View style={{ flexBasis:0, flexGrow:1 }} onLayout={event => setSize(event.nativeEvent.layout)}>
                {content && (
                    <View style={[{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }]}>
                        {content}
                    </View>
                )}
                {placeholder && (
                    <ScrollView
                        style={[{ position: 'absolute', top: safeArea.top + headerHeight, left: 0, right: 0, bottom: 0 }]}
                        contentContainerStyle={{ alignItems: 'center', justifyContent: 'center', flex: 1 }}
                        keyboardShouldPersistTaps="handled"
                        alwaysBounceVertical={false}
                    >
                        {placeholder}
                    </ScrollView>
                )}
                {input && <FloatingComposer width={size.width} height={size.height}
                    topInset={safeArea.top + headerHeight} keyboardVisible={state.isVisible} onInsetChange={setInset}>
                    {input}
                </FloatingComposer>}
            </View>
        </View>
        </FloatingComposerInsetContext.Provider>
    );
});
