import type { PersistedSideChatDraft } from './sideChatDraftPersistence.shared';
export { isPersistedSideChatDraft, type PersistedSideChatDraft } from './sideChatDraftPersistence.shared';

// Native / Node stub: Side Chat split pane is PC Web only.
export function loadPersistedSideChatDrafts(_parentRootId: string): PersistedSideChatDraft[] {
    return [];
}

export function savePersistedSideChatDrafts(_parentRootId: string, _drafts: readonly PersistedSideChatDraft[]): void {}
