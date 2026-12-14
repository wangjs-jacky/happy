import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveActivity } from './types';
import {
  LIVE_ACTIVITY_STALL_MS,
  LIVE_ACTIVITY_WARNING_MS,
  SessionLiveActivityTracker,
  extractCommandFromArgs,
  isShellCommandTool,
  sanitizeActivityLabel,
  unwrapShellCommand,
} from './sessionLiveActivity';

describe('sessionLiveActivity helpers', () => {
  it('unwraps shell wrappers and extracts clean commands', () => {
    expect(unwrapShellCommand(['/bin/zsh', '-lc', 'cd /repo && pnpm test'])).toBe('cd /repo && pnpm test');
    expect(unwrapShellCommand('/bin/bash -c "npx vitest run foo.test.ts"')).toBe('npx vitest run foo.test.ts');
    expect(extractCommandFromArgs({ CommandLine: 'pnpm test' })).toBe('pnpm test');
    expect(extractCommandFromArgs({ command: ['/bin/zsh', '-lc', 'git status'] })).toBe('git status');
  });

  it('redacts tokens, secrets, and URL credentials from labels', () => {
    const raw = 'OPENAI_API_KEY=sk-1234567890abcdef curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9" https://user:secret@example.com/api';
    const sanitized = sanitizeActivityLabel(raw);
    expect(sanitized).toBeDefined();
    expect(sanitized).not.toContain('sk-1234567890abcdef');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitized).not.toContain('user:secret');
    expect(sanitized).toContain('OPENAI_API_KEY=***');
    expect(sanitized).toContain('Bearer ***');
    expect(sanitized).toContain('https://***@example.com/api');
  });

  it('classifies shell tools across ACP, Claude, and Codex while excluding read/MCP tools', () => {
    expect(isShellCommandTool('run_command', { CommandLine: 'pnpm test' })).toBe(true);
    expect(isShellCommandTool('Bash', { command: 'npm test' })).toBe(true);
    expect(isShellCommandTool('commandExecution', { command: ['pnpm', 'test'] })).toBe(true);
    expect(isShellCommandTool('read_file', { Path: '/tmp/a.ts' })).toBe(false);
    expect(isShellCommandTool('mcp_happy_start_session', { command: 'fake' })).toBe(false);
  });
});

describe('SessionLiveActivityTracker', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('tracks thinking -> running_command -> responding transitions and debounces bursts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const published: LiveActivity[] = [];
    const tracker = new SessionLiveActivityTracker({
      onPublish: activity => published.push(activity),
    });

    const initial = tracker.startTurn('turn-1');
    expect(initial).toMatchObject({
      turnId: 'turn-1',
      phase: 'thinking',
      lastProgressAt: 1_000_000,
      reportedAt: 1_000_000,
    });
    expect(published).toHaveLength(0);

    // Quick read_file followed immediately by run_command coalesces into one publish.
    tracker.observeEnvelope({
      id: 'e1', time: 1_000_050, role: 'agent', turn: 'turn-1',
      ev: { t: 'tool-call-start', call: 'c1', name: 'read_file', title: 'read_file', description: '', args: { Path: '/repo/a.ts' } },
    });
    tracker.observeEnvelope({
      id: 'e2', time: 1_000_100, role: 'agent', turn: 'turn-1',
      ev: { t: 'tool-call-end', call: 'c1' },
    });
    tracker.observeEnvelope({
      id: 'e3', time: 1_000_150, role: 'agent', turn: 'turn-1',
      ev: { t: 'tool-call-start', call: 'c2', name: 'run_command', title: 'run_command', description: '', args: { CommandLine: 'pnpm test', Cwd: '/repo' } },
    });
    expect(published).toHaveLength(0);

    vi.advanceTimersByTime(400);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      turnId: 'turn-1',
      phase: 'running_command',
      label: 'pnpm test',
      toolCallId: 'c2',
      toolName: 'run_command',
      interruptible: true,
    });
    expect(tracker.getActiveInterruptibleCommand('c2')).toMatchObject({
      turnId: 'turn-1',
      callId: 'c2',
      command: 'pnpm test',
      cwd: '/repo',
    });

    tracker.observeEnvelope({
      id: 'e4', time: 1_001_000, role: 'agent', turn: 'turn-1',
      ev: { t: 'tool-call-end', call: 'c2' },
    });
    tracker.observeTextDelta({ type: 'text-delta', turnId: 'turn-1', itemId: 'm1', delta: 'Done', text: 'Done' });
    vi.advanceTimersByTime(400);
    expect(published.at(-1)).toMatchObject({ phase: 'responding' });
    expect(tracker.getActiveInterruptibleCommand()).toBeNull();

    tracker.endTurn('turn-1');
    expect(tracker.isActive).toBe(false);
    tracker.dispose();
  });

  it('transitions to warning at 3m and stalled at 8m, clears on progress, and re-arms for a second stall', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const published: LiveActivity[] = [];
    const tracker = new SessionLiveActivityTracker({
      onPublish: activity => published.push(activity),
    });

    tracker.startTurn('turn-stall');
    tracker.observeEnvelope({
      id: 's1', time: 2_000_000, role: 'agent', turn: 'turn-stall',
      ev: { t: 'tool-call-start', call: 'cmd-1', name: 'Bash', title: 'Bash', description: '', args: { command: 'pnpm test' } },
    });
    vi.advanceTimersByTime(400);
    expect(published.at(-1)?.stallState).toBeUndefined();

    // Advance to 3 minutes -> warning
    vi.advanceTimersByTime(LIVE_ACTIVITY_WARNING_MS - 400);
    expect(published.at(-1)?.stallState).toBe('warning');

    // Advance to 8 minutes -> stalled
    vi.advanceTimersByTime(LIVE_ACTIVITY_STALL_MS - LIVE_ACTIVITY_WARNING_MS);
    expect(published.at(-1)?.stallState).toBe('stalled');

    // Progress resumes -> immediately clears stallState AND re-arms timers
    tracker.noteProgress({ toolCallId: 'cmd-1' });
    expect(published.at(-1)?.stallState).toBeUndefined();

    // Second stall in the same turn must still trigger warning & stalled!
    vi.advanceTimersByTime(LIVE_ACTIVITY_WARNING_MS);
    expect(published.at(-1)?.stallState).toBe('warning');
    vi.advanceTimersByTime(LIVE_ACTIVITY_STALL_MS - LIVE_ACTIVITY_WARNING_MS);
    expect(published.at(-1)?.stallState).toBe('stalled');

    tracker.dispose();
  });

  it('pauses stall deadlines during permission approvals and delegation waits', () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000_000);
    const published: LiveActivity[] = [];
    const tracker = new SessionLiveActivityTracker({
      onPublish: activity => published.push(activity),
    });

    tracker.startTurn('turn-pause');
    vi.advanceTimersByTime(60_000);
    tracker.setWaitingForPermissions(true);
    vi.advanceTimersByTime(10 * 60_000);
    expect(published).toHaveLength(0);

    const releaseDelegation = tracker.pauseStallTimers();
    tracker.setWaitingForPermissions(false);
    vi.advanceTimersByTime(10 * 60_000);
    expect(published).toHaveLength(0);

    releaseDelegation();
    // Remaining warning budget was 2 minutes (3m - 1m before pause).
    vi.advanceTimersByTime(119_999);
    expect(published).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(published.at(-1)?.stallState).toBe('warning');

    tracker.dispose();
  });
});
