import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

/**
 * Daemon regular workers are detached group leaders. Providers such as Codex
 * app-server may place their own helper subprocesses (e.g. MCP stdio bridge,
 * code-mode host) into self-rooted child process groups. Return every process
 * group owned exclusively by `pid`'s subtree, or null if any descendant joins
 * a foreign group or shares a group with an outside process. Never signal a
 * PID group; callers may only wait until every returned group exits.
 */
export function resolveIsolatedNativeProcessGroups(pid: number, table: string): number[] | null {
    const rows = table.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
        .filter(row => row.length === 3 && row.every(Number.isSafeInteger));
    const root = rows.find(row => row[0] === pid);
    if (!root || root[2] !== pid) return null;
    const descendants = new Set([pid]);
    for (;;) {
        const before = descendants.size;
        for (const [id, parent] of rows) if (descendants.has(parent)) descendants.add(id);
        if (before === descendants.size) break;
    }
    const groups = new Set<number>([pid]);
    for (const [id, , group] of rows) {
        if (!descendants.has(id)) continue;
        if (!descendants.has(group)) return null;
        groups.add(group);
    }
    if (rows.some(([id, , group]) => !descendants.has(id) && groups.has(group))) return null;
    return [...groups].sort((a, b) => a - b);
}
export function hasIsolatedNativeProcessGroup(pid: number, table: string): boolean {
    return resolveIsolatedNativeProcessGroups(pid, table) !== null;
}
export async function verifyNativeProcessGroups(pid: number): Promise<number[] | null> {
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,pgid='], { timeout: 3000, maxBuffer: 2 * 1024 * 1024 });
    return resolveIsolatedNativeProcessGroups(pid, stdout);
}
export async function verifyNativeProcessGroup(pid: number): Promise<boolean> {
    return (await verifyNativeProcessGroups(pid)) !== null;
}
/** A bounded local process-exit wait, without querying any relay/task status. */
export async function awaitNativeProcessGroupExit(groups: number | readonly number[]): Promise<void> {
    const targets = [...new Set(Array.isArray(groups) ? groups : [groups])];
    if (targets.length === 0 || targets.some(group => !Number.isSafeInteger(group) || group <= 0)) {
        throw new Error('The previous native process group cannot be verified.');
    }
    for (let attempt = 0; attempt < 50; attempt++) {
        let alive = false;
        for (const group of targets) {
            try { process.kill(-group, 0); alive = true; break; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        }
        if (!alive) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The previous native process group has not exited; its thread was not resumed.');
}
