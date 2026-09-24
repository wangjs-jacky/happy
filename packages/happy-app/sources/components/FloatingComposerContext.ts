import { createContext } from 'react';

// Zero outside a live session (public transcripts and other embedded readers).
export const FloatingComposerInsetContext = createContext(0);

// Programmatic draft insertion (for example a suggested reply) reveals before focusing.
export const FloatingComposerRevealContext = createContext<(focus: () => void) => void>(focus => focus());

export const FloatingComposerCollapseContext = createContext<(() => void) | null>(null);

// Web text editing owns touch scrolling until the textarea loses focus.
export const FloatingComposerEditingContext = createContext<((editing: boolean) => void) | null>(null);
