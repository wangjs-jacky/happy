import { describe, expect, it } from 'vitest';
import {
    computeSplitLayout,
    createInitialSplitTree,
    detectSplitDropZone,
    findPaneByTabId,
    listLeaves,
    MAIN_SESSION_PANE_ID,
    MAIN_SESSION_TAB_ID,
    moveTabInSplitTree,
    normalizeSplitTree,
    openTabInSplitTree,
    removeTabFromSplitTree,
    replaceTabIdInSplitTree,
    resetSplitBranchRatio,
    resizeSplitBranch,
    SPLIT_MAX_LEAVES,
    splitPaneWithNewTab,
    type SplitPaneNode,
} from './splitPaneTree';

function makeIdGen() {
    let seq = 0;
    return (prefix: string) => `${prefix}-${++seq}`;
}

describe('splitPaneTree (Orca full-stage recursive horizontal + vertical splits)', () => {
    it('auto-splits horizontally beside Main when opening the first side tab, then supports vertical split and divider math', () => {
        const createId = makeIdGen();
        let root: SplitPaneNode = createInitialSplitTree();
        expect(listLeaves(root)).toHaveLength(1);

        // First side tab splits horizontally (左右分屏) preserving pane-main ID
        const opened = openTabInSplitTree(root, 'sc-1', { createId });
        root = opened.root;
        expect(root.type).toBe('split');
        if (root.type !== 'split') throw new Error('expected split');
        expect(root.direction).toBe('horizontal');
        expect(root.first.type === 'leaf' && root.first.id).toBe(MAIN_SESSION_PANE_ID);
        expect(root.second.type === 'leaf' && root.second.tabIds).toEqual(['sc-1']);

        // Split the right pane vertically (上下分屏) with a second tab
        const vert = splitPaneWithNewTab(root, opened.paneId, 'vertical', 'sc-2', { createId });
        root = vert.root;
        expect(listLeaves(root)).toHaveLength(3);

        // Compute pixel layout at 1200x800 with 10px gap
        const layout = computeSplitLayout(root, 1200, 800, { gap: 10 });
        expect(layout.leaves).toHaveLength(3);
        expect(layout.dividers).toHaveLength(2);
        const hDiv = layout.dividers.find(d => d.direction === 'horizontal')!;
        const vDiv = layout.dividers.find(d => d.direction === 'vertical')!;
        expect(hDiv.width).toBe(10);
        expect(hDiv.height).toBe(800);
        expect(vDiv.height).toBe(10);
        expect(vDiv.width).toBeGreaterThan(200);

        // Resizing & resetting divider ratios stay clamped
        root = resizeSplitBranch(root, hDiv.splitId, 0.99);
        const resized = computeSplitLayout(root, 1200, 800, { gap: 10 });
        expect(resized.dividers.find(d => d.splitId === hDiv.splitId)!.ratio).toBeLessThanOrEqual(0.82);
        root = resetSplitBranchRatio(root, hDiv.splitId);
        const reset = computeSplitLayout(root, 1200, 800, { gap: 10 });
        expect(reset.dividers.find(d => d.splitId === hDiv.splitId)!.ratio).toBeCloseTo(0.5, 2);
    });

    it('supports dragging Main or Side Chat tabs to top/bottom/left/right/center with self-split guard and auto-collapse', () => {
        const createId = makeIdGen();
        let root: SplitPaneNode = createInitialSplitTree();
        const opened = openTabInSplitTree(root, 'sc-1', { createId });
        root = opened.root;

        // Dragging sole tab sc-1 onto its own pane edge is a clean no-op
        const selfSplit = moveTabInSplitTree(root, 'sc-1', opened.paneId, 'bottom', { createId });
        expect(selfSplit.moved).toBe(false);
        expect(listLeaves(selfSplit.root)).toHaveLength(2);

        // Dragging sc-1 onto the BOTTOM edge of Main Chat converts horizontal split -> vertical split (主对话在上，侧聊在下!)
        const toBottom = moveTabInSplitTree(root, 'sc-1', MAIN_SESSION_PANE_ID, 'bottom', { createId });
        expect(toBottom.moved).toBe(true);
        root = toBottom.root;
        expect(root.type).toBe('split');
        if (root.type !== 'split') throw new Error('expected split');
        expect(root.direction).toBe('vertical');
        expect(root.first.type === 'leaf' && root.first.tabIds).toEqual([MAIN_SESSION_TAB_ID]);
        expect(root.second.type === 'leaf' && root.second.tabIds).toEqual(['sc-1']);

        // Dragging sc-1 onto CENTER of Main merges both tabs into one pane and collapses the split
        const merged = moveTabInSplitTree(root, 'sc-1', MAIN_SESSION_PANE_ID, 'center', { createId });
        expect(merged.moved).toBe(true);
        root = merged.root;
        expect(root.type).toBe('leaf');
        expect(listLeaves(root)[0].tabIds).toEqual([MAIN_SESSION_TAB_ID, 'sc-1']);

        // Dragging sc-1 OUT of Main pane onto Main pane's TOP edge splits vertically with sc-1 on top!
        const toTop = moveTabInSplitTree(root, 'sc-1', MAIN_SESSION_PANE_ID, 'top', { createId });
        expect(toTop.moved).toBe(true);
        root = toTop.root;
        expect(root.type).toBe('split');
        if (root.type !== 'split') throw new Error('expected split');
        expect(root.direction).toBe('vertical');
        expect(root.first.type === 'leaf' && root.first.tabIds).toEqual(['sc-1']);
        expect(root.second.type === 'leaf' && root.second.tabIds).toEqual([MAIN_SESSION_TAB_ID]);

        // Closing sc-1 collapses back to sole Main pane; Main itself can NEVER be removed
        root = removeTabFromSplitTree(root, 'sc-1');
        expect(root.type).toBe('leaf');
        root = removeTabFromSplitTree(root, MAIN_SESSION_TAB_ID);
        expect(findPaneByTabId(root, MAIN_SESSION_TAB_ID)).not.toBeNull();
    });

    it('normalizes persisted trees safely, enforces max leaves, and promotes draft tab IDs in place', () => {
        const createId = makeIdGen();
        let root: SplitPaneNode = createInitialSplitTree();
        const opened = openTabInSplitTree(root, 'draft-1', { createId });
        root = opened.root;

        // Promoting draft-1 -> session-1 preserves its exact leaf & position
        root = replaceTabIdInSplitTree(root, 'draft-1', 'session-1');
        expect(findPaneByTabId(root, 'session-1')?.id).toBe(opened.paneId);
        expect(findPaneByTabId(root, 'draft-1')).toBeNull();

        // Normalization strips stale IDs, keeps Main, and places newly hydrated side tabs
        const normalized = normalizeSplitTree(root, ['session-1', 'session-2'], { createId });
        expect(findPaneByTabId(normalized, MAIN_SESSION_TAB_ID)).not.toBeNull();
        expect(findPaneByTabId(normalized, 'session-1')).not.toBeNull();
        expect(findPaneByTabId(normalized, 'session-2')).not.toBeNull();

        // Enforces SPLIT_MAX_LEAVES cap without losing tabs
        let capped: SplitPaneNode = createInitialSplitTree();
        for (let i = 1; i <= SPLIT_MAX_LEAVES + 3; i += 1) {
            const targetId: string = listLeaves(capped)[0].id;
            capped = splitPaneWithNewTab(capped, targetId, i % 2 === 0 ? 'horizontal' : 'vertical', `t-${i}`, { createId }).root;
        }
        expect(listLeaves(capped).length).toBeLessThanOrEqual(SPLIT_MAX_LEAVES);
    });

    it('detects all 5 drop zones cleanly from pointer coordinates', () => {
        const rect = { left: 100, top: 200, width: 400, height: 400 };
        expect(detectSplitDropZone(300, 220, rect)).toBe('top');
        expect(detectSplitDropZone(300, 580, rect)).toBe('bottom');
        expect(detectSplitDropZone(120, 400, rect)).toBe('left');
        expect(detectSplitDropZone(480, 400, rect)).toBe('right');
        expect(detectSplitDropZone(300, 400, rect)).toBe('center');
        expect(detectSplitDropZone(120, 400, rect, false)).toBe('center');
    });
});
