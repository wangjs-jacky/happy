import * as React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not publish declarations.
import TestRenderer from 'react-test-renderer';
import { FloatingComposerCollapseContext, FloatingComposerEditingContext, FloatingComposerRevealContext } from './FloatingComposerContext';
import { FloatingComposer } from './FloatingComposer';
import { clampComposerLift, shouldDockComposer } from './floatingComposerGeometry';

const mocks = vi.hoisted(() => ({ dismiss: vi.fn(), haptic: vi.fn(), keyboardWillShow: null as null | (() => void), springs: [] as number[], timings: [] as number[] }));
vi.mock('react-native', () => ({
    View: 'View', Pressable: 'Pressable',
    Keyboard: { dismiss: mocks.dismiss, addListener: (_: string, callback: () => void) => { mocks.keyboardWillShow = callback; return { remove: vi.fn() }; } },
}));
vi.mock('react-native-reanimated', async () => {
    const ReactModule = await import('react');
    return {
        default: { View: 'AnimatedView' },
        useSharedValue: (value: unknown) => ReactModule.useRef({ value }).current,
        useAnimatedStyle: (factory: () => object) => factory,
        runOnJS: (callback: unknown) => callback,
        withSpring: (value: number) => { mocks.springs.push(value); return value; },
        withTiming: (value: number, config: { duration: number }, callback?: (finished: boolean) => void) => {
            mocks.timings.push(value);
            if (callback) setTimeout(() => callback(true), config.duration);
            return value;
        },
        interpolate: (value: number, input: number[], output: number[]) => {
            for (let i = 1; i < input.length; i++) if (value <= input[i]) return output[i - 1] + (output[i] - output[i - 1]) * ((value - input[i - 1]) / (input[i] - input[i - 1]));
            return output.at(-1);
        },
        interpolateColor: (_: number, __: number[], output: string[]) => output[0],
    };
});
vi.mock('./layout', () => ({ layout: { maxWidth: 800 } }));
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
    input: { background: 'input-token' }, shadow: { color: 'shadow-token' }, surface: 'surface-token', surfacePressed: 'pressed-token', divider: 'divider-token', textLink: 'link-token', textSecondary: 'secondary-token', text: 'text-token',
} } }) }));

let renderer: any;
let mounted = 0;
let unmounted = 0;
function Draft() {
    const [text, setText] = React.useState('draft with attachment');
    React.useEffect(() => { mounted++; return () => { unmounted++; }; }, []);
    const reveal = React.useContext(FloatingComposerRevealContext);
    const collapse = React.useContext(FloatingComposerCollapseContext);
    const setEditing = React.useContext(FloatingComposerEditingContext);
    return React.createElement('draft', { text, setText, reveal, collapse, setEditing });
}
const inset = vi.fn();
const render = (keyboardVisible = false, height = 800) => <FloatingComposer width={390} height={height} topInset={80} keyboardVisible={keyboardVisible} onInsetChange={inset}><Draft /></FloatingComposer>;
const find = (testID: string) => renderer.root.findByProps({ testID });
const gesture = () => renderer.root.findByType('GestureDetector').props.gesture;
const drag = (x: number, y: number, finish = true) => {
    const g = gesture();
    act(() => { g.handlers.onStart(); g.handlers.onUpdate({ translationX: x, translationY: y, velocityX: 100 }); });
    if (finish) act(() => { g.handlers.onEnd({ translationX: x, translationY: y }); g.handlers.onFinalize(); });
};

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers(); vi.clearAllMocks(); mocks.springs = []; mocks.timings = []; mounted = 0; unmounted = 0;
    act(() => { renderer = TestRenderer.create(render()); });
    act(() => find('floating-composer-panel').props.onLayout({ nativeEvent: { layout: { height: 200 } } }));
});
afterEach(() => { act(() => renderer.unmount()); vi.useRealTimers(); });

const panelStyle = () => find('floating-composer-panel').props.style[0];
const panelMotion = () => find('floating-composer-panel').props.style[1]();
const finishMotion = () => act(() => { vi.advanceTimersByTime(350); });
const dockAccessibly = () => act(() => renderer.root.findByType('draft').props.collapse());

