import * as React from 'react';
import { getSideChatMetadata, isApplicationSession, isUnpromotedSideChat } from '@slopus/happy-wire';
import { SessionListViewItem, useSessionListViewData } from '@/sync/storage';

export function useVisibleSessionListViewData(): SessionListViewItem[] | null {
    const data = useSessionListViewData();

    return React.useMemo(() => {
        // Projects, Lists, and Timeline are all driven from this shared source.
        // Lifecycle archives belong exclusively to SessionHistoryList, so do not
        // expose archive rows, their date headers, or their visibility toggle here.
        if (!data) return data;

        const sideChatCounts = new Map<string, number>();
        for (const item of data) {
            if (item.type !== 'active-sessions') continue;
            for (const row of item.sessions) {
                if (isApplicationSession(row)) continue;
                if (!isUnpromotedSideChat(row)) continue;
                const parentId = getSideChatMetadata(row)?.parentSessionId;
                if (parentId) {
                    sideChatCounts.set(parentId, (sideChatCounts.get(parentId) ?? 0) + 1);
                }
            }
        }

        return data.flatMap((item) => {
            if (item.type !== 'active-sessions') return [];
            const sessions = item.sessions
                .filter(row => !isApplicationSession(row) && !isUnpromotedSideChat(row))
                .map(row => {
                    const byId = sideChatCounts.get(row.id) ?? 0;
                    const byExec = row.executionSessionId && row.executionSessionId !== row.id
                        ? (sideChatCounts.get(row.executionSessionId) ?? 0)
                        : 0;
                    const total = byId + byExec;
                    return total > 0 ? { ...row, sideChatCount: total } : row;
                });
            return sessions.length ? [{ ...item, sessions }] : [];
        });
    }, [data]);
}
