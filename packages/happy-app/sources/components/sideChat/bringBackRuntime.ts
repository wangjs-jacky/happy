import { useCallback, useSyncExternalStore } from 'react';
import { MMKV } from '@/persistence/deviceStorage';
import { v4 as uuid } from 'uuid';
import { accountRuntimeCurrent, accountStorageId } from '@/auth/accountRuntime';
import { t } from '@/text';
import {
    createBringBackDraftStore,
    EMPTY_BRING_BACK_SNIPPETS,
    formatBringBackMessage,
    type BringBackSnippet,
} from './bringBackDraft';

const storageId = accountStorageId();
const storage = storageId ? new MMKV({ id: storageId }) : new MMKV();

export const bringBackDraftStore = createBringBackDraftStore({
    read: id => storage.getString(`side-chat-bring-back-v1:${id}`),
    write: (id, value) => storage.set(`side-chat-bring-back-v1:${id}`, value),
    newId: uuid,
    isCurrent: accountRuntimeCurrent,
});

export function useBringBackSnippets(sessionId: string): readonly BringBackSnippet[] {
    return useSyncExternalStore(
        bringBackDraftStore.subscribe,
        useCallback(() => bringBackDraftStore.getSnapshot(sessionId), [sessionId]),
        () => EMPTY_BRING_BACK_SNIPPETS,
    );
}

export function prepareBringBackMessage(sessionId: string, text: string) {
    const snapshot = bringBackDraftStore.getSnapshot(sessionId);
    const formatted = formatBringBackMessage(text, snapshot, t('sideChat.bringBackPromptIntro'));
    return {
        text: formatted.text,
        displayText: formatted.displayText,
        snippets: snapshot,
        commit: () => bringBackDraftStore.clearSubmitted(sessionId, snapshot),
    };
}

export function restoreBringBackSnippets(sessionId: string, snippets: readonly BringBackSnippet[]) {
    bringBackDraftStore.restore(sessionId, snippets);
}
