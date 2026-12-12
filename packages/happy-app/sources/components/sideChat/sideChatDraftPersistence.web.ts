import { MMKV } from '@/persistence/deviceStorage';
import { accountRuntimeCurrent, accountStorageId } from '@/auth/accountRuntime';
import { isPersistedSideChatDraft, type PersistedSideChatDraft } from './sideChatDraftPersistence';

export type { PersistedSideChatDraft };
export { isPersistedSideChatDraft };

const KEY_PREFIX = 'side-chat-drafts-v1:';
const storageId = accountStorageId();
const storage = storageId ? new MMKV({ id: storageId }) : new MMKV();

export function loadPersistedSideChatDrafts(parentRootId: string): PersistedSideChatDraft[] {
    if (!accountRuntimeCurrent() || !parentRootId) return [];
    try {
        const raw = storage.getString(`${KEY_PREFIX}${parentRootId}`);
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
        if (drafts.length === 0) {
            storage.delete(`${KEY_PREFIX}${parentRootId}`);
        } else {
            storage.set(`${KEY_PREFIX}${parentRootId}`, JSON.stringify(drafts));
        }
    } catch {
        // Best-effort draft autosave; atomic annotation transfers remain separately verified.
    }
}
