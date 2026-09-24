import { createContext } from 'react';

// Zero outside a live session (public transcripts and other embedded readers).
export const FloatingComposerInsetContext = createContext(0);

// Programmatic draft insertion (for example a suggested reply) reveals before focusing.
export const FloatingComposerRevealContext = createContext<(focus: () => void) => void>(focus => focus());
