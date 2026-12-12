/**
 * Per-draft async mutex serializing annotation moves/drops, draft closure,
 * and first-send materialization so concurrent operations on the same draft
 * key cannot interleave or observe partial transfers (R2-P1-2).
 */
const tails = new Map<string, Promise<unknown>>();
const activeLocks = new Set<string>();

export function runDraftExclusive<T>(draftKey: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(draftKey) ?? Promise.resolve();
    const run = async (): Promise<T> => {
        activeLocks.add(draftKey);
        try {
            return await task();
        } finally {
            activeLocks.delete(draftKey);
        }
    };
    const next = previous.then(run, run);
    const tail = next.catch(() => {});
    tails.set(draftKey, tail);
    void tail.finally(() => {
        if (tails.get(draftKey) === tail) {
            tails.delete(draftKey);
        }
    });
    return next;
}

/**
 * Acquires multiple draft locks in deterministic lexicographical order so
 * cross-draft annotation transfers (Draft A ↔ Draft B) can never deadlock.
 */
export function runDraftsExclusive<T>(draftKeys: readonly string[], task: () => Promise<T>): Promise<T> {
    const uniqueSorted = [...new Set(draftKeys.filter(Boolean))].sort();
    if (uniqueSorted.length === 0) return task();
    const runAt = (index: number): Promise<T> => {
        if (index >= uniqueSorted.length) return task();
        return runDraftExclusive(uniqueSorted[index], () => runAt(index + 1));
    };
    return runAt(0);
}

export function isDraftOperationInFlight(draftKey: string): boolean {
    return activeLocks.has(draftKey) || tails.has(draftKey);
}

export function resetDraftLocksForTest(): void {
    tails.clear();
    activeLocks.clear();
}
