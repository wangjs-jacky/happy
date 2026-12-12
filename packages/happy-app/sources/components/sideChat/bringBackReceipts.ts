import * as accountRuntime from '@/auth/accountRuntime';

export type BringBackRetirementEntry = {
    id: string;
    revision: number;
};

const STORAGE_KEY_BASE = 'paws-bring-back-retired-v1';
const MAX_ENTRIES = 128;

function isRuntimeCurrent(): boolean {
    try {
        const fn = (accountRuntime as Record<string, unknown>).accountRuntimeCurrent;
        if (typeof fn === 'function') return Boolean((fn as () => boolean)());
    } catch {
        // Partial test mocks may omit accountRuntimeCurrent.
    }
    return true;
}

function storageKey(): string | null {
    if (!isRuntimeCurrent()) return null;
    try {
        const fn = (accountRuntime as Record<string, unknown>).accountStorageId;
        if (typeof fn === 'function') {
            const scoped = (fn as (base: string) => string)(STORAGE_KEY_BASE);
            if (typeof scoped === 'string' && scoped.length > 0) return scoped;
        }
    } catch {
        // Partial test mocks may omit accountStorageId.
    }
    try {
        const fn = (accountRuntime as Record<string, unknown>).getActiveAccountKey;
        if (typeof fn === 'function') {
            const key = (fn as () => string | null)();
            if (typeof key === 'string' && key.length > 0) return `${STORAGE_KEY_BASE}:${key}`;
        }
    } catch {
        // Partial test mocks may omit getActiveAccountKey.
    }
    return `${STORAGE_KEY_BASE}:default`;
}

function getWebStorage(): Storage | null {
    try {
        if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
            return globalThis.localStorage;
        }
    } catch {
        // Sandboxed or unavailable storage.
    }
    return null;
}

const memoryReceipts = new Map<string, BringBackRetirementEntry[]>();

function readRawList(key: string): BringBackRetirementEntry[] {
    const web = getWebStorage();
    if (web) {
        try {
            const raw = web.getItem(key);
            if (!raw) return memoryReceipts.get(key) ?? [];
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                const valid = parsed.filter(
                    (entry): entry is BringBackRetirementEntry =>
                        Boolean(entry)
                        && typeof entry.id === 'string' && entry.id.length > 0
                        && typeof entry.revision === 'number' && Number.isInteger(entry.revision) && entry.revision >= 0,
                );
                memoryReceipts.set(key, valid);
                return valid;
            }
        } catch {
            // Fall through to memory fallback.
        }
    }
    return memoryReceipts.get(key) ?? [];
}

function writeRawList(key: string, entries: BringBackRetirementEntry[]): void {
    const trimmed = entries.slice(-MAX_ENTRIES);
    memoryReceipts.set(key, trimmed);
    const web = getWebStorage();
    if (web) {
        try {
            if (trimmed.length === 0) web.removeItem(key);
            else web.setItem(key, JSON.stringify(trimmed));
        } catch {
            // Keep in-memory receipts even if localStorage quota is exhausted.
        }
    }
}

export function readBringBackRetiredReceipts(): readonly BringBackRetirementEntry[] {
    const key = storageKey();
    if (!key) return [];
    return readRawList(key);
}

export function recordBringBackRetiredReceipts(entries: ReadonlyArray<BringBackRetirementEntry>): void {
    const key = storageKey();
    if (!key || entries.length === 0) return;
    const current = readRawList(key);
    const seen = new Set(current.map(e => `${e.id}:${e.revision}`));
    const next = [...current];
    let changed = false;
    for (const entry of entries) {
        const token = `${entry.id}:${entry.revision}`;
        if (seen.has(token)) continue;
        seen.add(token);
        next.push({ id: entry.id, revision: entry.revision });
        changed = true;
    }
    if (changed) writeRawList(key, next);
}

export function clearBringBackRetiredReceipts(ids: readonly string[]): void {
    const key = storageKey();
    if (!key || ids.length === 0) return;
    const idSet = new Set(ids);
    const current = readRawList(key);
    const next = current.filter(entry => !idSet.has(entry.id));
    if (next.length !== current.length) {
        writeRawList(key, next);
    }
}

export function purgeBringBackRetiredReceipts(): void {
    const key = storageKey();
    if (!key) return;
    memoryReceipts.delete(key);
    const web = getWebStorage();
    if (web) {
        try { web.removeItem(key); } catch { /* ignore */ }
    }
}
