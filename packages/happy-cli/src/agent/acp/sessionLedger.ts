import { lstatSync, openSync, closeSync, fstatSync, readSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function validAcpId(id: unknown): id is string {
    return typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

/** Never infer ownership from the newest conversation or from timestamps. */
export function hasLocalLedger(id: unknown, home = homedir()): id is string {
    if (!validAcpId(id)) return false;
    try {
        let directory = home;
        for (const part of ['.gemini', 'antigravity-cli', 'conversations']) {
            directory = join(directory, part);
            if (!lstatSync(directory).isDirectory()) return false;
        }
        const fd = openSync(join(directory, id + '.db'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.size < 100 || info.uid !== process.getuid?.()) return false;
            const header = Buffer.alloc(16);
            return readSync(fd, header, 0, header.length, 0) === 16 && header.toString('ascii') === 'SQLite format 3\0';
        } finally { closeSync(fd); }
    } catch { return false; }
}
