import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
type Provider = 'antigravity' | 'codex';

// Only inspect at a requested retirement. Never log or persist process arguments.
// An unknown descendant could be a preview server, build, or background tool.
export function onlyProviderRuntime(table: string, root: number, provider: Provider): boolean {
    const children = new Map<number, { pid: number; cmd: string }[]>();
    const seen = new Set<number>();
    for (const line of table.trim().split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (!match) return false;
        const pid = Number(match[1]), parent = Number(match[2]);
        if (seen.has(pid)) return false;
        seen.add(pid);
        const list = children.get(parent) ?? [];
        list.push({ pid, cmd: match[3].trim() });
        children.set(parent, list);
    }
    const native = children.get(root) ?? [];
    if (!seen.has(root) || native.length !== 1) return false;
    const entry = provider === 'antigravity' ? /^(?:\S*\/)?agy acp$/ : /^(?:\S*\/)?codex app-server --listen stdio:\/\/(?:\s|$)/;
    if (!entry.test(native[0].cmd)) return false;
    const queue = [native[0].pid];
    for (const parent of queue) {
        for (const { pid, cmd } of children.get(parent) ?? []) {
            if (queue.includes(pid)) return false;
            const bridge = /^(?:\S*\/)?node (?:--no-warnings --no-deprecation )?.*\/(?:happy-mcp|happyMcpStdioBridge)\.mjs --url http:\/\/127\.0\.0\.1:\d+(?:\/(?:mcp\/[a-f0-9]+)?)?(?:\s|$)/.test(cmd);
            const helper = provider === 'codex' && parent === native[0].pid &&
                (/^\/Applications\/ChatGPT\.app\/Contents\/Resources\/cua_node\/bin\/node_repl(?:\s|$)/.test(cmd)
                || /^\S*\/codex-code-mode-host(?:\s|$)/.test(cmd)
                || /^(?:\S*\/)?node --experimental-strip-types mcp\.ts$/.test(cmd));
            if (!bridge && !helper) return false;
            queue.push(pid);
        }
    }
    return true;
}
export async function runtimeOnly(provider: Provider): Promise<boolean> {
    try {
        // ps is itself a short-lived child of this worker. Exclude only its own PID.
        const job = run('ps', ['-awwxo', 'pid=,ppid=,command='], { maxBuffer: 16 * 1024 * 1024, timeout: 4000 });
        const pid = job.child.pid;
        const { stdout, stderr } = await job;
        if (!pid || stderr) return false;
        const table = stdout.split('\n').filter(line => Number(line.trim().split(/\s+/, 1)[0]) !== pid).join('\n');
        return onlyProviderRuntime(table, process.pid, provider);
    } catch { return false; }
}
