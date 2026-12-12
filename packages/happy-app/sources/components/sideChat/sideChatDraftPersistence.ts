import type { PersistedSideChatDraft, SideChatFirstTurnReceipt } from './sideChatDraftPersistence.shared';
export {
    isPersistedSideChatDraft,
    isSideChatFirstTurnReceipt,
    type PersistedSideChatDraft,
    type SideChatFirstTurnReceipt,
} from './sideChatDraftPersistence.shared';

// Native / Node stub: Side Chat split pane is PC Web only.
export function loadPersistedSideChatDrafts(_parentRootId: string): PersistedSideChatDraft[] {
    return [];
}

export function savePersistedSideChatDrafts(_parentRootId: string, _drafts: readonly PersistedSideChatDraft[]): void {}

export async function flushPersistedSideChatDrafts(_parentRootId?: string): Promise<void> {}

export function getSideChatFirstTurnReceipt(_submissionId: string): SideChatFirstTurnReceipt | null {
    return null;
}

export function hasSideChatFirstTurnReceipt(_submissionId: string): boolean {
    return false;
}

export async function recordSideChatFirstTurnReceipt(_receiptOrSubmissionId: SideChatFirstTurnReceipt | string): Promise<void> {}
