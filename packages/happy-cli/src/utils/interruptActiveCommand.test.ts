import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  extractCommandSignature,
  interruptActiveCommand,
  parsePsElapsedMs,
  parsePsOutput,
  type ProcessEntry,
} from './interruptActiveCommand';

describe('interruptActiveCommand parsers & signature matching', () => {
  it('parses ps etime across mm:ss, hh:mm:ss, and dd-hh:mm:ss', () => {
    expect(parsePsElapsedMs('00:42')).toBe(42_000);
    expect(parsePsElapsedMs('12:05')).toBe((12 * 60 + 5) * 1000);
    expect(parsePsElapsedMs('02:10:03')).toBe(((2 * 3600) + 600 + 3) * 1000);
    expect(parsePsElapsedMs('01-23:36:07')).toBe((((24 + 23) * 3600) + 36 * 60 + 7) * 1000);
    expect(parsePsElapsedMs('invalid')).toBeNull();
  });

  it('parses ps output safely even when args contain spaces in paths', () => {
    const sample = [
      '14301     1 14301 01-23:37:06 /Users/jacky/.nvm/versions/node/v24.20.0/bin/node /Volumes/ZHITAI TiPlus7100s/Development/happy/dist/index.mjs',
      '14309 14301 14309 01-23:36:07 /Users/jacky/.local/share/paws-antigravity-egress/official/agy --stdio',
      '59116 14309 59116    04:38:12 /bin/zsh -lc cd "/Volumes/ZHITAI TiPlus7100s/Development/jacky-github/happy--steward-phase1/packages/happy-app" && pnpm test',
      '59134 59116 59116    04:38:10 node /Volumes/ZHITAI TiPlus7100s/Development/jacky-github/happy--steward-phase1/node_modules/.bin/vitest',
    ].join('\n');
    const parsed = parsePsOutput(sample);
    expect(parsed).toHaveLength(4);
    expect(parsed[2]).toMatchObject({ pid: 59116, ppid: 14309, pgid: 59116 });
    expect(parsed[2].args).toContain('ZHITAI TiPlus7100s');
    expect(parsed[2].args).toContain('pnpm test');
  });

  it('extracts distinctive command tokens without cd wrapper noise', () => {
    const sig = extractCommandSignature('cd "/Volumes/ZHITAI TiPlus7100s/Development/happy" && npx vitest run foo.test.ts');
    expect(sig.distinctiveTokens).toContain('vitest');
    expect(sig.distinctiveTokens).toContain('foo.test.ts');
    expect(sig.distinctiveTokens).not.toContain('cd');
  });
});

