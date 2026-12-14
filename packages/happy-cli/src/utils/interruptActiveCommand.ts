import { execFile } from 'node:child_process';
import { readlinkSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { sanitizeActivityLabel, unwrapShellCommand } from '@/api/sessionLiveActivity';

const execFileAsync = promisify(execFile);

export type InterruptCommandRequest = {
  turnId?: string;
  toolCallId?: string;
  signal?: 'SIGINT' | 'SIGTERM';
};

export type InterruptCommandErrorCode =
  | 'no_active_turn'
  | 'turn_changed'
  | 'tool_changed'
  | 'not_interruptible'
  | 'no_agent_process'
  | 'no_matching_process'
  | 'ambiguous_process'
  | 'unsupported_platform'
  | 'signal_failed';

export type InterruptCommandResponse =
  | {
      ok: true;
      signal: 'SIGINT' | 'SIGTERM';
      targetPid: number;
      terminatedPids: number[];
      commandPreview: string;
      exited: boolean;
    }
  | {
      ok: false;
      code: InterruptCommandErrorCode;
      message: string;
    };

export type ProcessEntry = {
  pid: number;
  ppid: number;
  pgid: number;
  elapsedMs: number;
  args: string;
};

export type CommandInterruptContext = {
  agentPid?: number;
  /** Unix domain socket path for shared Codex app-server (resolved via lsof if agentPid absent). */
  sharedSocketPath?: string;
  /** True when multiple sessions may share `agentPid` (enforces strict cwd + command unique matching). */
  sharedParent: boolean;
  /** Session workspace directory used as fallback cwd expectation. */
  sessionPath?: string;
};

export type InterruptCommandTarget = {
  command: string;
  cwd?: string;
  startedAt: number;
};

export type ProcessInspector = {
  platform?: NodeJS.Platform;
  workerPid?: number;
  now?: () => number;
  listProcesses?: () => Promise<ProcessEntry[]>;
  getProcessCwd?: (pid: number) => Promise<string | null>;
  resolveUnixSocketPid?: (socketPath: string) => Promise<number | undefined>;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  isProcessAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  exitWaitMs?: number;
  exitPollMs?: number;
};

const PROTECTED_ARG_PATTERNS = [
  /\bcloudflared\b/i,
  /\bhappyMcpStdioBridge\b/i,
  /\bpaws-antigravity-egress\b/i,
  /\bantigravity-cli\b/i,
  /\bcodex\b.*\bapp-server\b/i,
  /@anthropic-ai\/claude-code/i,
  /\bclaude-agent-sdk\b/i,
  /\bhappy-cli\b/i,
];

const PROTECTED_AGENT_BINARIES = new Set([
  'agy',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'cloudflared',
]);

const GENERIC_SHELL_TOKENS = new Set([
  'cd', '&&', '||', ';', '|', 'export', 'env', 'sh', 'zsh', 'bash', 'dash',
  '-c', '-lc', '-l', 'sudo', 'nohup', 'time', 'set', 'echo', 'true', 'false',
  'if', 'then', 'fi', 'do', 'done', 'for', 'in', 'while', 'node', 'npx', 'pnpm', 'npm', 'yarn', 'python', 'python3',
]);

/**
 * Parse `ps` `etime` format `[[dd-]hh:]mm:ss` into milliseconds.
 * Locale-independent across macOS and Linux.
 */
export function parsePsElapsedMs(etime: string): number | null {
  const trimmed = etime.trim();
  const match = trimmed.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return null;
  const days = match[1] ? Number.parseInt(match[1], 10) : 0;
  const hours = match[2] ? Number.parseInt(match[2], 10) : 0;
  const minutes = Number.parseInt(match[3], 10);
  const seconds = Number.parseInt(match[4], 10);
  if (![days, hours, minutes, seconds].every(Number.isFinite)) return null;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/**
 * Parse `ps -axo pid=,ppid=,pgid=,etime=,args=` output.
 * Keeping `args=` last makes parsing completely immune to spaces inside paths
 * such as `/Volumes/ZHITAI TiPlus7100s/...`.
 */
export function parsePsOutput(stdout: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\s\S]+)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const pgid = Number.parseInt(match[3], 10);
    const elapsedMs = parsePsElapsedMs(match[4]);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid) || elapsedMs === null) {
      continue;
    }
    entries.push({ pid, ppid, pgid, elapsedMs, args: match[5].trim() });
  }
  return entries;
}

