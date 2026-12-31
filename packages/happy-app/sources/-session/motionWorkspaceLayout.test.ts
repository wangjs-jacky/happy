import { describe, expect, it } from 'vitest';
import { getMotionWorkspaceLayout } from './motionWorkspaceLayout';

describe('film workspace allocation', () => {
    it('gives the film the main space while keeping a readable companion conversation', () => {
        expect(getMotionWorkspaceLayout(1897, 430)).toEqual({ chatWidth: 430, chatMaximumWidth: 1407, chatCollapsed: false });
        expect(getMotionWorkspaceLayout(1040, 2000)).toEqual({ chatWidth: 390, chatMaximumWidth: 550, chatCollapsed: false });
        expect(getMotionWorkspaceLayout(1240, 1200)).toEqual({ chatWidth: 486, chatMaximumWidth: 750, chatCollapsed: false });
    });
    it('lets a manual resize shrink the film to 480 without the initial proportional reserve', () => {
        expect(getMotionWorkspaceLayout(1897, 1800, undefined, true)).toEqual({ chatWidth: 1407, chatMaximumWidth: 1407, chatCollapsed: false });
        expect(getMotionWorkspaceLayout(1240, 750, undefined, true).chatWidth).toBe(750);
    });
    it('starts the film at full width when a split cannot fit and permits explicitly restoring the conversation', () => {
        expect(getMotionWorkspaceLayout(900, 430)).toEqual({ chatWidth: 310, chatMaximumWidth: 410, chatCollapsed: true });
        expect(getMotionWorkspaceLayout(900, 430, false).chatCollapsed).toBe(false);
        expect(getMotionWorkspaceLayout(1560, 430, true).chatCollapsed).toBe(true);
        expect(getMotionWorkspaceLayout(900, 410, undefined, true).chatCollapsed).toBe(true);
        expect(getMotionWorkspaceLayout(900, 410, false, true).chatWidth).toBe(410);
    });
});
