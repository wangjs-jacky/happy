import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '../core';
import { AcpBackend, normalizeAcpPermissionRequest } from './AcpBackend';

describe('normalizeAcpPermissionRequest', () => {
  it('reads standard ACP toolCallId and rawInput fields', () => {
    const normalized = normalizeAcpPermissionRequest({
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'call-read',
        title: 'read',
        kind: 'read',
        status: 'pending',
        rawInput: {
          command: '/tmp/workspace/note.txt',
          scopes: ['read-in-cwd'],
        },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow this permission scope' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
      ],
    }, () => 'fallback-id');

    expect(normalized.toolCallId).toBe('call-read');
    expect(normalized.toolName).toBe('read');
    expect(normalized.input).toEqual({
      command: '/tmp/workspace/note.txt',
      scopes: ['read-in-cwd'],
    });
    expect(normalized.options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once',
    ]);
  });
});

describe('AcpBackend plan and Antigravity update_steps handling', () => {
  it('turns Antigravity Run update_steps tool calls into plan events without emitting raw tool rows', () => {
    const backend = new AcpBackend({
      agentName: 'antigravity',
      cwd: '/tmp',
      command: 'agy',
      args: ['acp'],
    });
    const emitted: AgentMessage[] = [];
    backend.onMessage((msg) => emitted.push(msg));

    const handleUpdate = (backend as unknown as { handleSessionUpdate: (params: unknown) => void }).handleSessionUpdate.bind(backend);
    const steps1 = [
      { title: 'Read release rules', status: 'in_progress' },
      { title: 'Publish DEV', status: 'pending' },
    ];
    const steps2 = [
      { title: 'Read release rules', status: 'done' },
      { title: 'Publish DEV', status: 'in_progress' },
    ];

    handleUpdate({
      sessionId: 'sess-agy',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        name: 'update_steps',
        title: 'Run update_steps',
        kind: 'other',
        status: 'in_progress',
        rawInput: { steps: steps1 },
      },
    });
    handleUpdate({
      sessionId: 'sess-agy',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        name: 'update_steps',
        title: 'Run update_steps',
        kind: 'other',
        status: 'completed',
        rawInput: { steps: steps1 },
      },
    });
    handleUpdate({
      sessionId: 'sess-agy',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_2',
        title: 'Run update_steps',
        kind: 'other',
        status: 'in_progress',
        rawInput: { steps: steps2 },
      },
    });
    handleUpdate({
      sessionId: 'sess-agy',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_2',
        status: 'completed',
      },
    });

    expect(emitted).toEqual([
      { type: 'status', status: 'running' },
      {
        type: 'event',
        name: 'plan',
        payload: {
          entries: [
            { content: 'Read release rules', status: 'in_progress' },
            { content: 'Publish DEV', status: 'pending' },
          ],
        },
      },
      { type: 'status', status: 'idle' },
      { type: 'status', status: 'running' },
      {
        type: 'event',
        name: 'plan',
        payload: {
          entries: [
            { content: 'Read release rules', status: 'completed' },
            { content: 'Publish DEV', status: 'in_progress' },
          ],
        },
      },
      { type: 'status', status: 'idle' },
    ]);
  });

  it('emits idle without committing plan when an Antigravity update_steps call fails', () => {
    const backend = new AcpBackend({
      agentName: 'antigravity',
      cwd: '/tmp',
      command: 'agy',
      args: ['acp'],
    });
    const emitted: AgentMessage[] = [];
    backend.onMessage((msg) => emitted.push(msg));

    const handleUpdate = (backend as unknown as { handleSessionUpdate: (params: unknown) => void }).handleSessionUpdate.bind(backend);
    handleUpdate({
      sessionId: 'sess-agy',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_fail',
        title: 'Run update_steps',
        kind: 'other',
        status: 'in_progress',
        rawInput: { steps: [{ title: 'Should not persist', status: 'in_progress' }] },
      },
    });
    handleUpdate({
      sessionId: 'sess-agy',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_fail',
        status: 'failed',
      },
    });

    expect(emitted).toEqual([
      { type: 'status', status: 'running' },
      { type: 'status', status: 'idle' },
    ]);
  });

  it('handles standard ACP plan session updates including explicit clears', async () => {
    const backend = new AcpBackend({
      agentName: 'opencode',
      cwd: '/tmp',
      command: 'opencode',
      args: ['acp'],
    });
    const emitted: AgentMessage[] = [];
    backend.onMessage((msg) => emitted.push(msg));

    const handleUpdate = (backend as unknown as { handleSessionUpdate: (params: unknown) => void }).handleSessionUpdate.bind(backend);
    handleUpdate({
      sessionId: 'sess-acp',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Audit code', status: 'completed', priority: 'high' },
          { content: 'Ship fix', status: 'in_progress', priority: 'medium' },
        ],
      },
    });
    handleUpdate({
      sessionId: 'sess-acp',
      update: {
        sessionUpdate: 'plan',
        entries: [],
      },
    });

    expect(emitted).toEqual([
      {
        type: 'event',
        name: 'plan',
        payload: {
          entries: [
            { content: 'Audit code', status: 'completed', priority: 'high' },
            { content: 'Ship fix', status: 'in_progress', priority: 'medium' },
          ],
        },
      },
      {
        type: 'event',
        name: 'plan',
        payload: { entries: [] },
      },
    ]);
    await backend.dispose();
  });
});
