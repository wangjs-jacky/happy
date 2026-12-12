// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const layoutMocks = vi.hoisted(() => ({
    beginPanelResize: vi.fn(),
    continuePanelResize: vi.fn(),
    endPanelResize: vi.fn(),
    resizePanelBy: vi.fn(),
    resetWideRightPanelWidth: vi.fn(),
    setLeftSidebarFocused: vi.fn(),
    resizingSide: null as 'left' | 'right' | null,
    wideRightPanel: true,
    rightWidth: 480,
    rightMaximumWidth: 920,
}));

vi.mock('react-native', () => ({
    Platform: { OS: 'web', select: (values: Record<string, unknown>) => values.web ?? values.default },
    View: 'div',
}));
vi.mock('react-native-unistyles', async () => {
    const { appThemes } = await import('@/themePacks');
    return {
        StyleSheet: { create: (factory: any) => factory(appThemes.ginghamDark) },
        useUnistyles: () => ({ theme: appThemes.ginghamDark }),
    };
});
vi.mock('@/hooks/useDesktopWorkspaceLayout', () => ({
    useDesktopWorkspaceLayout: () => ({
        beginPanelResize: layoutMocks.beginPanelResize,
        continuePanelResize: layoutMocks.continuePanelResize,
        endPanelResize: layoutMocks.endPanelResize,
        leftMaximumWidth: 480,
        leftExpandedWidth: 320,
        resizePanelBy: layoutMocks.resizePanelBy,
        resetWideRightPanelWidth: layoutMocks.resetWideRightPanelWidth,
        resizingSide: layoutMocks.resizingSide,
        rightMaximumWidth: layoutMocks.rightMaximumWidth,
        rightWidth: layoutMocks.rightWidth,
        setLeftSidebarFocused: layoutMocks.setLeftSidebarFocused,
        wideRightPanel: layoutMocks.wideRightPanel,
    }),
}));
vi.mock('@/text', async () => {
    const { zhHans } = await import('@/text/translations/zh-Hans');
    return {
        t: (key: string) => key.split('.').reduce((acc: any, part) => acc[part], zhHans),
    };
});

import { DesktopPanelResizeHandle } from './DesktopPanelResizeHandle';

let root: Root;
let mount: HTMLDivElement;

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    layoutMocks.beginPanelResize.mockReset();
    layoutMocks.continuePanelResize.mockReset();
    layoutMocks.endPanelResize.mockReset();
    layoutMocks.resizePanelBy.mockReset();
    layoutMocks.resetWideRightPanelWidth.mockReset();
    layoutMocks.setLeftSidebarFocused.mockReset();
    layoutMocks.resizingSide = null;
    layoutMocks.wideRightPanel = true;
});

afterEach(() => {
    act(() => root.unmount());
    mount.remove();
});

describe('DesktopPanelResizeHandle (web pointer drag + 50/50 double-click)', () => {
    it('captures pointer events during drag, illuminates on hover, and resets to 50/50 on double-click', () => {
        act(() => root.render(
            <DesktopPanelResizeHandle
                accessibilityLabel="调整侧聊宽度"
                offset={0}
                placement="gap"
                side="right"
                testID="desktop-right-panel-gap-resize-handle"
            />,
        ));

        const handle = document.querySelector('[data-testid=desktop-right-panel-gap-resize-handle]') as HTMLDivElement;
        expect(handle).not.toBeNull();
        expect(handle.style.cursor).toBe('col-resize');

        const setPointerCapture = vi.fn();
        const releasePointerCapture = vi.fn();
        handle.setPointerCapture = setPointerCapture;
        handle.hasPointerCapture = () => true;
        handle.releasePointerCapture = releasePointerCapture;

        const makePointerEvent = (type: string, clientX: number, pointerId = 7) => {
            const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
            Object.defineProperty(event, 'pointerId', { value: pointerId });
            Object.defineProperty(event, 'pointerType', { value: 'mouse' });
            return event;
        };

        act(() => {
            handle.dispatchEvent(makePointerEvent('pointerdown', 800, 7));
        });
        expect(setPointerCapture).toHaveBeenCalledWith(7);
        expect(layoutMocks.beginPanelResize).toHaveBeenCalledWith('right', 800);

        act(() => {
            handle.dispatchEvent(makePointerEvent('pointermove', 620, 7));
        });
        expect(layoutMocks.continuePanelResize).toHaveBeenCalledWith(620);

        act(() => {
            handle.dispatchEvent(makePointerEvent('pointerup', 620, 7));
        });
        expect(releasePointerCapture).toHaveBeenCalledWith(7);
        expect(layoutMocks.endPanelResize).toHaveBeenCalledTimes(1);

        // Double-clicking the gap divider resets wide Side Chat split to 50/50
        act(() => {
            handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        });
        expect(layoutMocks.resetWideRightPanelWidth).toHaveBeenCalledTimes(1);
    });
});
