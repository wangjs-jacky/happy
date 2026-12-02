import type { StagingSnapshot } from '@/sync/messageStagingQueue';

type Lease = { result: Promise<unknown>; detach(): void };
/** Queue events transfer ownership to the accepted turn barrier. No state-query timer. */
export function createMotionQueueLifetime(attach: (sessionId: string, projectPath: string) => Lease, ownerOf: (sessionId: string) => string | undefined) {
    const held = new Map<string, Lease>();
    return {
        update(snapshot: StagingSnapshot) {
            const wanted = new Map<string, { sessionId: string; projectPath: string }>();
            const add = (sessionId: string, projectPath?: string) => {
                const owner = ownerOf(sessionId);
                if (owner && projectPath) wanted.set(JSON.stringify([owner, sessionId, projectPath]), { sessionId, projectPath });
            };
            for (const message of snapshot.messages) {
                if (!message.manualRecovery && (message.status !== 'failed' || message.deliveryUncertain)) add(message.sessionId, message.fileReference?.motion?.projectPath);
            }
            for (const [sessionId, barrier] of Object.entries(snapshot.barriers)) add(sessionId, barrier.motionProjectPath);
            for (const [key, lease] of held) if (!wanted.has(key)) { held.delete(key); lease.detach(); }
            for (const [key, target] of wanted) {
                if (held.has(key)) continue;
                try {
                    const lease = attach(target.sessionId, target.projectPath);
                    held.set(key, lease);
                    // A failed native startup leaves the durable request recoverable. A later queue event may retry.
                    void lease.result.catch(() => { if (held.get(key) === lease) { held.delete(key); lease.detach(); } });
                } catch { /* Offline/unsupported services cannot be occupied; the queue and explicit-stop guard remain. */ }
            }
        },
    };
}
