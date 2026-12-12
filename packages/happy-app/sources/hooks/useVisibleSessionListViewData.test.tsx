import * as React from 'react';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not publish declarations.
import TestRenderer from 'react-test-renderer';
import { useVisibleSessionListViewData } from './useVisibleSessionListViewData';

const fixtures = vi.hoisted(() => ({
    data: null as any,
}));

vi.mock('@/sync/storage', () => ({
    useSessionListViewData: () => fixtures.data,
    useSetting: () => false,
}));

function Result({ value }: { value: unknown }) {
    return <View value={value} />;
}

function View(_props: { value: unknown }) {
    return null;
}

function renderVisibleRows() {
    let renderer: TestRenderer.ReactTestRenderer;
    function Subject() {
        return <Result value={useVisibleSessionListViewData()} />;
    }
    act(() => { renderer = TestRenderer.create(<Subject />); });
    return renderer!;
}

describe('useVisibleSessionListViewData', () => {
    it('keeps lifecycle-archived sessions out of the shared Projects, Lists, and Timeline source', () => {
        fixtures.data = [
            { type: 'active-sessions', sessions: [
                { id: 'online', active: true, archived: false },
                { id: 'disconnected', active: false, archived: false },
                { id: 'app', application: { appId: 'advisor', bindingId: 'binding' } },
            ] },
            { type: 'project-group', displayPath: '~/paws', machine: { id: 'mac' } },
            { type: 'session', session: { id: 'archived', archived: true } },
        ];

        const renderer = renderVisibleRows();

        expect(renderer.root.findByType(View).props.value).toEqual([
            { type: 'active-sessions', sessions: [
                { id: 'online', active: true, archived: false },
                { id: 'disconnected', active: false, archived: false },
            ] },
        ]);
        act(() => renderer.unmount());
    });

    it('hides unpromoted side chats while projecting sideChatCount onto parent and reveals promoted side chats', () => {
        fixtures.data = [
            { type: 'active-sessions', sessions: [
                { id: 'parent-1', active: true, archived: false },
                { id: 'sc-1', active: true, archived: false, sideChat: { version: 1, parentSessionId: 'parent-1' } },
                { id: 'sc-2', active: true, archived: false, sideChat: { version: 1, parentSessionId: 'parent-1' } },
                { id: 'sc-promoted', active: true, archived: false, sideChat: { version: 1, parentSessionId: 'parent-1', promotedAt: 1797000000000 } },
            ] },
        ];

        const renderer = renderVisibleRows();
        const rows = (renderer.root.findByType(View).props.value as any)[0].sessions;
        expect(rows.map((r: any) => r.id)).toEqual(['parent-1', 'sc-promoted']);
        expect(rows[0].sideChatCount).toBe(2);
        expect(rows[1].sideChatCount).toBeUndefined();
        act(() => renderer.unmount());
    });
});
