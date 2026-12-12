// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
    Platform: { OS: 'web', select: (values: Record<string, unknown>) => values.web ?? values.default },
}));
vi.mock('react-native-unistyles', async () => {
    const { appThemes } = await import('@/themePacks');
    return { useUnistyles: () => ({ theme: appThemes.ginghamDark }) };
});
vi.mock('@/text', async () => {
    const { zhHans } = await import('@/text/translations/zh-Hans');
    return {
        t: (key: string, params?: unknown) => {
            const value = key.split('.').reduce((acc: any, part) => acc[part], zhHans);
            return typeof value === 'function' ? value(params) : value;
        },
    };
});
vi.mock('./bringBackRuntime', async () => {
    const { createBringBackDraftStore } = await import('./bringBackDraft');
    const { useCallback, useSyncExternalStore } = await import('react');
    let seq = 0;
    const store = createBringBackDraftStore({
        read: () => undefined,
        write: () => {},
        newId: () => `bb-test-${++seq}`,
    });
    return {
        bringBackDraftStore: store,
        useBringBackSnippets: (sessionId: string) =>
            useSyncExternalStore(store.subscribe, useCallback(() => store.getSnapshot(sessionId), [sessionId])),
        prepareBringBackMessage: () => ({ text: '', displayText: '', snippets: [], commit: () => {} }),
        restoreBringBackSnippets: () => {},
    };
});

import { BringBackComposer } from './BringBackComposer.web';
import { bringBackDraftStore } from './bringBackRuntime';

let root: Root;
let mount: HTMLDivElement;
let sessionSeq = 0;

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
});

afterEach(() => {
    act(() => root.unmount());
    mount.remove();
});

describe('BringBackComposer.web', () => {
    it('renders nothing (0 height) when there are no snippets', () => {
        const sessionId = `empty-${++sessionSeq}`;
        act(() => root.render(<BringBackComposer sessionId={sessionId} />));
        expect(mount.innerHTML).toBe('');
    });

    it('opens editable popover with theme tokens, supports variant switch, Escape focus return, and save', () => {
        const sessionId = `active-${++sessionSeq}`;
        bringBackDraftStore.add(sessionId, {
            sourceSessionId: 'side-1',
            sourceTitle: '摘要 · 排查卡顿',
            sourceAgentLabel: 'Codex',
            kind: 'summary',
            variants: {
                balanced: '• 默认平衡摘要',
                compact: '一句话精简版结论。',
                detailed: '附带技术细节与文件路径 fileIO.ts。',
            },
        });

        act(() => root.render(<BringBackComposer sessionId={sessionId} />));
        const editButton = document.querySelector('[data-testid=bring-back-pill-edit]') as HTMLButtonElement;
        expect(editButton).not.toBeNull();

        act(() => editButton.click());
        const dialog = document.querySelector('[data-testid=bring-back-editor]') as HTMLElement;
        expect(dialog).not.toBeNull();
        // Verifies non-default ginghamDark surface token rather than hardcoded white/black
        expect(getComputedStyle(dialog).backgroundColor).toBe('rgb(26, 35, 48)');

        act(() => (document.querySelector('[data-testid=bring-back-variant-compact]') as HTMLButtonElement).click());
        const textarea = document.querySelector('[data-testid=bring-back-textarea]') as HTMLTextAreaElement;
        expect(textarea.value).toBe('一句话精简版结论。');

        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '手工微调后的结论');
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
        act(() => (document.querySelector('[data-testid=bring-back-editor-save]') as HTMLButtonElement).click());
        expect(document.querySelector('[data-testid=bring-back-editor]')).toBeNull();
        expect(bringBackDraftStore.getSnapshot(sessionId)[0].text).toBe('手工微调后的结论');
        // Persists chosen variant together with customized text (R1-P2-6)
        expect(bringBackDraftStore.getSnapshot(sessionId)[0].variant).toBe('compact');
        expect(document.activeElement).toBe(editButton);

        // Re-open and verify Compact variant is still selected and clean Escape dismisses & restores focus
        act(() => editButton.click());
        expect(document.querySelector('[data-testid=bring-back-editor]')).not.toBeNull();
        expect((document.querySelector('[data-testid=bring-back-variant-compact]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');

        // Escape during IME composition must NOT close the editor (R1-P1-11)
        act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })));
        expect(document.querySelector('[data-testid=bring-back-editor]')).not.toBeNull();

        act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(document.querySelector('[data-testid=bring-back-editor]')).toBeNull();
        expect(document.activeElement).toBe(editButton);

        // Dirty edit + outside click shows explicit Save/Discard guard instead of silently discarding (R1-P1-11)
        act(() => editButton.click());
        const dirtyTextarea = document.querySelector('[data-testid=bring-back-textarea]') as HTMLTextAreaElement;
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(dirtyTextarea, '尚未保存的新改法');
            dirtyTextarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
        act(() => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
        expect(document.querySelector('[data-testid=bring-back-editor]')).not.toBeNull();
        expect(document.querySelector('[data-testid=bring-back-dirty-guard]')).not.toBeNull();
        act(() => (document.querySelector('[data-testid=bring-back-dirty-save]') as HTMLButtonElement).click());
        expect(document.querySelector('[data-testid=bring-back-editor]')).toBeNull();
        expect(bringBackDraftStore.getSnapshot(sessionId)[0].text).toBe('尚未保存的新改法');

        // Remove pill -> renders null again
        act(() => (document.querySelector('[data-testid=bring-back-remove]') as HTMLButtonElement).click());
        expect(mount.innerHTML).toBe('');
    });
});
