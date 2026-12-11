import * as React from 'react';
import { View, Text, Pressable, Platform } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { ToolViewProps } from './_all';
import type { TodoItem, TodoItemStatus } from '@/sync/storageTypes';
import { extractTodoChecklistItems, summarizeTodoChecklist } from '@/utils/todoChecklist';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

export type Todo = TodoItem;

function getStepStatusLabel(status: TodoItemStatus): string {
    switch (status) {
        case 'completed':
            return t('tools.todoChecklist.statusCompleted');
        case 'in_progress':
            return t('tools.todoChecklist.statusInProgress');
        case 'skipped':
            return t('tools.todoChecklist.statusSkipped');
        case 'failed':
            return t('tools.todoChecklist.statusFailed');
        case 'pending':
        default:
            return t('tools.todoChecklist.statusPending');
    }
}

function getStepIconName(status: TodoItemStatus): React.ComponentProps<typeof Ionicons>['name'] {
    switch (status) {
        case 'completed':
            return 'checkmark-circle';
        case 'in_progress':
            return 'radio-button-on';
        case 'skipped':
            return 'remove-circle-outline';
        case 'failed':
            return 'alert-circle-outline';
        case 'pending':
        default:
            return 'ellipse-outline';
    }
}

export const TodoView = React.memo<ToolViewProps>(({ tool }) => {
    const { theme } = useUnistyles();
    const todosList = React.useMemo(() => extractTodoChecklistItems(tool), [tool]);
    const summary = React.useMemo(() => summarizeTodoChecklist(todosList), [todosList]);
    const [expanded, setExpanded] = React.useState(() => summary.hasIncomplete);
    const [hovered, setHovered] = React.useState(false);
    const [focused, setFocused] = React.useState(false);

    const handleToggle = React.useCallback(() => {
        setExpanded((prev) => !prev);
    }, []);

    if (todosList.length === 0) {
        return null;
    }

    const headerLabel = summary.current
        ? t('tools.todoChecklist.progressWithCurrent', {
            done: summary.done,
            total: summary.total,
            current: summary.current.content,
        })
        : t('tools.todoChecklist.progress', {
            done: summary.done,
            total: summary.total,
        });

    const getStepIconColor = (status: TodoItemStatus): string => {
        switch (status) {
            case 'completed':
                return theme.colors.success;
            case 'in_progress':
                return theme.colors.textLink;
            case 'failed':
                return theme.colors.textDestructive;
            case 'skipped':
            case 'pending':
            default:
                return theme.colors.textSecondary;
        }
    };

    return (
        <View style={styles.card} testID="todo-checklist-card">
            <Pressable
                testID="todo-checklist-toggle"
                accessibilityRole="button"
                accessibilityLabel={headerLabel}
                accessibilityState={{ expanded }}
                onPress={handleToggle}
                onHoverIn={Platform.OS === 'web' ? () => setHovered(true) : undefined}
                onHoverOut={Platform.OS === 'web' ? () => setHovered(false) : undefined}
                onFocus={Platform.OS === 'web' ? () => setFocused(true) : undefined}
                onBlur={Platform.OS === 'web' ? () => setFocused(false) : undefined}
                style={({ pressed }) => [
                    styles.header,
                    (hovered || pressed) && styles.headerInteractive,
                    focused && styles.headerFocused,
                ]}
            >
                <View style={styles.headerIcon}>
                    <Ionicons
                        name="list-outline"
                        size={15}
                        color={theme.colors.textSecondary}
                    />
                </View>
                <Text style={styles.headerLabel} numberOfLines={1}>
                    {headerLabel}
                </Text>
                <Ionicons
                    testID="todo-checklist-chevron"
                    name={expanded ? 'chevron-down' : 'chevron-forward'}
                    size={14}
                    color={theme.colors.textSecondary}
                />
            </Pressable>

            {expanded && (
                <View style={styles.list} testID="todo-checklist-items">
                    {todosList.map((todo, index) => {
                        const statusLabel = getStepStatusLabel(todo.status);
                        const iconName = getStepIconName(todo.status);
                        const iconColor = getStepIconColor(todo.status);

                        let textStyle: object | object[] = styles.pendingText;
                        if (todo.status === 'completed' || todo.status === 'skipped') {
                            textStyle = [styles.stepText, styles.mutedStrikethroughText];
                        } else if (todo.status === 'in_progress') {
                            textStyle = [styles.stepText, styles.inProgressText];
                        } else if (todo.status === 'failed') {
                            textStyle = [styles.stepText, styles.failedText];
                        } else {
                            textStyle = [styles.stepText, styles.pendingText];
                        }

                        return (
                            <View
                                key={todo.id || `todo-${index}`}
                                style={styles.stepRow}
                                testID={`todo-checklist-step-${index}`}
                                accessible={true}
                                accessibilityLabel={`${statusLabel}: ${todo.content}`}
                            >
                                <View
                                    style={styles.stepIcon}
                                    importantForAccessibility="no-hide-descendants"
                                    accessibilityElementsHidden
                                >
                                    <Ionicons
                                        name={iconName}
                                        size={14}
                                        color={iconColor}
                                    />
                                </View>
                                <Text
                                    style={textStyle}
                                    importantForAccessibility="no"
                                    accessibilityElementsHidden
                                >
                                    {todo.content}
                                </Text>
                            </View>
                        );
                    })}
                </View>
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    card: {
        backgroundColor: theme.colors.surface,
        borderColor: theme.colors.divider,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: theme.borderRadius.md,
        marginVertical: theme.margins.xs,
        overflow: 'hidden',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.margins.sm,
        paddingHorizontal: theme.margins.md - 1,
        paddingVertical: 8,
        minHeight: 36,
        borderWidth: 1,
        borderColor: 'transparent',
        borderRadius: theme.borderRadius.md,
    },
    headerInteractive: {
        backgroundColor: theme.colors.surfacePressed,
    },
    headerFocused: {
        borderColor: theme.colors.textLink,
    },
    headerIcon: {
        width: 16,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    headerLabel: {
        flex: 1,
        minWidth: 0,
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    list: {
        paddingHorizontal: theme.margins.md,
        paddingTop: 2,
        paddingBottom: 10,
        gap: 6,
    },
    stepRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: theme.margins.sm,
    },
    stepIcon: {
        width: 16,
        height: 19,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    stepText: {
        flex: 1,
        minWidth: 0,
        fontSize: 13,
        lineHeight: 19,
        ...Typography.default(),
    },
    inProgressText: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    pendingText: {
        color: theme.colors.textSecondary,
    },
    mutedStrikethroughText: {
        color: theme.colors.textSecondary,
        textDecorationLine: 'line-through',
    },
    failedText: {
        color: theme.colors.textDestructive,
    },
}));
