import { describe, expect, it } from 'vitest';
import { createAntigravityUpdateStepsTracker, normalizeAcpPlanEntries } from './acpPlan';

describe('normalizeAcpPlanEntries', () => {
  it('normalizes Antigravity update_steps steps and statuses', () => {
    expect(
      normalizeAcpPlanEntries({
        steps: [
          { title: 'Read release rules', status: 'done' },
          { title: 'Create iteration', status: 'in_progress' },
          { title: 'Publish DEV', status: 'pending' },
          { title: 'Optional check', status: 'skipped' },
          { title: 'Verify PROD', status: 'failed' },
        ],
      }),
    ).toEqual([
      { content: 'Read release rules', status: 'completed' },
      { content: 'Create iteration', status: 'in_progress' },
      { content: 'Publish DEV', status: 'pending' },
      { content: 'Optional check', status: 'skipped' },
      { content: 'Verify PROD', status: 'failed' },
    ]);
  });

  it('normalizes standard ACP plan entries with priority and id', () => {
    expect(
      normalizeAcpPlanEntries({
        entries: [
          { id: 's1', content: 'Inspect repo', status: 'completed', priority: 'high' },
          { content: 'Run tests', status: 'inProgress', priority: 'medium' },
          { content: 'Old step', status: 'cancelled' },
          { content: '   ', status: 'pending' },
        ],
      }),
    ).toEqual([
      { id: 's1', content: 'Inspect repo', status: 'completed', priority: 'high' },
      { content: 'Run tests', status: 'in_progress', priority: 'medium' },
      { content: 'Old step', status: 'skipped' },
    ]);
  });

  it('returns null for non-plan payloads', () => {
    expect(normalizeAcpPlanEntries(null)).toBeNull();
    expect(normalizeAcpPlanEntries({ command: 'ls' })).toBeNull();
  });
});

describe('createAntigravityUpdateStepsTracker', () => {
  it('converts agy 1.5.16 style Run update_steps tool_call and drops trailing completion update', () => {
    const tracker = createAntigravityUpdateStepsTracker();

    const first = tracker.intercept('sess-1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'update-steps-1',
      title: 'Run update_steps',
      kind: 'other',
      status: 'in_progress',
      rawInput: {
        steps: [
          { title: 'Create a.txt', status: 'in_progress' },
          { title: 'Create b.txt', status: 'pending' },
        ],
      },
    });
    expect(first).toEqual({
      action: 'plan',
      entries: [
        { content: 'Create a.txt', status: 'in_progress' },
        { content: 'Create b.txt', status: 'pending' },
      ],
    });

    const trailing = tracker.intercept('sess-1', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'update-steps-1',
      status: 'completed',
    });
    expect(trailing).toEqual({ action: 'drop' });
  });

  it('deduplicates agy 1.5.21 style repeated rawInput on tool_call_update', () => {
    const tracker = createAntigravityUpdateStepsTracker();
    const steps = [
      { status: 'in_progress', title: 'Step A' },
      { status: 'pending', title: 'Step B' },
      { status: 'skipped', title: 'Step C' },
    ];

    expect(
      tracker.intercept('sess-1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        name: 'update_steps',
        title: 'Run update_steps',
        kind: 'other',
        status: 'in_progress',
        args: { steps },
        rawInput: { steps },
      }),
    ).toEqual({
      action: 'plan',
      entries: [
        { content: 'Step A', status: 'in_progress' },
        { content: 'Step B', status: 'pending' },
        { content: 'Step C', status: 'skipped' },
      ],
    });

    expect(
      tracker.intercept('sess-1', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        name: 'update_steps',
        title: 'Run update_steps',
        kind: 'other',
        status: 'completed',
        args: { steps },
        rawInput: { steps },
      }),
    ).toEqual({ action: 'drop' });
  });

  it('emits when rawInput arrives late on tool_call_update and ignores failed updates', () => {
    const tracker = createAntigravityUpdateStepsTracker();

    expect(
      tracker.intercept('sess-1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_late',
        title: 'Run update_steps',
        kind: 'other',
        status: 'pending',
      }),
    ).toEqual({ action: 'drop' });

    expect(
      tracker.intercept('sess-1', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_late',
        status: 'completed',
        rawInput: { steps: [{ title: 'Late step', status: 'done' }] },
      }),
    ).toEqual({
      action: 'plan',
      entries: [{ content: 'Late step', status: 'completed' }],
    });

    expect(
      tracker.intercept('sess-1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_fail',
        title: 'Run update_steps',
        kind: 'other',
        status: 'failed',
        rawInput: { steps: [{ title: 'Should not apply', status: 'pending' }] },
      }),
    ).toEqual({ action: 'drop' });
  });

  it('passes unrelated tool calls through untouched', () => {
    const tracker = createAntigravityUpdateStepsTracker();
    expect(
      tracker.intercept('sess-1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_cmd',
        title: 'Run command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'ls' },
      }),
    ).toEqual({ action: 'pass' });
  });
});
