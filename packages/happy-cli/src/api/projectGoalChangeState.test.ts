import { describe, expect, it } from 'vitest';
import { projectGoalChangeState } from './projectGoalChangeState';

describe('project change notification scope', () => {
    it('updates goalProjectRevision while preserving existing daemon state fields', () => {
        const state = projectGoalChangeState({ status: 'running', goalProjectRevision: 'old', startedAt: 7 }, 'next-token');
        expect(state.goalProjectRevision).toBe('next-token');
        expect(state.startedAt).toBe(7);
        expect(state.status).toBe('running');
    });

    it('defaults status to running when daemon state is null', () => {
        const state = projectGoalChangeState(null, 'initial-token');
        expect(state).toEqual({ status: 'running', goalProjectRevision: 'initial-token' });
    });
});
