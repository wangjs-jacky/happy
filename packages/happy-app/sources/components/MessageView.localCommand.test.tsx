import * as React from 'react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error The test only uses create and unmount.
import TestRenderer from 'react-test-renderer';

import { MessageView } from './MessageView';
import * as Clipboard from 'expo-clipboard';
import { appThemes } from '@/themePacks';

vi.mock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    Image: 'Image',
    Platform: { OS: 'web', select: (options: Record<string, unknown>) => options.web ?? options.default },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
}));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('./DesktopDialogFrame', () => ({ DesktopDialogFrame: 'DesktopDialogFrame' }));
vi.mock('./markdown/MarkdownView', () => ({ MarkdownView: 'MarkdownView' }));
vi.mock('./annotations/AnnotationReviewMessage', () => ({ AnnotationReviewMessage: 'AnnotationReviewMessage' }));
vi.mock('./tools/ToolView', () => ({ ToolView: 'ToolView' }));
vi.mock('./ConversationActivityStrip', () => ({ ConversationActivityStrip: 'ConversationActivityStrip' }));
vi.mock('./DesktopShortcutTooltip', () => ({ DesktopShortcutTooltip: 'DesktopShortcutTooltip' }));
vi.mock('./codingAgents/CodingAgentIcon', () => ({ CodingAgentIcon: 'CodingAgentIcon' }));
vi.mock('./layout', () => ({ layout: { maxWidth: 900 } }));
vi.mock('@/sync/sync', () => ({
    sync: {
        sendMessage: vi.fn(),
        recordMessageOptionResponse: vi.fn(),
        getMessageWireId: vi.fn(),
        getMessageWireBlockKey: vi.fn(),
    },
}));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/hooks/useDesktopReadingWidth', () => ({ useDesktopReadingWidth: () => 900 }));
vi.mock('react-native-unistyles', async () => {
    const { appThemes: themes } = await import('@/themePacks');
    const theme = themes.ginghamDark;
    return {
        StyleSheet: {
            hairlineWidth: 1,
            create: (factory: (currentTheme: typeof theme) => object) => factory(theme),
        },
        useUnistyles: () => ({ theme }),
    };
});

describe('MessageView Claude slash-command rendering', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders command chip AND command args for SDK slash-command wrappers, with clean copy/edit/fork text', () => {
        const onFork = vi.fn();
        const onEdit = vi.fn();
        const message = {
            kind: 'user-text' as const,
            id: 'skill-msg-1',
            localId: null,
            createdAt: 1,
            claudeUuid: 'claude-uuid-1',
            text:
                '<command-message>web-knowledge-ops</command-message>\n' +
                '<command-name>/web-knowledge-ops</command-name>\n' +
                '<command-args>我知道，你用这个 skills 去生成一下页面</command-args>',
        };

        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(
                <MessageView
                    message={message}
                    metadata={{ flavor: 'claude' } as any}
                    showUserMessageActions
                    canEditUserMessage
                    onEditUserMessage={onEdit}
                    onForkFromMessage={onFork}
                />,
            );
        });

        const chip = renderer.root.findByProps({ testID: 'message-user-command-chip-skill-msg-1' });
        expect(chip.props.style.backgroundColor).toBe(appThemes.ginghamDark.colors.surfaceHigh);
        expect(chip.props.style.borderColor).toBe(appThemes.ginghamDark.colors.divider);
        expect(chip.findByType('Text').props.children).toEqual(['/', 'web-knowledge-ops']);
        expect(renderer.root.findByType('MarkdownView').props.markdown).toBe('我知道，你用这个 skills 去生成一下页面');

        act(() => {
            renderer.root.findByProps({ testID: 'message-user-copy-skill-msg-1' }).props.onPress();
        });
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith('/web-knowledge-ops 我知道，你用这个 skills 去生成一下页面');

        act(() => {
            renderer.root.findByProps({ testID: 'message-user-edit-skill-msg-1' }).props.onPress();
        });
        expect(renderer.root.findByProps({ testID: 'message-user-edit-input-skill-msg-1' }).props.value).toBe(
            '/web-knowledge-ops 我知道，你用这个 skills 去生成一下页面',
        );

        act(() => renderer.unmount());
    });

    it('renders bare SDK slash-command wrappers as a compact chip', () => {
        const message = {
            kind: 'user-text' as const,
            id: 'bare-cmd',
            localId: null,
            createdAt: 1,
            text: '<command-message>compact</command-message><command-name>/compact</command-name>',
        };

        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(<MessageView message={message} metadata={{ flavor: 'claude' } as any} />);
        });

        expect(renderer.root.findAllByType('MarkdownView')).toHaveLength(0);
        expect(renderer.root.findByType('Text').props.children).toEqual(['/', 'compact']);
        act(() => renderer.unmount());
    });

    it('keeps user-sent slash-command messages visible instead of hiding them blindly', () => {
        const message = {
            kind: 'user-text' as const,
            id: 'user-sent-cmd',
            localId: 'local-1',
            createdAt: 1,
            text: '/web-knowledge-ops 我知道，你用这个 skills 去生成一下页面',
        };

        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(<MessageView message={message} metadata={{ flavor: 'claude' } as any} />);
        });

        expect(renderer.root.findByType('MarkdownView').props.markdown).toBe(
            '/web-knowledge-ops 我知道，你用这个 skills 去生成一下页面',
        );
        act(() => renderer.unmount());
    });

    it('returns null for caveat messages without rendering an orphan turn avatar', () => {
        const message = {
            kind: 'user-text' as const,
            id: 'caveat-msg',
            localId: null,
            createdAt: 1,
            text: '<local-command-caveat>Caveat: user ran a local command.</local-command-caveat>',
        };

        let renderer: any;
        act(() => {
            renderer = TestRenderer.create(
                <MessageView
                    message={message}
                    metadata={{ flavor: 'claude' } as any}
                    turnAvatar={{ id: 'jacky', imageUrl: null }}
                />,
            );
        });

        expect(renderer.toJSON()).toBeNull();
        act(() => renderer.unmount());
    });
});