describe('floating session composer', () => {
    it('makes the entire card draggable without a separate bottom handle', () => {
        expect(gesture().config.activateAfterLongPress).toBe(350);
        expect(gesture().config.runOnJS).toBeUndefined();
        expect(renderer.root.findByType('GestureDetector').findByProps({ testID: 'floating-composer-panel' })).toBeTruthy();
        expect(renderer.root.findAllByProps({ testID: 'floating-composer-handle' })).toHaveLength(0);
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('animates to a side rail before hiding the same mounted draft', () => {
        const draft = renderer.root.findByType('draft');
        act(() => draft.props.setText('unsent edit'));
        drag(200, -100);
        expect(mocks.dismiss).toHaveBeenCalledOnce();
        expect(panelStyle().display).toBe('flex');
        expect(mocks.timings).toContain(1);
        expect(find('floating-composer-panel').props.pointerEvents).toBe('none');
        expect(inset).toHaveBeenLastCalledWith(8);
        finishMotion();
        expect(panelStyle().display).toBe('none');
        act(() => find('floating-composer-expand').props.onPress());
        expect(panelStyle().display).toBe('flex');
        expect(mocks.timings).toContain(0);
        finishMotion();
        expect(renderer.root.findByType('draft').props.text).toBe('unsent edit');
        expect(mounted).toBe(1); expect(unmounted).toBe(0);
        expect(inset).toHaveBeenLastCalledWith(308);
    });
    it('spring-follows both axes and settles without docking away from the edge', () => {
        drag(60, -100, false);
        expect(mocks.springs).toContain(60);
        expect(mocks.springs).toContain(-100);
        act(() => { gesture().handlers.onEnd({ translationX: 60, translationY: -100 }); gesture().handlers.onFinalize(); });
        expect(panelMotion().transform[0]).toEqual({ translateX: 0 });
        expect(panelMotion().transform[1]).toEqual({ translateY: -100 });
        expect(panelStyle().display).toBe('flex');
        expect(mocks.timings).not.toContain(1);
    });
    it('clamps upward dragging and recomputes bounds on a smaller viewport', () => {
        drag(0, -1000);
        expect(inset).toHaveBeenLastCalledWith(720);
        act(() => renderer.update(render(false, 400)));
        expect(inset).toHaveBeenLastCalledWith(320);
    });
    it('cancels a drag with a spring return and without docking', () => {
        drag(200, -100, false);
        act(() => gesture().handlers.onFinalize());
        expect(panelMotion().transform[0]).toEqual({ translateX: 0 });
        expect(panelMotion().transform[1].translateY).toBeCloseTo(0);
        expect(panelStyle().display).toBe('flex');
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('lets focused text editing keep its native long-press selection', () => {
        act(() => renderer.update(render(true)));
        expect(gesture().config.enabled).toBe(false);
    });
    it('clears a raised position before the iOS keyboard animates', () => {
        drag(0, -100);
        act(() => mocks.keyboardWillShow?.());
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('reveals and completes the animation before focusing an inserted reply', () => {
        dockAccessibly(); finishMotion();
        const focus = vi.fn();
        act(() => renderer.root.findByType('draft').props.reveal(focus));
        expect(panelStyle().display).toBe('flex');
        expect(focus).not.toHaveBeenCalled();
        finishMotion();
        expect(focus).toHaveBeenCalledOnce();
        expect(mounted).toBe(1);
    });
    it('a reveal during docking cannot be hidden by the stale docking callback', () => {
        dockAccessibly();
        const focus = vi.fn();
        act(() => renderer.root.findByType('draft').props.reveal(focus));
        finishMotion();
        expect(panelStyle().display).toBe('flex');
        expect(focus).toHaveBeenCalledOnce();
    });
    it('ignores zero layout measurements while docked', () => {
        dockAccessibly(); finishMotion();
        act(() => find('floating-composer-panel').props.onLayout({ nativeEvent: { layout: { height: 0 } } }));
        act(() => find('floating-composer-expand').props.onPress()); finishMotion();
        expect(inset).toHaveBeenLastCalledWith(208);
    });
    it('renders just a themed vertical line with a larger transparent hit target', () => {
        dockAccessibly(); finishMotion();
        const rail = find('floating-composer-expand');
        const line = rail.props.children({ pressed: false });
        expect(line.props.style.width).toBe(5);
        expect(line.props.style.height).toBe(44);
        expect(line.props.style.backgroundColor).toBe('secondary-token');
        expect(rail.props.hitSlop.left).toBe(16);
        expect(find('floating-composer-panel').props.importantForAccessibility).toBe('no-hide-descendants');
    });
});

it('never permits negative lift or docking before measurement', () => {
    expect(clampComposerLift(-100, 800, 200, 80)).toBe(0);
    expect(clampComposerLift(100, 150, 200, 80)).toBe(0);
    expect(shouldDockComposer(200, 0)).toBe(false);
    expect(shouldDockComposer(-200, 390)).toBe(false);
    expect(shouldDockComposer(20, 390)).toBe(false);
});


it('gives focused web editing exclusive ownership of touch scrolling', () => {
    act(() => renderer.root.findByType('draft').props.setEditing(true));
    expect(gesture().config.enabled).toBe(false);
    expect(renderer.root.findByType('GestureDetector').props.touchAction).toBe('auto');
    act(() => renderer.root.findByType('draft').props.setEditing(false));
    expect(gesture().config.enabled).toBe(true);
    expect(renderer.root.findByType('GestureDetector').props.touchAction).toBe('none');
});