describe('interruptActiveCommand targeting & fail-closed safety', () => {
  const baseProcesses: ProcessEntry[] = [
    { pid: 14301, ppid: 1, pgid: 14301, elapsedMs: 170_000_000, args: 'node happy-cli/dist/index.mjs' },
    { pid: 14309, ppid: 14301, pgid: 14309, elapsedMs: 170_000_000, args: '/Users/jacky/.local/share/paws-antigravity-egress/official/agy' },
    // Long-lived resident helper child of agy — MUST NEVER be targeted!
    { pid: 14380, ppid: 14309, pgid: 14309, elapsedMs: 169_995_000, args: 'node /Users/jacky/helper.js' },
    // Unrelated cloudflared preview tunnel — MUST NEVER be targeted!
    { pid: 45086, ppid: 14301, pgid: 45086, elapsedMs: 36_000_000, args: 'cloudflared tunnel --url http://127.0.0.1:4173' },
    // Actual stuck command subtree started 10m ago
    { pid: 59116, ppid: 14309, pgid: 59116, elapsedMs: 600_000, args: '/bin/zsh -lc cd "/repo/packages/happy-app" && pnpm test' },
    { pid: 59134, ppid: 59116, pgid: 59116, elapsedMs: 599_000, args: 'node /repo/node_modules/.bin/vitest' },
  ];

  it('targets ONLY the stuck command PGID/subtree and never touches agy, resident helpers, or cloudflared', async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const alive = new Set<number>([14301, 14309, 14380, 45086, 59116, 59134]);

    const res = await interruptActiveCommand(
      { agentPid: 14309, sharedParent: false, sessionPath: '/repo' },
      { command: 'cd "/repo/packages/happy-app" && pnpm test', cwd: '/repo/packages/happy-app', startedAt: 1_000_000 - 600_000 },
      'SIGINT',
      {
        platform: 'darwin',
        workerPid: 14301,
        now: () => 1_000_000,
        listProcesses: async () => baseProcesses,
        getProcessCwd: async (pid) => (pid === 59116 || pid === 59134 ? '/repo/packages/happy-app' : '/repo'),
        sendSignal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === -59116) {
            alive.delete(59116);
            alive.delete(59134);
          }
        },
        isProcessAlive: (pid) => alive.has(pid),
        sleep: async () => {},
      },
    );

    expect(res).toMatchObject({
      ok: true,
      signal: 'SIGINT',
      targetPid: 59116,
      exited: true,
    });
    expect(signals).toEqual([{ pid: -59116, signal: 'SIGINT' }]);
    expect(alive.has(14309)).toBe(true);
    expect(alive.has(14380)).toBe(true);
    expect(alive.has(45086)).toBe(true);
  });

  it('falls back to individual leaf-to-root PID signals when command shares PGID with agent', async () => {
    const sharedPgidProcesses: ProcessEntry[] = baseProcesses.map(p =>
      p.pid === 59116 || p.pid === 59134 ? { ...p, pgid: 14309 } : p,
    );
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const alive = new Set<number>([14309, 59116, 59134]);

    const res = await interruptActiveCommand(
      { agentPid: 14309, sharedParent: false, sessionPath: '/repo' },
      { command: 'pnpm test', cwd: '/repo/packages/happy-app', startedAt: 1_000_000 - 600_000 },
      'SIGINT',
      {
        platform: 'darwin',
        workerPid: 14301,
        now: () => 1_000_000,
        listProcesses: async () => sharedPgidProcesses,
        getProcessCwd: async () => '/repo/packages/happy-app',
        sendSignal: (pid, signal) => {
          signals.push({ pid, signal });
          alive.delete(pid);
        },
        isProcessAlive: (pid) => alive.has(pid),
        sleep: async () => {},
      },
    );

    expect(res).toMatchObject({ ok: true, exited: true, targetPid: 59116 });
    // MUST NOT send negative PGID (-14309) because agent 14309 shares it!
    expect(signals).toEqual([
      { pid: 59134, signal: 'SIGINT' },
      { pid: 59116, signal: 'SIGINT' },
    ]);
    expect(alive.has(14309)).toBe(true);
  });

  it('fails closed (ambiguous_process) in shared parent mode when two sibling sessions run matching commands in same cwd', async () => {
    const sharedProcesses: ProcessEntry[] = [
      { pid: 2000, ppid: 1, pgid: 2000, elapsedMs: 900_000, args: 'codex app-server' },
      { pid: 2001, ppid: 2000, pgid: 2001, elapsedMs: 60_000, args: 'zsh -lc pnpm test' },
      { pid: 2002, ppid: 2000, pgid: 2002, elapsedMs: 55_000, args: 'zsh -lc pnpm test' },
    ];
    const signals: unknown[] = [];

    const res = await interruptActiveCommand(
      { agentPid: 2000, sharedParent: true, sessionPath: '/repo' },
      { command: 'pnpm test', cwd: '/repo', startedAt: 1_000_000 - 60_000 },
      'SIGINT',
      {
        platform: 'darwin',
        workerPid: 1999,
        now: () => 1_000_000,
        listProcesses: async () => sharedProcesses,
        getProcessCwd: async () => '/repo',
        sendSignal: (pid, signal) => signals.push({ pid, signal }),
        isProcessAlive: () => true,
        sleep: async () => {},
      },
    );

    expect(res).toMatchObject({ ok: false, code: 'ambiguous_process' });
    expect(signals).toHaveLength(0);
  });

  it('selects the single workspace-matching command in shared parent mode while sparing another workspace', async () => {
    const sharedProcesses: ProcessEntry[] = [
      { pid: 2000, ppid: 1, pgid: 2000, elapsedMs: 900_000, args: 'codex app-server' },
      { pid: 2001, ppid: 2000, pgid: 2001, elapsedMs: 60_000, args: 'zsh -lc pnpm test' },
      { pid: 2002, ppid: 2000, pgid: 2002, elapsedMs: 55_000, args: 'zsh -lc pnpm test' },
    ];
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const alive = new Set<number>([2000, 2001, 2002]);

    const res = await interruptActiveCommand(
      { agentPid: 2000, sharedParent: true, sessionPath: '/repo-A' },
      { command: 'pnpm test', cwd: '/repo-A', startedAt: 1_000_000 - 60_000 },
      'SIGINT',
      {
        platform: 'darwin',
        workerPid: 1999,
        now: () => 1_000_000,
        listProcesses: async () => sharedProcesses,
        getProcessCwd: async (pid) => (pid === 2001 ? '/repo-A' : '/repo-B'),
        sendSignal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === -2001) alive.delete(2001);
        },
        isProcessAlive: (pid) => alive.has(pid),
        sleep: async () => {},
      },
    );

    expect(res).toMatchObject({ ok: true, targetPid: 2001, exited: true });
    expect(signals).toEqual([{ pid: -2001, signal: 'SIGINT' }]);
    expect(alive.has(2002)).toBe(true);
  });

  it('real OS integration: sends SIGINT ONLY to a waiting child command and spares a sibling process', async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return;

    // Spawn a real dummy "agent parent" process that in turn spawns two children:
    // 1. A simulated stuck watch command ("paws-watch-sentinel")
    // 2. A sibling helper that must survive untouched
    const script = `
      const { spawn } = require('node:child_process');
      const stuck = spawn(process.execPath, ['-e', 'process.on("SIGINT", () => process.exit(130)); setInterval(() => {}, 1000);', 'paws-watch-sentinel'], { stdio: 'ignore' });
      const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', 'paws-sibling-keepalive'], { stdio: 'ignore' });
      console.log(JSON.stringify({ parentPid: process.pid, stuckPid: stuck.pid, siblingPid: sibling.pid }));
      stuck.on('exit', (code) => {
        console.log(JSON.stringify({ stuckExited: true, code }));
      });
      process.on('SIGTERM', () => {
        try { stuck.kill('SIGKILL'); } catch {}
        try { sibling.kill('SIGKILL'); } catch {}
        process.exit(0);
      });
    `;

    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const startedAt = Date.now();
    try {
      const info = await new Promise<{ parentPid: number; stuckPid: number; siblingPid: number }>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Timed out waiting for child harness')), 5000);
        parent.stdout.on('data', (chunk) => {
          buf += chunk.toString();
          const idx = buf.indexOf('\n');
          if (idx >= 0) {
            clearTimeout(timer);
            resolve(JSON.parse(buf.slice(0, idx)));
          }
        });
        parent.on('error', reject);
      });

      const result = await interruptActiveCommand(
        { agentPid: info.parentPid, sharedParent: false, sessionPath: process.cwd() },
        { command: 'paws-watch-sentinel', cwd: process.cwd(), startedAt },
        'SIGINT',
      );

      expect(result).toMatchObject({
        ok: true,
        signal: 'SIGINT',
        targetPid: info.stuckPid,
        exited: true,
      });

      // Verify parent & sibling are STILL alive!
      expect(() => process.kill(info.parentPid, 0)).not.toThrow();
      expect(() => process.kill(info.siblingPid, 0)).not.toThrow();
      // Verify stuck command really exited!
      expect(() => process.kill(info.stuckPid, 0)).toThrow();
    } finally {
      parent.kill('SIGTERM');
    }
  }, 15_000);
});
