// Native keeps the standard mobile right-drawer flow. Split-pane Side Chat is PC Web first.
import type * as React from 'react';
import type { Session } from '@/sync/storageTypes';

export type SideChatWorkspaceProps = {
    /** Logical conversation root ID owning this side-chat workspace and parent links. */
    parentRootSessionId: string;
    /** Active execution session ID used as the portable fork source and annotation owner. */
    parentExecutionSessionId: string;
    /** Full verified conversation session chain for resolving historical side-chat links. */
    parentConversationSessionIds: readonly string[];
    parentSession: Session;
    /** True ONLY when the owning route, right panel, and Side Chat tab are visible and active. */
    active: boolean;
    canShowFilePanel: boolean;
    onOpenFiles: (mode: 'allFiles' | 'changes') => void;
    onOpenCapabilities: () => void;
    renderEmbeddedSession: (sessionId: string, options?: { active?: boolean }) => React.ReactNode;
    onTransferAnnotationsToTarget: (
        sourceSessionId: string,
        annotationIds: readonly string[],
        explicitTarget?: { tabId: string; targetKey: string; targetTitle: string; targetSessionId?: string },
    ) => Promise<boolean>;
    onReturnAnnotationsToParent?: (
        sourceSessionId: string,
        annotationIds: readonly string[],
    ) => Promise<boolean>;
};

export function SideChatWorkspace(_props: SideChatWorkspaceProps) {
    return null;
}
