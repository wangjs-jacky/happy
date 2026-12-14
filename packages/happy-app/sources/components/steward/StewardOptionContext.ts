import * as React from 'react';
import type { StewardOptionRecommendation } from '@slopus/happy-wire';

export interface StewardOptionAnsweredPayload {
    answer: string;
    responseKey?: string;
}

export interface ActiveStewardOptionRecommendation {
    messageId: string;
    recommendation: StewardOptionRecommendation;
    onOptionAnswered?: (payload: StewardOptionAnsweredPayload) => void;
}

/**
 * Provides an active Steward preference match for `<options>` on the latest
 * assistant message without prop-drilling through virtualized transcript rows.
 */
export const StewardOptionRecommendationContext = React.createContext<ActiveStewardOptionRecommendation | null>(null);
