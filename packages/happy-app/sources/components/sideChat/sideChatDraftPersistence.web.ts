import { MMKV, flushDeviceStorageWrites, writeDeviceStorage } from '@/persistence/deviceStorage';
import { accountRuntimeCurrent, accountStorageId } from '@/auth/accountRuntime';
import { isPersistedSideChatDraft, type PersistedSideChatDraft } from './sideChatDraftPersistence.shared';

export type { PersistedSideChatDraft };
export { isPersistedSideChatDraft };

const KEY_PREFIX = 'side-chat-drafts-v1:';
const FIRST_TURN_RECEIPTS_KEY = 'side-chat-first-turn-receipts-v1';
const MAX_FIRST_TURN_RECEIPTS = 256;
const storageById = new Map<string, MMKV>();

function getDraftStorage(): MMKV {
    const storageId = accountStorageId() ?? 'default';
    let instance = storageById.get(storageId);
    if (!instance) {
        instance = storageId === 'default' ? new MMKV() : new MMKV({ id: storageId });
        storageById.set(storageId, instance);
    }
    return instance;
}

export function loadPersistedSideChatDrafts(parentRootId: string): PersistedSideChatDraft[] {
    if (!accountRuntimeCurrent() || !parentRootId) return [];
    try {
        const raw = getDraftStorage().getString(`${KEY_PREFIX}${parentRootId}`);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isPersistedSideChatDraft);
    } catch {
        return [];
    }
}

export function savePersistedSideChatDrafts(parentRootId: string, drafts: readonly PersistedSideChatDraft[]): void {
    if (!accountRuntimeCurrent() || !parentRootId) return;
    try {
        const store = getDraftStorage();
        if (drafts.length === 0) {
            store.delete(`${KEY_PREFIX}${parentRootId}`);
        } else {
            store.set(`${KEY_PREFIX}${parentRootId}`, JSON.stringify(drafts));
        }
    } catch {
        // Best-effort draft autosave; network side effects must call flushPersistedSideChatDrafts.
    }
}

/**
 * Awaits IndexedDB durability for all pending draft persistence writes in the active
 * account namespace before launching network side effects such as spawning a worker (V2R1-P1-8).
 */
export async function flushPersistedSideChatDrafts(): Promise<void> {
    if (!accountRuntimeCurrent()) throw new Error('Account runtime unavailable');
    await flushDeviceStorageWrites(getDraftStorage());
}

function readFirstTurnReceipts(store: MMKV): string[] {
    try {
        const raw = store.getString(FIRST_TURN_RECEIPTS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
    } catch {
        return [];
    }
}

/** Checks whether a specific deterministic first-turn submission ID has a durable acceptance receipt (V2R1-P1-9). */
export function hasSideChatFirstTurnReceipt(submissionId: string): boolean {
    if (!accountRuntimeCurrent() || !submissionId) return false;
    try {
        return readFirstTurnReceipts(getDraftStorage()).includes(submissionId);
    } catch {
        return false;
    }
}

/** Durably persists an account-scoped first-turn acceptance receipt for exact reconciliation (V2R1-P1-9). */
export async function recordSideChatFirstTurnReceipt(submissionId: string): Promise<void> {
    if (!accountRuntimeCurrent() || !submissionId) throw new Error('Account runtime unavailable');
    const store = getDraftStorage();
    const existing = readFirstTurnReceipts(store);
    if (existing.includes(submissionId)) {
        await flushDeviceStorageWrites(store);
        return;
    }
    const next = [...existing, submissionId].slice(-MAX_FIRST_TURN_RECEIPTS);
    await writeDeviceStorage(store, FIRST_TURN_RECEIPTS_KEY, JSON.stringify(next));
}
