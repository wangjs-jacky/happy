import { TodoItemsSchema, type TodoItem } from '@/sync/storageTypes';
import type { ToolCall } from '@/sync/typesMessage';

export type TodoChecklistSummary = {
    done: number;
    total: number;
    current: TodoItem | null;
    hasIncomplete: boolean;
};

export function extractTodoChecklistItems(
    tool: Pick<ToolCall, 'name' | 'input' | 'result' | 'state'>,
): TodoItem[] {
    if (tool.name !== 'TodoWrite' || tool.state === 'error') {
        return [];
    }

    const resultTodos = TodoItemsSchema.safeParse(tool.result?.newTodos);
    if (resultTodos.success) {
        return resultTodos.data;
    }

    const inputTodos = TodoItemsSchema.safeParse(tool.input?.todos);
    if (inputTodos.success) {
        return inputTodos.data;
    }

    return [];
}

export function isTodoChecklistTool(
    tool: Pick<ToolCall, 'name' | 'input' | 'result' | 'state' | 'permission'>,
): boolean {
    if (tool.name !== 'TodoWrite' || tool.state === 'error' || tool.permission?.status === 'pending') {
        return false;
    }
    return extractTodoChecklistItems(tool).length > 0;
}

export function isExplicitTodoClearTool(
    tool: Pick<ToolCall, 'name' | 'input' | 'result' | 'state' | 'permission'>,
): boolean {
    if (tool.name !== 'TodoWrite' || tool.state !== 'completed' || tool.permission?.status === 'pending') {
        return false;
    }
    const resultTodos = TodoItemsSchema.safeParse(tool.result?.newTodos);
    if (resultTodos.success) {
        return resultTodos.data.length === 0;
    }
    const inputTodos = TodoItemsSchema.safeParse(tool.input?.todos);
    return inputTodos.success && inputTodos.data.length === 0;
}

export function summarizeTodoChecklist(items: readonly TodoItem[]): TodoChecklistSummary {
    const done = items.filter((item) => item.status === 'completed').length;
    const current = items.find((item) => item.status === 'in_progress')
        ?? items.find((item) => item.status === 'pending')
        ?? null;
    const hasIncomplete = items.some(
        (item) => item.status === 'in_progress' || item.status === 'pending' || item.status === 'failed',
    );
    return {
        done,
        total: items.length,
        current,
        hasIncomplete,
    };
}
