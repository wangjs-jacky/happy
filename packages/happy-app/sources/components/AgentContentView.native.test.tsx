import * as React from 'react';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not publish declarations.
import TestRenderer from 'react-test-renderer';
import { AgentContentView } from './AgentContentView.native';

const keyboard = vi.hoisted(() => ({ height: { value: 0 }, progress: { value: 0 }, state: { isVisible: false, height: 0 } }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-keyboard-controller', () => ({
    useReanimatedKeyboardAnimation: () => keyboard,
    useKeyboardState: () => keyboard.state,
}));
vi.mock('react-native-reanimated', () => ({
    default: { View: 'AnimatedView', ScrollView: 'AnimatedScrollView' },
    useAnimatedStyle: (callback: () => object) => callback,
    useDerivedValue: (callback: () => number) => ({ get value() { return callback(); } }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 20 }) }));
vi.mock('@/utils/responsive', () => ({ useHeaderHeight: () => 56 }));
vi.mock('./FloatingComposer', () => ({ FloatingComposer: 'FloatingComposer' }));

let renderer: any;
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.restoreAllMocks(); });

it('keeps the composer coordinate space fixed while keyboard frames resize only reading content', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const render = () => <AgentContentView content={React.createElement('content')} input={React.createElement('input')} />;
    act(() => { renderer = TestRenderer.create(render()); });
    const root = renderer.root.findByType('View');
    act(() => root.props.onLayout({ nativeEvent: { layout: { width: 390, height: 800 } } }));
    const composer = () => renderer.root.findByType('FloatingComposer');
    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
        keyboard.progress.value = progress;
        keyboard.height.value = -300 * progress;
        expect(composer().props.height).toBe(800);
        expect(composer().props.keyboardInset.value).toBe(280 * progress);
        const motion = renderer.root.findByProps({ testID: 'session-keyboard-content' }).props.style[1];
        expect(motion().paddingBottom).toBe(280 * progress);
    }
    keyboard.state = { isVisible: true, height: 300 };
    act(() => renderer.update(render()));
    expect(composer().props.height).toBe(800);
    expect(composer().props.keyboardInset.value).toBe(280);
    expect(root.props.style.paddingBottom).toBeUndefined();
});
