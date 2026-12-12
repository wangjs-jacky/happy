import { describe, expect, it } from 'vitest';
import { createBringBackDraftStore, formatBringBackMessage } from './bringBackDraft';

function memoryStore(account = { current: true }) {
    const db = new Map<string, string>();
    let seq = 0;
    const store = createBringBackDraftStore({
        read: id => db.get(id),
        write: (id, value) => { db.set(id, value); },
        newId: () => `bb-${++seq}`,
        now: () => 1000 + seq,
        isCurrent: () => account.current,
    });
    return { store, db };
}

describe('bringBackDraft', () => {
    it('adds, edits, switches variants, clears submitted, and restores snippets', () => {
        const { store } = memoryStore();
        const added = store.add('parent-1', {
            sourceSessionId: 'side-1',
            sourceTitle: '摘要 · Socket 排查',
            sourceAgentLabel: 'Codex',
            kind: 'summary',
            variants: {
                balanced: '• 原因：双重 Base64 膨胀\n• 方案：256KB 分片',
                compact: '双重 Base64 导致 1MB 断连，改 256KB 分片。',
                detailed: 'Q: 为什么断连\nfileIO.ts 改 256KB 分片，socket.ts 放宽 16MB',
            },
        });
        expect(store.getSnapshot('parent-1')).toHaveLength(1);
        expect(added.text).toContain('256KB');

        store.selectVariant('parent-1', added.id, 'compact');
        expect(store.getSnapshot('parent-1')[0].variant).toBe('compact');
        expect(store.getSnapshot('parent-1')[0].text).toBe('双重 Base64 导致 1MB 断连，改 256KB 分片。');

        store.updateText('parent-1', added.id, '我改过后的最终版本');
        const edited = store.getSnapshot('parent-1');
        expect(edited[0].text).toBe('我改过后的最终版本');
        expect(edited[0].revision).toBe(2);

        const formatted = formatBringBackMessage('按这个方案改吧', edited, '以下为从侧聊带回的结论背景：');
        expect(formatted.text).toContain('以下为从侧聊带回的结论背景：');
        expect(formatted.text).toContain('我改过后的最终版本');
        expect(formatted.text).toContain('按这个方案改吧');
        expect(formatted.displayText).toContain('📎 摘要 · Socket 排查');

        store.clearSubmitted('parent-1', edited);
        expect(store.getSnapshot('parent-1')).toHaveLength(0);

        store.restore('parent-1', edited);
        expect(store.getSnapshot('parent-1')).toEqual(edited);
    });

    it('isolates writes when account runtime changes', () => {
        const account = { current: true };
        const { store } = memoryStore(account);
        store.add('parent-1', {
            sourceSessionId: 'side-1',
            sourceTitle: '摘要',
            kind: 'summary',
            variants: { balanced: 'b', compact: 'c', detailed: 'd' },
        });
        account.current = false;
        expect(store.getSnapshot('parent-1')).toEqual([]);
        expect(() => store.remove('parent-1', 'bb-1')).toThrow('Account runtime changed');
    });
});
