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

export function normalizeAcpPlanEntries(input: unknown): AcpPlanTodo[] | null {
  const rawEntries = extractRawEntries(input);
  if (!rawEntries) {
    return null;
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

  return todos;
}

export type AntigravityUpdateStepsInterceptResult =
  | { action: 'pass' }
  | { action: 'drop' }
  | { action: 'plan'; entries: AcpPlanTodo[] };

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
 * `tool_call_update` notifications rather than standard ACP `plan` updates, and newer
 * releases repeat identical `rawInput.steps` on both `in_progress` and `completed`.
 *
 * This tracker intercepts `update_steps` notifications per `toolCallId`, emits a
 * normalized ACP `plan` only when the step snapshot actually changes, and drops the
 * raw tool-call lifecycle updates so no noisy `other` tool row leaks into chat.
 */
export function createAntigravityUpdateStepsTracker() {
  const trackedCalls = new Map<string, string | null>();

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
      const isMatched = isAntigravityUpdateStepsUpdate(update);
      if (isMatched && !trackedCalls.has(key)) {
        trackedCalls.set(key, null);
        if (trackedCalls.size > MAX_TRACKED_UPDATE_STEPS_CALLS) {
          const oldest = trackedCalls.keys().next().value;
          if (oldest !== undefined) {
            trackedCalls.delete(oldest);
          }
        }
      }

      if (!trackedCalls.has(key)) {
        return { action: 'pass' };
      }

      const status = typeof update.status === 'string' ? update.status : undefined;
      if (status === 'failed' || status === 'cancelled') {
        trackedCalls.delete(key);
        return { action: 'drop' };
      }

      const entries = normalizeAcpPlanEntries(update.rawInput ?? update.args);
      const previousFingerprint = trackedCalls.get(key) ?? null;

      if (entries && entries.length > 0) {
        const fingerprint = JSON.stringify(entries);
        if (status === 'completed') {
          trackedCalls.delete(key);
        } else {
          trackedCalls.set(key, fingerprint);
        }
        if (fingerprint === previousFingerprint) {
          return { action: 'drop' };
        }
        return { action: 'plan', entries };
      }

      if (status === 'completed') {
        trackedCalls.delete(key);
      }
      return { action: 'drop' };
    },

    clear(): void {
      trackedCalls.clear();
    },
  };
}
