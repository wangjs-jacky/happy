import type { PersistedSideChatDraft } from './sideChatDraftPersistence.shared';
export { isPersistedSideChatDraft, type PersistedSideChatDraft } from './sideChatDraftPersistence.shared';

// Native / Node stub: Side Chat split pane is PC Web only.
export function loadPersistedSideChatDrafts(_parentRootId: string): PersistedSideChatDraft[] {
    return [];
}

export function savePersistedSideChatDrafts(_parentRootId: string, _drafts: readonly PersistedSideChatDraft[]): void {}

export async function flushPersistedSideChatDrafts(): Promise<void> {}

export function hasSideChatFirstTurnReceipt(_submissionId: string): boolean {
    return false;
}

export async function recordSideChatFirstTurnReceipt(_submissionId: string): Promise<void> {}
