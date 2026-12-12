import { useCallback, useSyncExternalStore } from 'react';
import { getActiveAccountKey } from '@/auth/accountRuntime';
import type { MessageAnnotation } from './annotationDraft';

export type TransferredAnnotationRecord = {
    annotation: MessageAnnotation;
    number: number;
    targetKey: string;
    targetTitle: string;
    tabId: string;
    targetSessionId?: string;
};

const EMPTY_TRANSFERRED: readonly TransferredAnnotationRecord[] = Object.freeze([]);

let activeAccountKey: string | null = null;
const recordsByParent = new Map<string, readonly TransferredAnnotationRecord[]>();
const listeners = new Set<() => void>();

function ensureAccountScope() {
    const key = getActiveAccountKey();
    if (activeAccountKey !== key) {
        activeAccountKey = key;
        recordsByParent.clear();
    }
}

function notify() {
    listeners.forEach(listener => listener());
}

export function getTransferredAnnotations(parentSessionId: string): readonly TransferredAnnotationRecord[] {
    ensureAccountScope();
    return recordsByParent.get(parentSessionId) ?? EMPTY_TRANSFERRED;
}

/**
 * Computes one stable display number per non-file message annotation shared by
 * transcript badges, composer pills, editors, and transferred-badge recording so
 * file annotations never shift message numbers and sequential moves never collide
 * on `#1` (V2R1-P2-10).
 */
export function resolveMessageAnnotationNumbers(
    activeAnnotations: readonly MessageAnnotation[],
    transferred: readonly TransferredAnnotationRecord[],
): Map<string, number> {
    const numbers = new Map<string, number>();
    const used = new Set<number>();
    for (const entry of transferred) {
        numbers.set(entry.annotation.id, entry.number);
        used.add(entry.number);
    }
    let nextNumber = 1;
    for (const item of activeAnnotations) {
        if (item.file || numbers.has(item.id)) continue;
        while (used.has(nextNumber)) nextNumber += 1;
        numbers.set(item.id, nextNumber);
        used.add(nextNumber);
        nextNumber += 1;
    }
    return numbers;
}

export function recordTransferredAnnotations(
    parentSessionId: string,
    entries: readonly TransferredAnnotationRecord[],
): void {
    ensureAccountScope();
    if (entries.length === 0) return;
    const current = recordsByParent.get(parentSessionId) ?? EMPTY_TRANSFERRED;
    const incomingById = new Map(entries.map(entry => [entry.annotation.id, entry]));
    const next = [
        ...current.filter(entry => !incomingById.has(entry.annotation.id)),
        ...entries,
    ];
    recordsByParent.set(parentSessionId, next);
    notify();
}

export function removeTransferredAnnotation(parentSessionId: string, annotationId: string): void {
    ensureAccountScope();
    const current = recordsByParent.get(parentSessionId);
    if (!current || current.length === 0) return;
    const next = current.filter(entry => entry.annotation.id !== annotationId);
    if (next.length === current.length) return;
    if (next.length === 0) recordsByParent.delete(parentSessionId);
    else recordsByParent.set(parentSessionId, next);
    notify();
}

export function rebindTransferredTarget(
    parentSessionId: string,
    oldTargetKey: string,
    newTargetKey: string,
    newTabId: string,
    newSessionId: string,
    newTitle?: string,
): void {
    ensureAccountScope();
    const current = recordsByParent.get(parentSessionId);
    if (!current || current.length === 0) return;
    let changed = false;
    const next = current.map(entry => {
        if (entry.targetKey !== oldTargetKey) return entry;
        changed = true;
        return {
            ...entry,
            targetKey: newTargetKey,
            tabId: newTabId,
            targetSessionId: newSessionId,
            targetTitle: newTitle ?? entry.targetTitle,
        };
    });
    if (!changed) return;
    recordsByParent.set(parentSessionId, next);
    notify();
}

export function rebindTransferredAnnotationsById(
    parentSessionId: string,
    annotationIds: readonly string[],
    target: {
        targetKey: string;
        tabId: string;
        targetTitle: string;
        targetSessionId?: string;
    },
): void {
    ensureAccountScope();
    const current = recordsByParent.get(parentSessionId);
    if (!current || current.length === 0 || annotationIds.length === 0) return;
    const idSet = new Set(annotationIds);
    let changed = false;
    const next = current.map(entry => {
        if (!idSet.has(entry.annotation.id)) return entry;
        changed = true;
        return {
            ...entry,
            targetKey: target.targetKey,
            tabId: target.tabId,
            targetTitle: target.targetTitle,
            targetSessionId: target.targetSessionId,
        };
    });
    if (!changed) return;
    recordsByParent.set(parentSessionId, next);
    notify();
}

export function clearTransferredForTarget(parentSessionId: string, targetKeyOrSessionId: string): void {
    ensureAccountScope();
    const current = recordsByParent.get(parentSessionId);
    if (!current || current.length === 0) return;
    const next = current.filter(
        entry => entry.targetKey !== targetKeyOrSessionId && entry.targetSessionId !== targetKeyOrSessionId,
    );
    if (next.length === current.length) return;
    if (next.length === 0) recordsByParent.delete(parentSessionId);
    else recordsByParent.set(parentSessionId, next);
    notify();
}

export function resetTransferredAnnotationsForTest(): void {
    recordsByParent.clear();
    notify();
}

export function subscribeTransferredAnnotations(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useTransferredAnnotations(parentSessionId: string | undefined): readonly TransferredAnnotationRecord[] {
    return useSyncExternalStore(
        subscribeTransferredAnnotations,
        useCallback(
            () => (parentSessionId ? getTransferredAnnotations(parentSessionId) : EMPTY_TRANSFERRED),
            [parentSessionId],
        ),
        () => EMPTY_TRANSFERRED,
    );
}
