import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { awaitNativeProcessGroupExit, hasIsolatedNativeProcessGroup, resolveIsolatedNativeProcessGroups, verifyNativeProcessGroups } from './nativeProcessGroup';
describe('native process ownership and exit', () => {
    it('accepts a detached wrapper and self-rooted helper subprocess groups while rejecting foreign or shared groups', () => {
        expect(resolveIsolatedNativeProcessGroups(100, '100 1 100\n101 100 100\n102 101 100\n200 1 200')).toEqual([100]);
        // Codex app-server places MCP bridges and code-mode helpers in self-rooted child groups.
        expect(resolveIsolatedNativeProcessGroups(100, '100 1 100\n101 100 100\n102 101 102\n103 101 103\n200 1 200')).toEqual([100, 102, 103]);
        expect(hasIsolatedNativeProcessGroup(100, '100 1 100\n101 100 100\n102 101 102')).toBe(true);
        // Reject non-leader root, descendant in a foreign group, outside process sharing a child group, or missing root.
        expect(resolveIsolatedNativeProcessGroups(100, '100 1 99\n101 100 99')).toBeNull();
        expect(resolveIsolatedNativeProcessGroups(100, '100 1 100\n101 100 99')).toBeNull();
        expect(resolveIsolatedNativeProcessGroups(100, '100 1 100\n101 100 101\n202 1 101')).toBeNull();
        expect(resolveIsolatedNativeProcessGroups(100, '101 1 100')).toBeNull();
        expect(hasIsolatedNativeProcessGroup(100, '100 1 100\n101 100 99')).toBe(false);
    });
    it('waits for every captured native process group and never sends another termination signal', async () => {
        vi.useFakeTimers();
        const gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
        const alive = new Set([100, 102]);
        let polls = 0;
        const probe = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
            polls++;
            const group = -pid;
            if (polls === 1 && group === 100) { alive.delete(100); return true; }
            if (polls === 3 && group === 102) { alive.delete(102); return true; }
            if (alive.has(group)) return true;
            return gone();
        });
        try {
            const waiting = awaitNativeProcessGroupExit([100, 102]);
            await vi.advanceTimersByTimeAsync(200); await waiting;
            expect(probe.mock.calls).toEqual([[-100, 0], [-100, 0], [-102, 0], [-100, 0], [-102, 0]]);
        } finally { probe.mockRestore(); vi.useRealTimers(); }
    });
    it('fails closed when any captured child group survives its wrapper', async () => {
        vi.useFakeTimers();
        const probe = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
            if (pid === -100) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
            return true;
        });
        try {
            const waiting = expect(awaitNativeProcessGroupExit([100, 102])).rejects.toThrow('not exited');
            await vi.advanceTimersByTimeAsync(5000); await waiting;
            expect(probe.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
            expect(probe.mock.calls.some(([pid]) => pid === -102)).toBe(true);
        } finally { probe.mockRestore(); vi.useRealTimers(); }
    });
    it('tracks and awaits a real detached parent with a self-rooted helper subprocess group', async () => {
        if (process.platform === 'win32') return;
        const parentScript = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'], {
  detached: true, stdio: ['pipe', 'ignore', 'ignore'],
});
process.on('SIGTERM', () => { child.stdin.end(); child.once('exit', () => process.exit(0)); });
process.send({ parentPid: process.pid, helperPid: child.pid });
`;
        const parent = spawn(process.execPath, ['-e', parentScript], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        const exited = once(parent, 'exit');
        let helperPid: number | undefined;
        try {
            const [ready] = await once(parent, 'message') as [{ parentPid: number; helperPid: number }];
            helperPid = ready.helperPid;
            const groups = await verifyNativeProcessGroups(ready.parentPid);
            expect(groups).toEqual([ready.parentPid, ready.helperPid].sort((a, b) => a - b));
            parent.kill('SIGTERM');
            await exited;
            await awaitNativeProcessGroupExit(groups!);
            for (const group of groups!) {
                expect(() => process.kill(-group, 0)).toThrow();
            }
        } finally {
            if (parent.exitCode === null && parent.signalCode === null) { parent.kill('SIGKILL'); await exited; }
            if (helperPid) { try { process.kill(helperPid, 'SIGKILL'); } catch {} }
        }
    }, 10_000);
});
