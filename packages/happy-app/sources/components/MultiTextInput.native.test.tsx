import * as React from 'react';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not publish declarations.
import TestRenderer from 'react-test-renderer';
import { MultiTextInput } from './MultiTextInput';
import { FloatingComposerDragActiveContext, FloatingComposerPanContext } from './FloatingComposerContext';

vi.mock('react-native', () => ({ View: 'View', Text: 'Text', TextInput: 'TextInput', Platform: { OS: 'android' } }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: { input: { text: 'text', placeholder: 'placeholder' } } } }) }));
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
vi.mock('react-native-gesture-handler', () => ({
    GestureDetector: 'GestureDetector',
    Gesture: { Native: () => {
        const gesture: any = { config: {} };
        gesture.simultaneousWithExternalGesture = (pan: unknown) => { gesture.config.pan = pan; return gesture; };
        gesture.enabled = (enabled: boolean) => { gesture.config.enabled = enabled; return gesture; };
        return gesture;
    } },
}));

it('cancels native tap recognition only while the card owns the drag, preserving the draft', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pan = {} as import('react-native-gesture-handler').PanGesture;
    const render = (dragging: boolean) => <FloatingComposerPanContext.Provider value={pan}>
        <FloatingComposerDragActiveContext.Provider value={dragging}>
            <MultiTextInput defaultValue="unsent draft" />
        </FloatingComposerDragActiveContext.Provider>
    </FloatingComposerPanContext.Provider>;
    let renderer: any;
    act(() => { renderer = TestRenderer.create(render(false)); });
    const input = renderer.root.findByType('TextInput');
    const config = () => renderer.root.findByType('GestureDetector').props.gesture.config;
    expect(config()).toEqual({ pan, enabled: true });
    act(() => renderer.update(render(true)));
    expect(config().enabled).toBe(false);
    expect(renderer.root.findByType('TextInput')).toBe(input);
    expect(input.props.value).toBe('unsent draft');
    act(() => renderer.update(render(false)));
    expect(config().enabled).toBe(true);
    act(() => renderer.unmount());
    quiet.mockRestore();
});
