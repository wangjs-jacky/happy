import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/api/encryption';
import { startDaemonControlServer } from './controlServer';

const key = new Uint8Array(32).fill(7);
const checkpoint = () => ({ sessionId: 'retained-session',
  metadata: { machineId: 'machine', flavor: 'codex', hostPid: 123, codexThreadId: 'original-thread',
    workerLifecycle: { state: 'hibernated', token: 'original-sleep', pid: 123, since: 1, reason: 'idle-timeout', resumeAfterSeq: 9 } },
  encryption: { encryptionKey: encodeBase64(key), encryptionVariant: 'legacy', seq: 9, metadataVersion: 2, agentStateVersion: 1 } });

describe('worker checkpoint HTTP boundary', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; });

  async function fixture(accepted?: boolean) {
    const onWorkerCheckpoint = accepted === undefined ? undefined : vi.fn(() => accepted);
    const onHappySessionWebhook = vi.fn();
    const spawnSession = vi.fn();
    const server = await startDaemonControlServer({ getChildren: () => [], stopSession: () => false,
      spawnSession, onHappySessionWebhook, onWorkerCheckpoint, requestShutdown: () => {} });
    stop = server.stop;
    const post = (body: unknown) => fetch(`http://127.0.0.1:${server.port}/worker-checkpoint`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { post, onWorkerCheckpoint, onHappySessionWebhook, spawnSession };
  }

  it('dispatches decoded checkpoint ownership without announcing startup readiness', async () => {
    const { post, onWorkerCheckpoint, onHappySessionWebhook, spawnSession } = await fixture(true);
    const body = checkpoint();
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
    expect(onWorkerCheckpoint).toHaveBeenCalledExactlyOnceWith(body.sessionId, body.metadata,
      { ...body.encryption, encryptionKey: key });
    expect(onHappySessionWebhook).not.toHaveBeenCalled();
    expect(spawnSession).not.toHaveBeenCalled();
  });

  it.each([false, undefined])('does not claim acceptance when the lifecycle owner is absent or rejects (%s)', async accepted => {
    const { post, onHappySessionWebhook } = await fixture(accepted);
    const response = await post(checkpoint());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: false });
    expect(onHappySessionWebhook).not.toHaveBeenCalled();
  });

  it('rejects malformed checkpoint versions and encryption before invoking the lifecycle owner', async () => {
    const { post, onWorkerCheckpoint, onHappySessionWebhook } = await fixture(true);
    const body = checkpoint();
    const invalid = [
      { ...body, sessionId: '' },
      { ...body, encryption: undefined },
      ...[
        { seq: -1 }, { seq: 1.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { metadataVersion: -1 },
        { agentStateVersion: -1 }, { encryptionVariant: 'plain' }, { encryptionKey: 'not-base64!' },
        { encryptionKey: '' }, { encryptionKey: encodeBase64(new Uint8Array(31)) },
        { encryptionKey: 'a'.repeat(129) },
      ].map(value => ({ ...body, encryption: { ...body.encryption, ...value } })),
    ];
    for (const value of invalid) {
      const response = await post(value);
      expect(response.status).toBe(400);
    }
    expect(onWorkerCheckpoint).not.toHaveBeenCalled();
    expect(onHappySessionWebhook).not.toHaveBeenCalled();
  });
});
