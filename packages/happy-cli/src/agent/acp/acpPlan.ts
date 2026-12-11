export type AcpPlanTodoStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';
export type AcpPlanTodoPriority = 'high' | 'medium' | 'low';

export type AcpPlanTodo = {
  content: string;
  status: AcpPlanTodoStatus;
  priority?: AcpPlanTodoPriority;
  id?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeAcpPlanStatus(status: unknown): AcpPlanTodoStatus {
  if (typeof status !== 'string') {
    return 'pending';
  }
  const normalized = status.trim().toLowerCase();
  if (normalized === 'done' || normalized === 'completed') {
    return 'completed';
  }
  if (normalized === 'in_progress' || normalized === 'inprogress' || normalized === 'running') {
    return 'in_progress';
  }
  if (normalized === 'skipped' || normalized === 'cancelled' || normalized === 'canceled') {
    return 'skipped';
  }
  if (normalized === 'failed' || normalized === 'error') {
    return 'failed';
  }
  return 'pending';
}

function normalizeAcpPlanPriority(priority: unknown): AcpPlanTodoPriority | undefined {
  if (priority === 'high' || priority === 'medium' || priority === 'low') {
    return priority;
  }
  return undefined;
}

function extractRawEntries(input: unknown): readonly unknown[] | null {
  if (Array.isArray(input)) {
    return input;
  }
  if (!isRecord(input)) {
    return null;
  }
  if (Array.isArray(input.entries)) {
    return input.entries;
  }
  if (Array.isArray(input.steps)) {
    return input.steps;
  }
  if (Array.isArray(input.todos)) {
    return input.todos;
  }
  if ('plan' in input && input.plan !== undefined) {
    return extractRawEntries(input.plan);
  }
  return null;
}

/**
 * Normalizes ACP plan entries or Antigravity `update_steps` steps.
 *
 * Returns:
 * - `[]` when the payload explicitly carries an empty list (an explicit clear)
 * - `AcpPlanTodo[]` when at least one valid entry is present
 * - `null` when the payload has no plan list or every element is malformed
 */
export function normalizeAcpPlanEntries(input: unknown): AcpPlanTodo[] | null {
  const rawEntries = extractRawEntries(input);
  if (!rawEntries) {
    return null;
  }
  if (rawEntries.length === 0) {
    return [];
  }

  const todos: AcpPlanTodo[] = [];
  for (const item of rawEntries) {
    if (!isRecord(item)) {
      continue;
    }
    const rawText = typeof item.content === 'string'
      ? item.content
      : typeof item.title === 'string'
        ? item.title
        : typeof item.text === 'string'
          ? item.text
          : null;
    const content = rawText?.trim();
    if (!content) {
      continue;
    }

    const priority = normalizeAcpPlanPriority(item.priority);
    const id = typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : undefined;
    todos.push({
      content,
      status: normalizeAcpPlanStatus(item.status),
      ...(priority ? { priority } : {}),
      ...(id ? { id } : {}),
    });
  }

  return todos.length > 0 ? todos : null;
}

export type AntigravityUpdateStepsLifecycle = 'started' | 'none' | 'terminal';

export type AntigravityUpdateStepsInterceptResult =
  | { action: 'pass' }
  | { action: 'drop'; lifecycle: AntigravityUpdateStepsLifecycle }
  | { action: 'plan'; entries: AcpPlanTodo[]; lifecycle: 'terminal' };

const MAX_TRACKED_UPDATE_STEPS_CALLS = 512;

function isAntigravityUpdateStepsUpdate(update: Record<string, unknown>): boolean {
  const nameMatches = update.name === 'update_steps' || update.title === 'Run update_steps';
  if (!nameMatches) {
    return false;
  }
  return update.kind === undefined || update.kind === null || update.kind === 'other';
}

/**
 * Antigravity CLI (`agy acp`) reports its `update_steps` checklist as `tool_call` /
 * `tool_call_update` notifications rather than standard ACP `plan` updates.
 *
 * This tracker buffers parsed steps for each tracked `toolCallId` until the call
 * reaches `status: "completed"`:
 * - `failed` / `cancelled` calls discard buffered steps without mutating the plan.
 * - `agy 1.5.16` (steps on `tool_call`, bare `completed` on `tool_call_update`) and
 *   `agy 1.5.21` (steps repeated on both) both emit exactly one plan update on completion.
 * - Terminal lifecycle is reported back to `AcpBackend` so checklist-only turns still
 *   emit `idle` when no other active tool calls remain.
 */
export function createAntigravityUpdateStepsTracker() {
  const trackedCalls = new Map<string, { entries: AcpPlanTodo[] | null }>();

  return {
    intercept(
      sessionId: string | undefined,
      update: Record<string, unknown>,
    ): AntigravityUpdateStepsInterceptResult {
      const sessionUpdate = update.sessionUpdate;
      if (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') {
        return { action: 'pass' };
      }

      const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId.length > 0
        ? update.toolCallId
        : null;
      if (!toolCallId) {
        return { action: 'pass' };
      }

      const key = `${sessionId ?? ''}\u0000${toolCallId}`;
      let state = trackedCalls.get(key);
      let isFirstSeen = false;
      if (!state && isAntigravityUpdateStepsUpdate(update)) {
        state = { entries: null };
        trackedCalls.set(key, state);
        isFirstSeen = true;
        if (trackedCalls.size > MAX_TRACKED_UPDATE_STEPS_CALLS) {
          const oldest = trackedCalls.keys().next().value;
          if (oldest !== undefined) {
            trackedCalls.delete(oldest);
          }
        }
      }

      if (!state) {
        return { action: 'pass' };
      }

      const status = typeof update.status === 'string' ? update.status : undefined;
      if (status === 'failed' || status === 'cancelled') {
        trackedCalls.delete(key);
        return { action: 'drop', lifecycle: 'terminal' };
      }

      const parsed = normalizeAcpPlanEntries(update.rawInput ?? update.args);
      if (parsed !== null) {
        state.entries = parsed;
      }

      if (status === 'completed') {
        const committed = state.entries;
        trackedCalls.delete(key);
        if (committed !== null) {
          return { action: 'plan', entries: committed, lifecycle: 'terminal' };
        }
        return { action: 'drop', lifecycle: 'terminal' };
      }

      return { action: 'drop', lifecycle: isFirstSeen ? 'started' : 'none' };
    },

    clear(): void {
      trackedCalls.clear();
    },
  };
}
