// Native keeps the standard mobile right-drawer flow. Split-pane Side Chat is PC Web first.
import type * as React from 'react';
import type { Session } from '@/sync/storageTypes';

export type SideChatWorkspaceProps = {
    parentSessionId: string;
    parentSession: Session;
    canShowFilePanel: boolean;
    onOpenFiles: (mode: 'allFiles' | 'changes') => void;
    onOpenCapabilities: () => void;
    renderEmbeddedSession: (sessionId: string) => React.ReactNode;
    onTransferAnnotationsToTarget: (
        sourceSessionId: string,
        annotationIds: readonly string[],
        explicitTarget?: { tabId: string; targetKey: string; targetTitle: string },
    ) => void;
};

export function SideChatWorkspace(_props: SideChatWorkspaceProps) {
    return null;
}
