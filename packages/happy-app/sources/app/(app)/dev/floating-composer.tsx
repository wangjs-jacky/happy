import * as React from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { AgentContentView } from '@/components/AgentContentView';
import { FloatingComposerInsetContext } from '@/components/FloatingComposerContext';
import { MessageComposer } from '@/components/MessageComposer';

function ReadingSample() {
    const inset = React.useContext(FloatingComposerInsetContext);
    const { theme } = useUnistyles();
    return <ScrollView testID="floating-demo-transcript" contentContainerStyle={{ paddingTop: 80, paddingHorizontal: 20, paddingBottom: inset }}>
        {Array.from({ length: 24 }, (_, i) => <View key={i} style={{ paddingVertical: 20, borderBottomWidth: 1, borderBottomColor: theme.colors.divider }}>
            <Text style={{ color: theme.colors.text, fontSize: 18 }}>Reading sample {i + 1}</Text>
            <Text style={{ color: theme.colors.textSecondary, lineHeight: 24 }}>The conversation continues underneath the floating input. Hold the input card, move it up, or drag it to the right edge to keep reading.</Text>
        </View>)}
    </ScrollView>;
}

// Uses the production layout, gestures and composer. Sending stays local.
export default function FloatingComposerDemo() {
    const [sent, setSent] = React.useState(0);
    return <AgentContentView content={<ReadingSample />} input={<>
        {sent > 0 && <Text accessibilityLiveRegion="polite">Local send: {sent}</Text>}
        <MessageComposer floating mode="home" initialValue="" placeholder="Draft stays here when collapsed" onSend={() => setSent(value => value + 1)} />
    </>} />;
}
