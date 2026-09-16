import type {
  ImageAttachmentInput,
  MessageSubscription,
  MessagesResource,
  SendMessageReceipt,
  SpawnSessionInput,
  SpawnSessionResult,
  SupportedAgent,
} from '@wangjs-jacky/paws-agent';
import { DurableTurnDecoder, type DurableMessage, type TurnTerminal } from './protocol';
import type { AgentRunner, RemoteAgentEvent, RoleId } from './types';

type WatchOptions = {
  afterSeq: number;
  onMessage: (message: DurableMessage) => void;
  onError?: (error: Error) => void;
  signal?: AbortSignal;
};

export type RemoteSdkBoundary = {
  sessions: { spawn(input: SpawnSessionInput): Promise<SpawnSessionResult> };
  messages: {
    watch(sessionId: string, options: WatchOptions): Promise<MessageSubscription>;
    send(input: Parameters<MessagesResource['send']>[0]): Promise<SendMessageReceipt>;
  };
};

export type RemoteAgentOptions = {
  sdk: RemoteSdkBoundary;
  machineId: string;
  directory: string;
  agent: SupportedAgent;
  timeoutMs?: number;
  onEvent?: (event: RemoteAgentEvent) => void;
};

export class RemoteAgent implements AgentRunner {
  private readonly sessions = new Map<RoleId, string>();
  private readonly cursors = new Map<RoleId, number>();
  private readonly announcedSessions = new Set<string>();
  private readonly timeoutMs: number;

  constructor(private readonly options: RemoteAgentOptions) {
    this.timeoutMs = options.timeoutMs ?? 10 * 60_000;
  }

  getSession(role: RoleId): string | undefined {
    return this.sessions.get(role);
  }

  async run(role: RoleId, prompt: string, images: ImageAttachmentInput[], signal: AbortSignal): Promise<string> {
    const deadline = deadlineSignal(signal, this.timeoutMs);
    let subscription: MessageSubscription | undefined;
    try {
      if (deadline.signal.aborted) throw abortReason(deadline.signal);
      const sessionId = await this.ensureSession(role, deadline.signal);
      const localId = globalThis.crypto.randomUUID();
      const decoder = new DurableTurnDecoder(localId);
      const terminal = deferred<TurnTerminal>();
      // Observe immediately: a watch can fail while the HTTP send is still pending.
      terminal.promise.catch(() => {});

      this.emit({ type: 'status', role, status: 'watching' });
      const pendingWatch = this.options.sdk.messages.watch(sessionId, {
        afterSeq: this.cursors.get(role) ?? 0,
        signal: deadline.signal,
        onMessage: message => {
          this.cursors.set(role, Math.max(this.cursors.get(role) ?? 0, message.seq));
          this.emit({ type: 'trace', role, sessionId, message });
          const result = decoder.accept(message);
          if (result) terminal.resolve(result);
        },
        onError: error => terminal.reject(error),
      });
      pendingWatch.then(value => {
        if (deadline.signal.aborted) value.unsubscribe();
      }).catch(() => {});
      subscription = await raceAbort(pendingWatch, deadline.signal);

      this.emit({ type: 'status', role, status: 'running' });
      const send = raceAbort(
        this.options.sdk.messages.send({ sessionId, text: prompt, localId, images, signal: deadline.signal }),
        deadline.signal,
      );
      const [, result] = await raceAbort(Promise.all([send, terminal.promise]), deadline.signal);
      if (result.type === 'failed') throw new Error(`Remote ${role} turn ${result.status}`);

      this.emit({ type: 'public-statement', role, sessionId, text: result.text });
      this.emit({ type: 'status', role, status: 'completed' });
      return result.text;
    } catch (error) {
      this.emit({
        type: 'status', role,
        status: deadline.signal.aborted && signal.aborted ? 'stopped' : 'failed',
        detail: errorMessage(error),
      });
      throw error;
    } finally {
      subscription?.unsubscribe();
      deadline.dispose();
    }
  }

  private async ensureSession(role: RoleId, signal: AbortSignal): Promise<string> {
    const existing = this.sessions.get(role);
    if (existing) return existing;
    this.emit({ type: 'status', role, status: 'spawning' });
    const pending = this.options.sdk.sessions.spawn({
      machineId: this.options.machineId,
      directory: this.options.directory,
      approvedNewDirectoryCreation: false,
      agent: this.options.agent,
    });
    pending.then(result => {
      if (result.type === 'success') this.rememberSession(role, result.sessionId);
    }).catch(() => {});
    const result = await raceAbort(pending, signal);
    if (result.type === 'requestToApproveDirectoryCreation') {
      throw new Error(`Directory approval required for ${result.directory}; approve it in Paws before retrying.`);
    }
    if (result.type === 'error') throw new Error(result.errorMessage);
    this.rememberSession(role, result.sessionId);
    return result.sessionId;
  }

  private rememberSession(role: RoleId, sessionId: string): void {
    this.sessions.set(role, sessionId);
    if (this.announcedSessions.has(sessionId)) return;
    this.announcedSessions.add(sessionId);
    this.emit({ type: 'session', role, sessionId });
  }

  private emit(event: RemoteAgentEvent): void {
    this.options.onEvent?.(event);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function deadlineSignal(parent: AbortSignal, timeoutMs: number) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(abortReason(parent));
  if (parent.aborted) onAbort();
  else parent.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Remote run deadline exceeded')), Math.max(0, timeoutMs));
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent.removeEventListener('abort', onAbort);
    },
  };
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
