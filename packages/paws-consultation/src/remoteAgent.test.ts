import { describe, expect, it, vi } from 'vitest';
import { RemoteAgent, type RemoteSdkBoundary } from './remoteAgent';
import type { DurableMessage } from './protocol';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('RemoteAgent', () => {
  it('does not spawn or send when called with an already-aborted signal', async () => {
    const spawn = vi.fn();
    const send = vi.fn();
    const sdk: RemoteSdkBoundary = {
      sessions: { spawn },
      messages: { watch: vi.fn(), send },
    };
    const runner = new RemoteAgent({ sdk, machineId: 'machine', directory: '/existing', agent: 'codex' });
    const controller = new AbortController();
    controller.abort(new DOMException('Stopped', 'AbortError'));
    await expect(runner.run('trend', 'prompt', [], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(spawn).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('subscribes before sending and resolves only from the correlated completed root turn', async () => {
    const order: string[] = [];
    let onMessage!: (message: DurableMessage) => void;
    const sdk: RemoteSdkBoundary = {
      sessions: { spawn: async () => ({ type: 'success', sessionId: 'session-trend' }) },
      messages: {
        watch: async (_sessionId, options) => {
          order.push('watch');
          onMessage = options.onMessage;
          return { unsubscribe: vi.fn(), sync: async () => {} };
        },
        send: async input => {
          order.push('send');
          const base = (seq: number, data: Record<string, unknown>, localId: string | null = null): DurableMessage => ({
            id: `m${seq}`, seq, localId, createdAt: seq, updatedAt: seq,
            content: { role: 'session', content: { type: 'session', data } },
          });
          onMessage(base(1, { id: 'u', time: 1, role: 'user', ev: { t: 'text', text: input.text } }, input.localId!));
          onMessage(base(2, { id: 's', time: 2, role: 'agent', turn: 'new', ev: { t: 'turn-start' } }));
          onMessage(base(3, { id: 'old', time: 3, role: 'agent', turn: 'old', ev: { t: 'turn-end', status: 'completed' } }));
          onMessage(base(4, { id: 'child', time: 4, role: 'agent', turn: 'new', subagent: 'child', ev: { t: 'turn-end', status: 'completed' } }));
          onMessage(base(5, { id: 'text', time: 5, role: 'agent', turn: 'new', ev: { t: 'text', text: 'Evidence-based answer' } }));
          onMessage(base(6, { id: 'end', time: 6, role: 'agent', turn: 'new', ev: { t: 'turn-end', status: 'completed' } }));
          return { sessionId: input.sessionId, localId: input.localId! };
        },
      },
    };
    const seen: string[] = [];
    const runner = new RemoteAgent({
      sdk, machineId: 'machine', directory: '/existing', agent: 'codex', timeoutMs: 1_000,
      onEvent: event => seen.push(event.type),
    });

    await expect(runner.run('trend', 'prompt', [], new AbortController().signal)).resolves.toBe('Evidence-based answer');
    expect(order).toEqual(['watch', 'send']);
    expect(seen).toContain('public-statement');
    expect(runner.getSession('trend')).toBe('session-trend');
  });

  it('reports a session that finishes spawning after browser cancellation without sending work', async () => {
    const spawn = deferred<{ type: 'success'; sessionId: string }>();
    const events: Array<{ type: string; sessionId?: string }> = [];
    const send = vi.fn();
    const sdk: RemoteSdkBoundary = {
      sessions: { spawn: () => spawn.promise },
      messages: { watch: vi.fn(), send },
    };
    const runner = new RemoteAgent({ sdk, machineId: 'machine', directory: '/existing', agent: 'codex', timeoutMs: 1_000, onEvent: e => events.push(e) });
    const controller = new AbortController();
    const run = runner.run('trend', 'prompt', [], controller.signal);
    controller.abort(new DOMException('Stopped', 'AbortError'));
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    spawn.resolve({ type: 'success', sessionId: 'late-session' });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toContainEqual(expect.objectContaining({ type: 'session', sessionId: 'late-session' }));
    expect(send).not.toHaveBeenCalled();
  });

  it('times out unsupported durable protocol instead of treating an idle session as complete', async () => {
    let onMessage!: (message: DurableMessage) => void;
    const sdk: RemoteSdkBoundary = {
      sessions: { spawn: async () => ({ type: 'success', sessionId: 'session' }) },
      messages: {
        watch: async (_id, options) => { onMessage = options.onMessage; return { unsubscribe() {}, async sync() {} }; },
        send: async input => {
          onMessage({ id: 'm1', seq: 1, localId: input.localId!, createdAt: 1, updatedAt: 1, content: { role: 'agent', content: { type: 'unknown' } } });
          return { sessionId: input.sessionId, localId: input.localId! };
        },
      },
    };
    const runner = new RemoteAgent({ sdk, machineId: 'machine', directory: '/existing', agent: 'codex', timeoutMs: 15 });
    await expect(runner.run('trend', 'prompt', [], new AbortController().signal)).rejects.toThrow(/deadline/i);
  });

  it('rejects promptly when the watch fails while message send is still pending', async () => {
    const pendingSend = deferred<{ sessionId: string; localId: string }>();
    const sdk: RemoteSdkBoundary = {
      sessions: { spawn: async () => ({ type: 'success', sessionId: 'session' }) },
      messages: {
        watch: async (_id, options) => {
          queueMicrotask(() => options.onError?.(new Error('watch disconnected')));
          return { unsubscribe() {}, async sync() {} };
        },
        send: () => pendingSend.promise,
      },
    };
    const runner = new RemoteAgent({ sdk, machineId: 'machine', directory: '/existing', agent: 'codex', timeoutMs: 1_000 });
    await expect(runner.run('trend', 'prompt', [], new AbortController().signal)).rejects.toThrow('watch disconnected');
  });

  it('does not publish success before the message send receipt completes', async () => {
    const receipt = deferred<{ sessionId: string; localId: string }>();
    const sendStarted = deferred<void>();
    let onMessage!: (message: DurableMessage) => void;
    let settled = false;
    const sdk: RemoteSdkBoundary = {
      sessions: { spawn: async () => ({ type: 'success', sessionId: 'session' }) },
      messages: {
        watch: async (_id, options) => { onMessage = options.onMessage; return { unsubscribe() {}, async sync() {} }; },
        send: input => {
          const row = (seq: number, data: Record<string, unknown>, localId: string | null = null): DurableMessage => ({
            id: `m${seq}`, seq, localId, createdAt: seq, updatedAt: seq,
            content: { role: 'session', content: { type: 'session', data } },
          });
          onMessage(row(1, { id: 'u', time: 1, role: 'user', ev: { t: 'text', text: 'prompt' } }, input.localId!));
          onMessage(row(2, { id: 's', time: 2, role: 'agent', turn: 'turn', ev: { t: 'turn-start' } }));
          onMessage(row(3, { id: 't', time: 3, role: 'agent', turn: 'turn', ev: { t: 'text', text: 'answer' } }));
          onMessage(row(4, { id: 'e', time: 4, role: 'agent', turn: 'turn', ev: { t: 'turn-end', status: 'completed' } }));
          sendStarted.resolve();
          return receipt.promise;
        },
      },
    };
    const runner = new RemoteAgent({ sdk, machineId: 'machine', directory: '/existing', agent: 'codex', timeoutMs: 1_000 });
    const run = runner.run('trend', 'prompt', [], new AbortController().signal).then(value => { settled = true; return value; });
    await sendStarted.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    receipt.resolve({ sessionId: 'session', localId: 'receipt' });
    await expect(run).resolves.toBe('answer');
  });
});
