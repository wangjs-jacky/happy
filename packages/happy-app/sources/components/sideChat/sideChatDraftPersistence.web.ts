import { MMKV } from '@/persistence/deviceStorage';
import { accountRuntimeCurrent, accountStorageId } from '@/auth/accountRuntime';
import { isPersistedSideChatDraft, type PersistedSideChatDraft } from './sideChatDraftPersistence.shared';

export type { PersistedSideChatDraft };
export { isPersistedSideChatDraft };

const KEY_PREFIX = 'side-chat-drafts-v1:';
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
        // Best-effort draft autosave; atomic annotation transfers remain separately verified.
    }
}
