export const COMPOSER_HANDLE_HEIGHT = 44;
export const COMPOSER_EDGE_GAP = 8;
export const COMPOSER_HOLD_MS = 350;

export function clampComposerLift(lift: number, viewportHeight: number, panelHeight: number, topInset: number) {
    return Math.max(0, Math.min(lift, Math.max(0, viewportHeight - panelHeight - topInset - COMPOSER_EDGE_GAP)));
}

export function shouldDockComposer(translationX: number, width: number) {
    return width > 0 && translationX >= Math.max(40, width / 2 - 44);
}