export async function defaultListProcesses(): Promise<ProcessEntry[]> {
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,pgid=,etime=,args='], {
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parsePsOutput(stdout);
}

function normalizeDirPath(dir: string | null | undefined): string | null {
  if (!dir) return null;
  const trimmed = dir.trim();
  if (!trimmed) return null;
  try {
    return realpathSync(trimmed).replace(/\/+$/, '') || '/';
  } catch {
    return trimmed.replace(/\/+$/, '') || '/';
  }
}

export async function defaultGetProcessCwd(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      return normalizeDirPath(readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
        timeout: 3_000,
        maxBuffer: 512 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith('n') && line.length > 1) {
          return normalizeDirPath(line.slice(1));
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function defaultResolveUnixSocketPid(socketPath: string): Promise<number | undefined> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  try {
    const { stdout } = await execFileAsync('lsof', ['-t', '--', socketPath], {
      timeout: 3_000,
      maxBuffer: 128 * 1024,
    });
    const pids = stdout
      .split(/\r?\n/)
      .map(s => Number.parseInt(s.trim(), 10))
      .filter(n => Number.isInteger(n) && n > 1 && n !== process.pid);
    // Only trust a unique listening PID; never guess among multiple owners.
    const unique = [...new Set(pids)];
    return unique.length === 1 ? unique[0] : undefined;
  } catch {
    return undefined;
  }
}

function firstArgBasename(args: string): string {
  const firstToken = args.trim().split(/\s+/)[0] ?? '';
  return basename(firstToken).toLowerCase();
}

export function isProtectedProcess(entry: ProcessEntry, protectedPids: ReadonlySet<number>): boolean {
  if (protectedPids.has(entry.pid)) return true;
  if (PROTECTED_AGENT_BINARIES.has(firstArgBasename(entry.args))) return true;
  for (const pattern of PROTECTED_ARG_PATTERNS) {
    if (pattern.test(entry.args)) return true;
  }
  return false;
}

/**
 * Extract discriminating command tokens from a shell command string (dropping
 * shell wrappers, quotes, and leading `cd <dir> &&` prefixes) for matching
 * against `ps args`.
 */
export function extractCommandSignature(rawCommand: string): {
  distinctiveTokens: string[];
  allTokens: string[];
} {
  let cmd = unwrapShellCommand(rawCommand).replace(/[\r\n\t]+/g, ' ').trim();
  // Strip leading `cd "..." &&` or `cd '...' &&` or `cd path &&`
  cmd = cmd.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*/i, '').trim();
  const rawTokens = cmd
    .replace(/["'()]/g, ' ')
    .split(/\s+/)
    .map(token => token.trim())
    .filter(token => token.length >= 2);
  const allTokens = [...new Set(rawTokens.map(t => t.toLowerCase()))];
  const distinctiveTokens = allTokens.filter(t => !GENERIC_SHELL_TOKENS.has(t) && !t.startsWith('-') && !t.includes('='));
  return { distinctiveTokens, allTokens };
}

function subtreeMatchesCommand(subtree: readonly ProcessEntry[], rawCommand: string): boolean {
  const { distinctiveTokens, allTokens } = extractCommandSignature(rawCommand);
  if (allTokens.length === 0) return false;
  const combinedArgs = subtree.map(e => e.args.toLowerCase()).join(' ');
  const tokensToCheck = distinctiveTokens.length > 0 ? distinctiveTokens : allTokens;

  let matched = 0;
  for (const token of tokensToCheck) {
    if (combinedArgs.includes(token)) {
      matched += 1;
    } else if (token.includes('/')) {
      const base = basename(token);
      if (base.length >= 3 && combinedArgs.includes(base)) matched += 1;
    }
  }
  if (tokensToCheck.length === 1) return matched === 1;
  return matched >= Math.min(2, tokensToCheck.length);
}

function collectSubtreePostOrder(rootPid: number, childrenByParent: Map<number, ProcessEntry[]>, byPid: Map<number, ProcessEntry>): ProcessEntry[] {
  const visited = new Set<number>();
  const result: ProcessEntry[] = [];
  const visit = (pid: number) => {
    if (visited.has(pid)) return;
    visited.add(pid);
    for (const child of childrenByParent.get(pid) ?? []) {
      visit(child.pid);
    }
    const entry = byPid.get(pid);
    if (entry) result.push(entry);
  };
  visit(rootPid);
  return result;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function defaultSendSignal(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function cwdMatchesExpected(procCwd: string | null, expectedDirs: readonly string[]): boolean | null {
  if (!procCwd || expectedDirs.length === 0) return null;
  for (const expected of expectedDirs) {
    if (procCwd === expected || procCwd.startsWith(`${expected}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Safely interrupt ONLY the active local shell command belonging to the current
 * session turn, leaving the parent agent process, workspace edits, and sibling
 * sessions completely untouched.
 *
 * Fail-closed: if a unique target command process cannot be verified under the
 * session's agent process tree, returns `{ ok: false, code }` without sending
 * any signal.
 */
export async function interruptActiveCommand(
  context: CommandInterruptContext,
  target: InterruptCommandTarget,
  signal: 'SIGINT' | 'SIGTERM' = 'SIGINT',
  inspector: ProcessInspector = {},
): Promise<InterruptCommandResponse> {
  const platform = inspector.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    return {
      ok: false,
      code: 'unsupported_platform',
      message: 'Targeted command interruption is currently supported on macOS and Linux only.',
    };
  }

  const workerPid = inspector.workerPid ?? process.pid;
  const now = inspector.now ?? (() => Date.now());
  const listProcesses = inspector.listProcesses ?? defaultListProcesses;
  const getProcessCwd = inspector.getProcessCwd ?? defaultGetProcessCwd;
  const resolveUnixSocketPid = inspector.resolveUnixSocketPid ?? defaultResolveUnixSocketPid;
  const sendSignal = inspector.sendSignal ?? defaultSendSignal;
  const isProcessAlive = inspector.isProcessAlive ?? defaultIsProcessAlive;
  const sleep = inspector.sleep ?? defaultSleep;
  const exitWaitMs = inspector.exitWaitMs ?? 5_000;
  const exitPollMs = inspector.exitPollMs ?? 150;

  let agentPid = context.agentPid;
  if (!agentPid && context.sharedSocketPath) {
    agentPid = await resolveUnixSocketPid(context.sharedSocketPath);
  }
  if (!agentPid || !Number.isInteger(agentPid) || agentPid <= 1) {
    return {
      ok: false,
      code: 'no_agent_process',
      message: 'Cannot locate the active agent process for this session.',
    };
  }

  const processes = await listProcesses();
  const byPid = new Map<number, ProcessEntry>();
  const childrenByParent = new Map<number, ProcessEntry[]>();
  for (const entry of processes) {
    byPid.set(entry.pid, entry);
    const list = childrenByParent.get(entry.ppid) ?? [];
    list.push(entry);
    childrenByParent.set(entry.ppid, list);
  }

  const agentEntry = byPid.get(agentPid);
  if (!agentEntry) {
    return {
      ok: false,
      code: 'no_agent_process',
      message: 'The session agent process is no longer running.',
    };
  }

  // Build protected PID set: worker, agent root, and all ancestors of agent root.
  const protectedPids = new Set<number>([workerPid, agentPid]);
  let cursor: ProcessEntry | undefined = agentEntry;
  while (cursor && cursor.ppid > 1 && !protectedPids.has(cursor.ppid)) {
    protectedPids.add(cursor.ppid);
    cursor = byPid.get(cursor.ppid);
  }

  // Walk descendants of agentPid; skip protected processes as targets, while still
  // descending through protected agent binaries (e.g. worker -> claude -> bash).
  const toolElapsedMs = Math.max(0, now() - target.startedAt);
  const maxAllowedElapsedMs = toolElapsedMs + 15_000;

  const candidateRootPids: number[] = [];
  const visited = new Set<number>([agentPid]);

  const walk = (parentPid: number) => {
    for (const child of childrenByParent.get(parentPid) ?? []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      if (isProtectedProcess(child, protectedPids)) {
        // Protected runtime process (e.g., `claude` spawned by worker): NEVER target
        // it, but inspect its children for the active shell command.
        walk(child.pid);
        continue;
      }
      if (child.elapsedMs > maxAllowedElapsedMs) {
        // Resident helper process predating the active tool call (e.g., agy's
        // long-lived helper node process). Descend just in case, never target it.
        walk(child.pid);
        continue;
      }
      candidateRootPids.push(child.pid);
    }
  };
  walk(agentPid);

  if (candidateRootPids.length === 0) {
    return {
      ok: false,
      code: 'no_matching_process',
      message: 'No active child command process was found for this tool call.',
    };
  }

  const expectedDirs = [normalizeDirPath(target.cwd), normalizeDirPath(context.sessionPath)]
    .filter((d): d is string => Boolean(d));

  type ScoredCandidate = {
    root: ProcessEntry;
    subtree: ProcessEntry[];
    commandMatched: boolean;
    cwdMatched: boolean | null | undefined;
    elapsedDiffMs: number;
  };

  const candidates: ScoredCandidate[] = [];
  for (const rootPid of candidateRootPids) {
    const rawSubtree = collectSubtreePostOrder(rootPid, childrenByParent, byPid);
    const safeSubtree = rawSubtree.filter(entry => !isProtectedProcess(entry, protectedPids));
    const root = byPid.get(rootPid);
    if (!root || safeSubtree.length === 0) continue;

    candidates.push({
      root,
      subtree: safeSubtree,
      commandMatched: subtreeMatchesCommand(safeSubtree, target.command),
      cwdMatched: undefined,
      elapsedDiffMs: Math.abs(root.elapsedMs - toolElapsedMs),
    });
  }

  // Resolve process cwd lazily (avoid slow macOS `lsof` calls unless needed by
  // shared-parent verification, tie-breaking, or single-subtree fallback).
  const resolveCwdMatch = async (candidate: ScoredCandidate): Promise<boolean | null> => {
    if (candidate.cwdMatched !== undefined) return candidate.cwdMatched;
    if (expectedDirs.length === 0) {
      candidate.cwdMatched = null;
      return null;
    }
    let result: boolean | null = null;
    const probePids = [candidate.root.pid, ...candidate.subtree.filter(e => e.pid !== candidate.root.pid).slice(0, 2).map(e => e.pid)];
    for (const pid of probePids) {
      const procCwd = await getProcessCwd(pid);
      const match = cwdMatchesExpected(procCwd, expectedDirs);
      if (match === true) {
        result = true;
        break;
      }
      if (match === false && result === null) {
        result = false;
      }
    }
    candidate.cwdMatched = result;
    return result;
  };

  let selected: ScoredCandidate | undefined;
  if (context.sharedParent) {
    // Shared parent (e.g. shared Codex app-server): fail-closed unless BOTH
    // command signature AND workspace cwd uniquely identify a single subtree.
    const commandMatches = candidates.filter(c => c.commandMatched);
    const strictMatches: ScoredCandidate[] = [];
    for (const candidate of commandMatches) {
      if ((await resolveCwdMatch(candidate)) === true) {
        strictMatches.push(candidate);
      }
    }
    if (strictMatches.length === 0) {
      return {
        ok: false,
        code: 'no_matching_process',
        message: 'Could not uniquely verify the command process inside the shared runtime; refusing to signal.',
      };
    }
    if (strictMatches.length > 1) {
      return {
        ok: false,
        code: 'ambiguous_process',
        message: 'Multiple matching command processes exist in the shared runtime; refusing to signal to protect other sessions.',
      };
    }
    selected = strictMatches[0];
  } else {
    const commandMatches = candidates.filter(c => c.commandMatched);
    if (commandMatches.length === 1) {
      selected = commandMatches[0];
    } else if (commandMatches.length > 1) {
      const cwdFiltered: ScoredCandidate[] = [];
      for (const candidate of commandMatches) {
        if ((await resolveCwdMatch(candidate)) === true) {
          cwdFiltered.push(candidate);
        }
      }
      if (cwdFiltered.length === 1) {
        selected = cwdFiltered[0];
      } else {
        return {
          ok: false,
          code: 'ambiguous_process',
          message: 'Multiple active child commands match; refusing to signal.',
        };
      }
    } else if (candidates.length === 1 && candidates[0].root.elapsedMs <= toolElapsedMs + 5_000 && (await resolveCwdMatch(candidates[0])) !== false) {
      // Dedicated agent child with exactly one newly spawned command subtree.
      selected = candidates[0];
    } else if (candidates.length > 1) {
      return {
        ok: false,
        code: 'ambiguous_process',
        message: 'Multiple child processes are active and none uniquely matched the command.',
      };
    } else {
      return {
        ok: false,
        code: 'no_matching_process',
        message: 'No child process matched the active command and workspace.',
      };
    }
  }

  const targetSubtreePids = new Set(selected.subtree.map(e => e.pid));
  // Safety check: only signal a process group if EVERY process in that PGID belongs
  // to our verified subtree (never touches agentRoot, worker, or sibling sessions)
  // AND every subtree member shares that PGID; otherwise signal verified PIDs leaves-to-root.
  const rootPgid = selected.root.pgid;
  const pgidSafeToSignal = rootPgid > 1
    && rootPgid !== agentEntry.pgid
    && !protectedPids.has(rootPgid)
    && selected.subtree.every(entry => entry.pgid === rootPgid)
    && processes.every(entry => entry.pgid !== rootPgid || targetSubtreePids.has(entry.pid));

  const signalledPids: number[] = [];
  let signalledAny = false;
  try {
    if (pgidSafeToSignal) {
      sendSignal(-rootPgid, signal);
      signalledAny = true;
      signalledPids.push(...selected.subtree.map(e => e.pid));
    } else {
      // Post-order (leaves to root) so child commands receive SIGINT directly
      // without touching any process outside the verified subtree.
      for (const entry of selected.subtree) {
        try {
          sendSignal(entry.pid, signal);
          signalledAny = true;
          signalledPids.push(entry.pid);
        } catch (error: any) {
          if (error?.code !== 'ESRCH') throw error;
        }
      }
    }
  } catch (error: any) {
    if (error?.code !== 'ESRCH' || !signalledAny) {
      return {
        ok: false,
        code: 'signal_failed',
        message: `Failed to send ${signal} to command process: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const deadline = now() + exitWaitMs;
  let exited = false;
  while (true) {
    const anyAlive = selected.subtree.some(entry => isProcessAlive(entry.pid));
    if (!anyAlive) {
      exited = true;
      break;
    }
    if (now() >= deadline) {
      break;
    }
    await sleep(exitPollMs);
  }

  return {
    ok: true,
    signal,
    targetPid: selected.root.pid,
    terminatedPids: signalledPids,
    commandPreview: sanitizeActivityLabel(target.command) ?? target.command.slice(0, 120),
    exited,
  };
}
