import * as React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not publish declarations.
import TestRenderer from 'react-test-renderer';
import { FloatingComposerRevealContext } from './FloatingComposerContext';
import { FloatingComposer } from './FloatingComposer';
import { clampComposerLift, shouldDockComposer } from './floatingComposerGeometry';

const mocks = vi.hoisted(() => ({ dismiss: vi.fn(), haptic: vi.fn(), keyboardWillShow: null as null | (() => void), translation: { x: 0, y: 0 } }));
vi.mock('react-native', () => ({
    View: 'View', Pressable: 'Pressable',
    Keyboard: { dismiss: mocks.dismiss, addListener: (_: string, callback: () => void) => { mocks.keyboardWillShow = callback; return { remove: vi.fn() }; } },
    Animated: { View: 'AnimatedView', subtract: (a: number, b: number) => a - b, ValueXY: class {
        x = 0; y = 0;
        setValue(value: { x: number; y: number }) { this.x = value.x; this.y = value.y; mocks.translation = value; }
    } },
}));
vi.mock('react-native-gesture-handler', () => ({
    GestureDetector: 'GestureDetector',
    Gesture: { Pan: () => {
        const gesture: Record<string, any> = { handlers: {}, config: {} };
        for (const name of ['onBegin', 'onStart', 'onUpdate', 'onEnd', 'onFinalize']) gesture[name] = (callback: unknown) => { gesture.handlers[name] = callback; return gesture; };
        for (const name of ['activateAfterLongPress', 'runOnJS', 'enabled', 'blocksExternalGesture']) gesture[name] = (value: unknown) => { gesture.config[name] = value; return gesture; };
        return gesture;
    } },
}));
vi.mock('react-native-drawer-layout', async () => ({ DrawerGestureContext: (await import('react')).createContext(null) }));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('./haptics', () => ({ hapticsLight: mocks.haptic }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: {
    surface: 'surface-token', surfacePressed: 'pressed-token', divider: 'divider-token', textLink: 'link-token', textSecondary: 'secondary-token', text: 'text-token',
} } }) }));

let renderer: any;
let mounted = 0;
let unmounted = 0;
function Draft() {
    const [text, setText] = React.useState('draft with attachment');
    React.useEffect(() => { mounted++; return () => { unmounted++; }; }, []);
    const reveal = React.useContext(FloatingComposerRevealContext);
    return React.createElement('draft', { text, setText, reveal });
}
const inset = vi.fn();
const render = (keyboardVisible = false, height = 800) => <FloatingComposer width={390} height={height} topInset={80} keyboardVisible={keyboardVisible} onInsetChange={inset}><Draft /></FloatingComposer>;
const find = (testID: string) => renderer.root.findByProps({ testID });
const gesture = () => renderer.root.findByType('GestureDetector').props.gesture;
const drag = (x: number, y: number, finish = true) => {
    const g = gesture();
    act(() => { g.handlers.onBegin(); g.handlers.onStart(); g.handlers.onUpdate({ translationX: x, translationY: y }); });
    if (finish) act(() => { g.handlers.onEnd({ translationX: x, translationY: y }); g.handlers.onFinalize(); });
};

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers(); vi.clearAllMocks(); mounted = 0; unmounted = 0;
    act(() => { renderer = TestRenderer.create(render()); });
    act(() => find('floating-composer-panel').props.onLayout({ nativeEvent: { layout: { height: 200 } } }));
});
afterEach(() => { act(() => renderer.unmount()); vi.useRealTimers(); });

describe('floating session composer', () => {
    it('requires a hold and keeps the last message clear of the panel', () => {
        expect(gesture().config.activateAfterLongPress).toBe(350);
        expect(inset).toHaveBeenLastCalledWith(208);
        expect(find('floating-composer-panel').props.pointerEvents).toBe('box-none');
    });
    it('docks right and restores the same mounted draft and attachments', () => {
        const draft = renderer.root.findByType('draft');
        act(() => draft.props.setText('unsent edit'));
        drag(200, -100);
        expect(mocks.dismiss).toHaveBeenCalledOnce();
        expect(find('floating-composer-panel').props.style.display).toBe('none');
        expect(inset).toHaveBeenLastCalledWith(52);
        act(() => find('floating-composer-expand').props.onPress());
        expect(renderer.root.findByType('draft').props.text).toBe('unsent edit');
        expect(mounted).toBe(1); expect(unmounted).toBe(0);
        expect(inset).toHaveBeenLastCalledWith(308);
    });
    it('clamps upward dragging and recomputes bounds on a smaller viewport', () => {
        drag(0, -1000);
        expect(inset).toHaveBeenLastCalledWith(720);
        act(() => renderer.update(render(false, 400)));
        expect(inset).toHaveBeenLastCalledWith(320);
        expect(find('floating-composer-panel').props.style.display).toBe('flex');
    });
    it('cancels a drag without docking or leaving a transform behind', () => {
        drag(200, -100, false);
        act(() => gesture().handlers.onFinalize());
        expect(mocks.translation).toEqual({ x: 0, y: 0 });
        expect(find('floating-composer-panel').props.style.display).toBe('flex');
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('suppresses drag-release clicks but allows later collapse while typing', () => {
        drag(0, -100);
        act(() => find('floating-composer-handle').props.onPress());
        expect(find('floating-composer-panel').props.style.display).toBe('flex');
        act(() => { vi.advanceTimersByTime(300); renderer.update(render(true)); });
        expect(gesture().config.enabled).toBe(false);
        expect(inset).toHaveBeenLastCalledWith(208);
        act(() => find('floating-composer-handle').props.onPress());
        expect(find('floating-composer-panel').props.style.display).toBe('none');
    });
    it('clears a raised position before the iOS keyboard animates', () => {
        drag(0, -100);
        act(() => mocks.keyboardWillShow?.());
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('reveals the composer before focusing a programmatically inserted reply', () => {
        act(() => find('floating-composer-handle').props.onPress());
        const focus = vi.fn();
        act(() => renderer.root.findByType('draft').props.reveal(focus));
        expect(find('floating-composer-panel').props.style.display).toBe('flex');
        expect(focus).toHaveBeenCalledOnce();
        expect(mounted).toBe(1);
    });
    it('ignores a zero layout measurement while hidden', () => {
        act(() => find('floating-composer-handle').props.onPress());
        act(() => find('floating-composer-panel').props.onLayout({ nativeEvent: { layout: { height: 0 } } }));
        act(() => find('floating-composer-expand').props.onPress());
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('provides accessible collapse and themed pressed feedback', () => {
        const handle = find('floating-composer-handle');
        expect(handle.props.style({ pressed: true }).backgroundColor).toBe('pressed-token');
        act(() => handle.props.onAccessibilityTap());
        expect(find('floating-composer-panel').props.importantForAccessibility).toBe('no-hide-descendants');
        expect(find('floating-composer-expand').props.accessibilityRole).toBe('button');
    });
});

it('never permits negative lift or docking before measurement', () => {
    expect(clampComposerLift(-100, 800, 200, 80)).toBe(0);
    expect(clampComposerLift(100, 150, 200, 80)).toBe(0);
    expect(shouldDockComposer(200, 0)).toBe(false);
    expect(shouldDockComposer(-200, 390)).toBe(false);
    expect(shouldDockComposer(20, 390)).toBe(false);
});
