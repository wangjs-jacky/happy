import { describe, expect, it } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import { buildSideChatSummaryVariants, buildSingleReplyVariants } from './summarizeSideChat';

describe('summarizeSideChat', () => {
    it('returns null when transcript has only thinking or empty messages', () => {
        const messages: Message[] = [
            { kind: 'agent-text', id: 'm1', localId: null, createdAt: 1, text: 'secret thought', isThinking: true },
            { kind: 'agent-text', id: 'm2', localId: null, createdAt: 2, text: '   ' },
        ];
        expect(buildSideChatSummaryVariants(messages)).toBeNull();
    });

    it('builds balanced, compact, and detailed variants while excluding thinking and system wrappers', () => {
        const messages: Message[] = [
            {
                kind: 'user-text',
                id: 'u1',
                localId: null,
                createdAt: 10,
                text: '<!-- happy:system-prompt:start -->hidden<!-- happy:system-prompt:end -->\nWhy did Socket.IO disconnect on 600KB files?',
                displayText: 'Why did Socket.IO disconnect on 600KB files?',
            },
            {
                kind: 'agent-text',
                id: 't1',
                localId: null,
                createdAt: 11,
                text: 'Internal thinking should never leak.',
                isThinking: true,
            },
            {
                kind: 'agent-text',
                id: 'a1',
                localId: null,
                createdAt: 12,
                text: [
                    '### Root cause',
                    '- Double Base64 encoding expands 550KB files beyond Socket.IO default 1MB `maxHttpBufferSize`.',
                    '- Switch `fileIO.ts` to 256KB chunked reads via `sessionReadFileChunk`.',
                    '- Raise `socket.ts` `maxHttpBufferSize` to `16 * 1024 * 1024` as a server fallback.',
                ].join('\n'),
            },
        ];

        const variants = buildSideChatSummaryVariants(messages);
        expect(variants).not.toBeNull();
        expect(variants!.compact).toContain('Double Base64');
        expect(variants!.compact.length).toBeLessThanOrEqual(180);
        expect(variants!.balanced).toContain('•');
        expect(variants!.balanced).not.toContain('Internal thinking');
        expect(variants!.balanced).not.toContain('hidden');
        expect(variants!.detailed).toContain('fileIO.ts');
        expect(variants!.detailed).toContain('16 * 1024 * 1024');
    });

    it('builds single-reply variants cleanly', () => {
        const variants = buildSingleReplyVariants('First conclusion. Second concrete step in `ops.ts`.');
        expect(variants).not.toBeNull();
        expect(variants!.compact).toBe('First conclusion.');
        expect(variants!.balanced).toContain('• First conclusion.');
        expect(variants!.detailed).toContain('`ops.ts`');
    });
});
