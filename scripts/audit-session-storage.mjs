// Count exact copies without reading credentials, disclosing filenames or modifying history.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const stat = path => lstat(path, { bigint: true });
async function digest(item) {
    const file = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        if (!same(item.info, await file.stat({ bigint: true }))) return;
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
        if (same(item.info, await file.stat({ bigint: true }))) return hash.digest('hex');
    } finally { await file.close(); }
}
export async function audit(home) {
    const result = { cache: { count: 0, bytes: 0 }, homes: { count: 0, bytes: 0 },
        exactHomeCopies: 0, exactHomeBytes: 0, sameInode: 0, uncertain: 0, skippedLinks: 0 };
    const groups = new Map();
    async function walk(dir, kind, level) {
        try {
            if (!(await stat(dir)).isDirectory()) { result.skippedLinks++; return; }
            for (const entry of await readdir(dir, { withFileTypes: true })) {
                const path = join(dir, entry.name);
                if (entry.isSymbolicLink()) { result.skippedLinks++; continue; }
                if (entry.isDirectory()) {
                    if (level === 0 ? (kind === 'homes' || /^[a-f0-9]{64}$/.test(entry.name)) :
                        level === 1 ? ['sessions', 'archived_sessions'].includes(entry.name) :
                        level < 5 && /^\d{2,4}$/.test(entry.name)) await walk(path, kind, level + 1);
                } else if (level >= 2 && entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) {
                    const info = await stat(path);
                    if (!info.isFile() || info.size === 0n) { result.uncertain++; continue; }
                    result[kind].count++;
                    result[kind].bytes += Number(info.size);
                    const key = entry.name + '|' + info.size;
                    const items = groups.get(key) ?? [];
                    items.push({ path, kind, info });
                    groups.set(key, items);
                }
            }
        } catch { result.uncertain++; }
    }
    for (const kind of ['cache', 'homes']) await walk(join(home, 'codex-session-' + kind), kind, 0);
    for (const items of groups.values()) {
        if (!items.some(i => i.kind === 'cache') || !items.some(i => i.kind === 'homes')) continue;
        const matched = new Map();
        for (const item of items) {
            try {
                const hash = await digest(item);
                if (!hash) { result.uncertain++; continue; }
                if (item.kind === 'cache') { matched.set(hash, item); continue; }
                const other = matched.get(hash);
                if (!other) continue;
                if (!same(other.info, await stat(other.path)) || !same(item.info, await stat(item.path))) {
                    result.uncertain++; continue;
                }
                if (other.info.dev === item.info.dev && other.info.ino === item.info.ino) result.sameInode++;
                else { result.exactHomeCopies++; result.exactHomeBytes += Number(item.info.size); }
            } catch { result.uncertain++; }
        }
    }
    return result;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const result = await audit(join(homedir(), '.happy'));
    console.log(JSON.stringify(result));
    if (result.uncertain) process.exitCode = 2;
}
