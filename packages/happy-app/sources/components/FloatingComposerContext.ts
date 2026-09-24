import { createContext } from 'react';
import type { PanGesture } from 'react-native-gesture-handler';

// Zero outside a live session (public transcripts and other embedded readers).
export const FloatingComposerInsetContext = createContext(0);

// Programmatic draft insertion (for example a suggested reply) reveals before focusing.
export const FloatingComposerRevealContext = createContext<(focus: () => void) => void>(focus => focus());

export const FloatingComposerCollapseContext = createContext<(() => void) | null>(null);

// Web text editing owns touch scrolling until the textarea loses focus.
export const FloatingComposerEditingContext = createContext<((editing: boolean) => void) | null>(null);

// Let native text selection yield to the card after a successful long press.
export const FloatingComposerPanContext = createContext<PanGesture | null>(null);

export const FloatingComposerDragActiveContext = createContext(false);
