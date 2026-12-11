import * as React from 'react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import TestRenderer from 'react-test-renderer';

const mocks = vi.hoisted(() => ({ themes: null as any, theme: null as any }));

vi.mock('react-native', () => ({
    Platform: { OS: 'web', select: (values: Record<string, unknown>) => values.web ?? values.default },
    Pressable: 'Pressable',
    Text: 'Text',
    View: 'View',
}));

vi.mock('react-native-unistyles', async () => {
    const { appThemes } = await vi.importActual<typeof import('@/themePacks')>('@/themePacks');
    mocks.themes = appThemes;
    mocks.theme = appThemes.caramelLight;
    return {
        StyleSheet: {
            hairlineWidth: 1,
            create: (factory: any) => new Proxy({}, {
                get: (_, key) => (typeof factory === 'function' ? factory(mocks.theme) : factory)[key],
            }),
        },
        useUnistyles: () => ({ theme: mocks.theme }),
    };
});

vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('@/constants/Typography', () => ({
    Typography: {
        default: (weight?: string) => (weight ? { fontWeight: '600' } : {}),
    },
}));
vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) => {
        if (key === 'tools.todoChecklist.progressWithCurrent') {
            return `Tasks ${params?.done}/${params?.total} · ${params?.current}`;
        }
        if (key === 'tools.todoChecklist.progress') {
            return `Tasks ${params?.done}/${params?.total}`;
        }
        return key;
    },
}));

import { TodoView } from './TodoView';
import type { ToolCall } from '@/sync/typesMessage';

function makeTodoTool(todos: Array<{ content: string; status: string; id?: string }>): ToolCall {
    return {
        name: 'TodoWrite',
        state: 'completed',
        input: { todos },
        result: { oldTodos: [], newTodos: todos },
        createdAt: 1000,
        startedAt: 1000,
        completedAt: 1005,
        description: 'Update Tasks',
    };
}

describe('TodoView task checklist', () => {
    beforeEach(() => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        mocks.theme = mocks.themes.caramelLight;
    });

    it('renders progress summary with current step, starts expanded while incomplete, and toggles cleanly', () => {
        const tool = makeTodoTool([
            { content: 'Read Marmot release rules', status: 'in_progress' },
            { content: 'Commit and merge PR', status: 'pending' },
            { content: 'Publish DEV', status: 'pending' },
        ]);

        let renderer!: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(<TodoView tool={tool} metadata={null} messages={[]} />);
        });

        const toggle = renderer.root.findByProps({ testID: 'todo-checklist-toggle' });
        expect(toggle.props.accessibilityRole).toBe('button');
        expect(toggle.props.accessibilityState).toEqual({ expanded: true });
        expect(toggle.props.accessibilityLabel).toBe('Tasks 0/3 · Read Marmot release rules');
        expect(renderer.root.findAllByProps({ testID: 'todo-checklist-items' })).toHaveLength(1);
        expect(renderer.root.findByProps({ testID: 'todo-checklist-chevron' }).props.name).toBe('chevron-down');

        act(() => {
            toggle.props.onPress();
        });

        expect(renderer.root.findByProps({ testID: 'todo-checklist-toggle' }).props.accessibilityState).toEqual({ expanded: false });
        expect(renderer.root.findAllByProps({ testID: 'todo-checklist-items' })).toHaveLength(0);
        expect(renderer.root.findByProps({ testID: 'todo-checklist-chevron' }).props.name).toBe('chevron-forward');
    });

    it('starts collapsed when all steps are completed or skipped and expands on tap', () => {
        const tool = makeTodoTool([
            { content: 'Step 1', status: 'completed' },
            { content: 'Step 2', status: 'skipped' },
        ]);

        let renderer!: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(<TodoView tool={tool} metadata={null} messages={[]} />);
        });

        const toggle = renderer.root.findByProps({ testID: 'todo-checklist-toggle' });
        expect(toggle.props.accessibilityLabel).toBe('Tasks 1/2');
        expect(toggle.props.accessibilityState).toEqual({ expanded: false });
        expect(renderer.root.findAllByProps({ testID: 'todo-checklist-items' })).toHaveLength(0);

        act(() => {
            toggle.props.onPress();
        });
        expect(renderer.root.findAllByProps({ testID: 'todo-checklist-items' })).toHaveLength(1);
    });

    it('renders all 5 Antigravity statuses with semantic ginghamDark tokens and accessible labels', () => {
        mocks.theme = mocks.themes.ginghamDark;
        const theme = mocks.themes.ginghamDark;
        const tool = makeTodoTool([
            { content: 'Done task', status: 'completed' },
            { content: 'Active task', status: 'in_progress' },
            { content: 'Queued task', status: 'pending' },
            { content: 'Skipped task', status: 'skipped' },
            { content: 'Broken task', status: 'failed' },
        ]);

        let renderer!: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(<TodoView tool={tool} metadata={null} messages={[]} />);
        });

        const card = renderer.root.findByProps({ testID: 'todo-checklist-card' });
        expect(card.props.style.backgroundColor).toBe(theme.colors.surface);
        expect(card.props.style.backgroundColor).not.toBe(theme.colors.surfacePressed);
        expect(card.props.style.borderColor).toBe(theme.colors.divider);

        const toggle = renderer.root.findByProps({ testID: 'todo-checklist-toggle' });
        const pressedStyles = toggle.props.style({ pressed: true });
        expect(pressedStyles).toContainEqual({ backgroundColor: theme.colors.surfacePressed });

        const stepExpectations = [
            { index: 0, icon: 'checkmark-circle', color: theme.colors.success, label: 'tools.todoChecklist.statusCompleted: Done task' },
            { index: 1, icon: 'radio-button-on', color: theme.colors.textLink, label: 'tools.todoChecklist.statusInProgress: Active task' },
            { index: 2, icon: 'ellipse-outline', color: theme.colors.textSecondary, label: 'tools.todoChecklist.statusPending: Queued task' },
            { index: 3, icon: 'remove-circle-outline', color: theme.colors.textSecondary, label: 'tools.todoChecklist.statusSkipped: Skipped task' },
            { index: 4, icon: 'alert-circle-outline', color: theme.colors.textDestructive, label: 'tools.todoChecklist.statusFailed: Broken task' },
        ];

        for (const expected of stepExpectations) {
            const row = renderer.root.findByProps({ testID: `todo-checklist-step-${expected.index}` });
            expect(row.props.accessible).toBe(true);
            expect(row.props.accessibilityLabel).toBe(expected.label);
            const icon = row.findByType('Ionicons');
            expect(icon.props.name).toBe(expected.icon);
            expect(icon.props.color).toBe(expected.color);
        }
    });

    it('returns null when there are no valid todos', () => {
        const emptyTool = makeTodoTool([]);
        let renderer!: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(<TodoView tool={emptyTool} metadata={null} messages={[]} />);
        });
        expect(renderer.toJSON()).toBeNull();
    });
});
