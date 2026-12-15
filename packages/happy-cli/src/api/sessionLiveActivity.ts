import { basename } from 'node:path';
import type { SessionEnvelope, SessionTextDelta } from '@slopus/happy-wire';
import { createPausableDeadline, type PausableDeadline } from '@/agent/acp/pausableDeadline';
import type { LiveActivity, LiveActivityPhase, LiveActivityStallState } from './types';

export const LIVE_ACTIVITY_WARNING_MS = 3 * 60_000;
export const LIVE_ACTIVITY_STALL_MS = 8 * 60_000;
export const LIVE_ACTIVITY_TRANSITION_DEBOUNCE_MS = 400;
export const LIVE_ACTIVITY_PROGRESS_THROTTLE_MS = 15_000;
export const LIVE_ACTIVITY_LABEL_MAX_CHARS = 120;

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'shell_command',
  'exec_command',
  'local_shell',
  'commandexecution',
  'command_execution',
  'codexbash',
  'run_command',
  'run_terminal_cmd',
  'execute',
  'execute_command',
  'terminal',
]);

const NON_SHELL_COMMAND_TOOL_NAMES = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'view_file',
  'read',
  'write',
  'edit',
  'multiedit',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'web_search',
  'search_web',
  'update_steps',
  'todowrite',
]);

const SECRET_ASSIGNMENT_RE = /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH|COOKIE)[A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KNOWN_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const URL_CRED_RE = /\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

export type ActiveCommandTarget = {
  turnId?: string;
  callId: string;
  toolName: string;
  command: string;
  cwd?: string;
  startedAt: number;
};

type ActiveToolEntry = {
  callId: string;
  toolName: string;
  phase: 'running_command' | 'running_tool';
  label?: string;
  rawCommand?: string;
  cwd?: string;
  interruptible: boolean;
  startedAt: number;
};

function normalizeToolName(name: string | undefined): string {
  return (name ?? '').trim().toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function pickString(record: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Unwrap shell invocation wrappers like `["/bin/zsh", "-lc", "pnpm test"]` or
 * `/bin/zsh -lc "pnpm test"` so the UI displays the actual command.
 */
export function unwrapShellCommand(raw: string | string[]): string {
  if (Array.isArray(raw)) {
    const parts = raw.map(item => String(item ?? '').trim()).filter(Boolean);
    if (parts.length >= 3) {
      const bin = basename(parts[0]).toLowerCase();
      const flag = parts[1];
      if ((bin === 'zsh' || bin === 'bash' || bin === 'sh' || bin === 'dash') && /^-[a-z]*c$/i.test(flag)) {
        return parts.slice(2).join(' ').trim();
      }
      if ((bin === 'cmd' || bin === 'cmd.exe') && /^\/c$/i.test(flag)) {
        return parts.slice(2).join(' ').trim();
      }
    }
    return parts.join(' ').trim();
  }

  const trimmed = raw.trim();
  const shellMatch = trimmed.match(/^(?:\/[^\s]+\/)?(?:z?sh|bash|dash)\s+-[a-z]*c\s+([\s\S]+)$/i);
  if (shellMatch) {
    let inner = shellMatch[1].trim();
    if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
      inner = inner.slice(1, -1).trim();
    }
    if (inner.length > 0) return inner;
  }
  return trimmed;
}

export function sanitizeActivityLabel(raw: string | undefined, maxChars = LIVE_ACTIVITY_LABEL_MAX_CHARS): string | undefined {
  if (!raw) return undefined;
  let text = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  text = text
    .replace(URL_CRED_RE, '$1***@')
    .replace(SECRET_ASSIGNMENT_RE, '$1=***')
    .replace(BEARER_RE, '$1 ***')
    .replace(KNOWN_TOKEN_RE, '***');
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return text;
}

export function extractCommandFromArgs(args: unknown): string | undefined {
  const record = asRecord(args);
  if (!record) return undefined;
  for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return unwrapShellCommand(val);
    }
    if (Array.isArray(val) && val.length > 0) {
      const unwrapped = unwrapShellCommand(val.map(v => String(v ?? '')));
      if (unwrapped) return unwrapped;
    }
  }
  // Some ACP / Codex envelopes nest raw command inside `parsedCmd` or `input`.
  const nested = asRecord(record.input);
  if (nested) return extractCommandFromArgs(nested);
  return undefined;
}

export function extractCwdFromArgs(args: unknown): string | undefined {
  const record = asRecord(args);
  return pickString(record, ['Cwd', 'cwd', 'workdir', 'workingDirectory', 'working_directory']);
}

export function isShellCommandTool(toolName: string, args: unknown): boolean {
  const normalized = normalizeToolName(toolName);
  if (NON_SHELL_COMMAND_TOOL_NAMES.has(normalized)) return false;
  if (SHELL_TOOL_NAMES.has(normalized)) return true;
  if (normalized.startsWith('mcp_') || normalized.startsWith('mcp__')) return false;
  const record = asRecord(args);
  if (!record) return false;
  return typeof record.CommandLine === 'string'
    || typeof record.command === 'string'
    || Array.isArray(record.command);
}

export function extractToolLabel(toolName: string, title: string | undefined, args: unknown): string | undefined {
  const record = asRecord(args);
  const pathCandidate = pickString(record, ['Path', 'file_path', 'TargetFile', 'filePath', 'path', 'SearchPath', 'DirectoryPath', 'directory']);
  if (pathCandidate) {
    const shortPath = basename(pathCandidate.replace(/[\\/]+$/, '')) || pathCandidate;
    return sanitizeActivityLabel(`${toolName}: ${shortPath}`);
  }
  const queryCandidate = pickString(record, ['toolSummary', 'Query', 'query', 'pattern', 'Pattern', 'url', 'Url']);
  if (queryCandidate) {
    return sanitizeActivityLabel(`${toolName}: ${queryCandidate}`);
  }
  const fallback = title?.trim() || toolName.trim();
  return sanitizeActivityLabel(fallback);
}

export interface SessionLiveActivityTrackerOptions {
  now?: () => number;
  warningMs?: number;
  stallMs?: number;
  transitionDebounceMs?: number;
  progressThrottleMs?: number;
  onPublish: (activity: LiveActivity) => void;
}

/**
 * Tracks live per-turn execution activity across ACP, Codex, and Claude
 * sessions via the shared SessionEnvelope / text-delta pipeline.
 *
 * - Coalesces rapid tool transitions (400ms debounce) and throttles streaming
 *   progress timestamp updates (15s) to keep encrypted agentState writes minimal.
 * - Pauses stall timers while awaiting user permission approval or delegated
 *   sub-sessions so legitimate waits never trigger false stall alerts.
 * - Exposes the currently running local shell command target for fail-closed
 *   `interrupt-command` RPC handling.
 */
export class SessionLiveActivityTracker {
  private readonly now: () => number;
  private readonly warningMs: number;
  private readonly stallMs: number;
  private readonly transitionDebounceMs: number;
  private readonly progressThrottleMs: number;
  private readonly onPublish: (activity: LiveActivity) => void;

  private active = false;
  private turnId: string | undefined;
  private phase: LiveActivityPhase = 'thinking';
  private phaseStartedAt = 0;
  private lastProgressAt = 0;
  private stallState: LiveActivityStallState | undefined;
  private activeTools = new Map<string, ActiveToolEntry>();

  private lastPublishedAt = 0;
  private lastPublishedKey = '';
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private warningDeadline: PausableDeadline | undefined;
  private stallDeadline: PausableDeadline | undefined;
  private permissionWaiting = false;
  private externalPauseCount = 0;
  private resumeDeadlines: (() => void) | undefined;
  private disposed = false;

  constructor(options: SessionLiveActivityTrackerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.warningMs = options.warningMs ?? LIVE_ACTIVITY_WARNING_MS;
    this.stallMs = options.stallMs ?? LIVE_ACTIVITY_STALL_MS;
    this.transitionDebounceMs = options.transitionDebounceMs ?? LIVE_ACTIVITY_TRANSITION_DEBOUNCE_MS;
    this.progressThrottleMs = options.progressThrottleMs ?? LIVE_ACTIVITY_PROGRESS_THROTTLE_MS;
    this.onPublish = options.onPublish;
  }

  get isActive(): boolean {
    return this.active;
  }

  get currentTurnId(): string | undefined {
    return this.turnId;
  }

  /**
   * Begin tracking a root turn. Returns the initial LiveActivity snapshot so
   * `persistTurnStatus('running')` can piggyback it in the same state write.
   */
  startTurn(turnId: string | undefined, at?: number): LiveActivity {
    const ts = at ?? this.now();
    this.cancelTimers();
    this.active = true;
    this.turnId = turnId;
    this.phase = 'thinking';
    this.phaseStartedAt = ts;
    this.lastProgressAt = ts;
    this.stallState = undefined;
    this.activeTools.clear();
    this.armStallDeadlines();

    const snapshot = this.buildSnapshot(ts)!;
    this.recordPublished(snapshot, ts);
    return snapshot;
  }

  /** End tracking for the current turn and cancel all pending timers. */
  endTurn(turnId?: string): void {
    if (!this.active) return;
    if (turnId && this.turnId && turnId !== this.turnId) return;
    this.cancelTimers();
    this.active = false;
    this.turnId = undefined;
    this.stallState = undefined;
    this.activeTools.clear();
    this.lastPublishedKey = '';
  }

  /** Observe root non-user SessionEnvelope events from any runner. */
  observeEnvelope(envelope: SessionEnvelope): void {
    if (this.disposed || envelope.subagent || envelope.role === 'user') return;
    const ev = envelope.ev;
    const ts = this.now();

    if (ev.t === 'turn-start') {
      // Initial snapshot is piggybacked on persistTurnStatus('running').
      this.startTurn(envelope.turn, ts);
      return;
    }
    if (ev.t === 'turn-end') {
      this.endTurn(envelope.turn);
      return;
    }
    if (!this.active) {
      // Late/legacy envelopes before an explicit turn-start: ignore to avoid
      // leaking liveActivity onto an idle or completed turn.
      return;
    }

    if (ev.t === 'tool-call-start') {
      const shell = isShellCommandTool(ev.name, ev.args);
      const rawCommand = shell ? extractCommandFromArgs(ev.args) : undefined;
      const cwd = shell ? extractCwdFromArgs(ev.args) : undefined;
      const label = shell
        ? sanitizeActivityLabel(rawCommand || ev.title || ev.name)
        : extractToolLabel(ev.name, ev.title, ev.args);
      const entry: ActiveToolEntry = {
        callId: ev.call,
        toolName: ev.name,
        phase: shell ? 'running_command' : 'running_tool',
        label,
        rawCommand,
        cwd,
        interruptible: shell,
        startedAt: ts,
      };
      this.activeTools.set(ev.call, entry);
      this.syncPhaseFromActiveTools(ts);
      this.markProgress(ts, true);
      return;
    }

    if (ev.t === 'tool-call-end') {
      if (this.activeTools.delete(ev.call)) {
        this.syncPhaseFromActiveTools(ts);
        this.markProgress(ts, true);
      }
      return;
    }

    if (ev.t === 'text') {
      if (!ev.text) return;
      const nextPhase: LiveActivityPhase = ev.thinking ? 'thinking' : 'responding';
      const changed = this.activeTools.size === 0 && this.phase !== nextPhase;
      if (this.activeTools.size === 0) {
        if (this.phase !== nextPhase) {
          this.phase = nextPhase;
          this.phaseStartedAt = ts;
        }
      }
      this.markProgress(ts, changed);
    }
  }

  /** Observe volatile streaming text deltas without flooding agentState writes. */
  observeTextDelta(delta: SessionTextDelta): void {
    if (this.disposed || !this.active) return;
    if (!delta.delta && !delta.text) return;
    const ts = this.now();
    const nextPhase: LiveActivityPhase = 'responding';
    let changed = false;
    if (this.activeTools.size === 0 && this.phase !== nextPhase) {
      this.phase = nextPhase;
      this.phaseStartedAt = ts;
      changed = true;
    }
    this.markProgress(ts, changed);
  }

  /**
   * Observe non-envelope runner progress signals (e.g., ACP `tool_progress`,
   * `thinking`, or changed `plan` updates).
   */
  noteProgress(opts?: { phase?: LiveActivityPhase; toolCallId?: string }): void {
    if (this.disposed || !this.active) return;
    if (opts?.toolCallId && this.activeTools.size > 0 && !this.activeTools.has(opts.toolCallId)) {
      return;
    }
    const ts = this.now();
    let changed = false;
    if (opts?.phase && this.activeTools.size === 0 && this.phase !== opts.phase) {
      this.phase = opts.phase;
      this.phaseStartedAt = ts;
      changed = true;
    }
    this.markProgress(ts, changed);
  }

  /** Pause/resume stall deadlines while user permission approval is pending. */
  setWaitingForPermissions(waiting: boolean): void {
    if (this.permissionWaiting === waiting) return;
    this.permissionWaiting = waiting;
    this.syncPauseState();
  }

  /** Pause stall deadlines during delegation / review waits; returns an idempotent release fn. */
  pauseStallTimers(): () => void {
    this.externalPauseCount += 1;
    this.syncPauseState();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.externalPauseCount = Math.max(0, this.externalPauseCount - 1);
      this.syncPauseState();
    };
  }

  /** Return the currently active local shell command target (or exact callId match). */
  getActiveInterruptibleCommand(requestedCallId?: string): ActiveCommandTarget | null {
    if (!this.active) return null;
    if (requestedCallId) {
      const entry = this.activeTools.get(requestedCallId);
      if (!entry || !entry.interruptible) return null;
      return {
        turnId: this.turnId,
        callId: entry.callId,
        toolName: entry.toolName,
        command: entry.rawCommand || entry.label || entry.toolName,
        cwd: entry.cwd,
        startedAt: entry.startedAt,
      };
    }
    const primary = this.selectPrimaryTool();
    if (!primary || !primary.interruptible) return null;
    return {
      turnId: this.turnId,
      callId: primary.callId,
      toolName: primary.toolName,
      command: primary.rawCommand || primary.label || primary.toolName,
      cwd: primary.cwd,
      startedAt: primary.startedAt,
    };
  }

  hasActiveTool(callId: string): boolean {
    return this.active && this.activeTools.has(callId);
  }

  buildSnapshot(at?: number): LiveActivity | undefined {
    if (!this.active) return undefined;
    const ts = at ?? this.now();
    const primary = this.selectPrimaryTool();
    const phase: LiveActivityPhase = primary ? primary.phase : this.phase;
    const phaseStartedAt = primary ? primary.startedAt : this.phaseStartedAt;
    return {
      ...(this.turnId ? { turnId: this.turnId } : {}),
      phase,
      ...(primary?.label ? { label: primary.label } : {}),
      ...(primary ? { toolCallId: primary.callId, toolName: primary.toolName } : {}),
      ...(primary?.interruptible ? { interruptible: true } : {}),
      phaseStartedAt,
      lastProgressAt: this.lastProgressAt,
      reportedAt: ts,
      ...(this.stallState ? { stallState: this.stallState } : {}),
      ...(this.activeTools.size > 1 ? { activeToolCount: this.activeTools.size } : {}),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
    this.active = false;
    this.activeTools.clear();
  }

  private selectPrimaryTool(): ActiveToolEntry | undefined {
    let lastShell: ActiveToolEntry | undefined;
    let lastAny: ActiveToolEntry | undefined;
    for (const entry of this.activeTools.values()) {
      lastAny = entry;
      if (entry.interruptible) lastShell = entry;
    }
    return lastShell ?? lastAny;
  }

  private syncPhaseFromActiveTools(ts: number): void {
    const primary = this.selectPrimaryTool();
    if (primary) {
      this.phase = primary.phase;
      this.phaseStartedAt = primary.startedAt;
    } else if (this.phase === 'running_command' || this.phase === 'running_tool') {
      this.phase = 'thinking';
      this.phaseStartedAt = ts;
    }
  }

  private markProgress(ts: number, structuralChange: boolean): void {
    const hadStall = this.stallState !== undefined;
    this.lastProgressAt = ts;
    this.stallState = undefined;
    if (hadStall) {
      // PausableDeadline closes permanently once expired; re-arm fresh deadlines
      // so a second stall later in the same turn is still detected.
      this.cancelDeadlines();
      this.armStallDeadlines();
      // Clear a visible stall alert promptly once real progress resumes.
      this.publishNow(ts);
      return;
    }
    this.warningDeadline?.reset();
    this.stallDeadline?.reset();
    if (structuralChange) {
      this.scheduleFlush(this.transitionDebounceMs);
      return;
    }
    const elapsedSincePublish = ts - this.lastPublishedAt;
    if (elapsedSincePublish >= this.progressThrottleMs) {
      this.publishNow(ts);
    } else {
      this.scheduleFlush(this.progressThrottleMs - elapsedSincePublish);
    }
  }

  private scheduleFlush(delayMs: number): void {
    if (this.disposed || !this.active) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (this.disposed || !this.active) return;
      this.publishNow(this.now());
    }, Math.max(0, delayMs));
    this.flushTimer.unref?.();
  }

  private publishNow(ts: number): void {
    if (this.disposed || !this.active) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const snapshot = this.buildSnapshot(ts);
    if (!snapshot) return;
    const key = JSON.stringify([
      snapshot.turnId,
      snapshot.phase,
      snapshot.label,
      snapshot.toolCallId,
      snapshot.interruptible,
      snapshot.stallState,
      snapshot.activeToolCount,
      snapshot.lastProgressAt,
    ]);
    if (key === this.lastPublishedKey) return;
    this.recordPublished(snapshot, ts, key);
    this.onPublish(snapshot);
  }

  private recordPublished(snapshot: LiveActivity, ts: number, precomputedKey?: string): void {
    this.lastPublishedAt = ts;
    this.lastPublishedKey = precomputedKey ?? JSON.stringify([
      snapshot.turnId,
      snapshot.phase,
      snapshot.label,
      snapshot.toolCallId,
      snapshot.interruptible,
      snapshot.stallState,
      snapshot.activeToolCount,
      snapshot.lastProgressAt,
    ]);
  }

  private armStallDeadlines(): void {
    this.warningDeadline = createPausableDeadline(this.warningMs, () => {
      if (this.disposed || !this.active || this.stallState === 'stalled') return;
      this.stallState = 'warning';
      this.publishNow(this.now());
    });
    this.stallDeadline = createPausableDeadline(this.stallMs, () => {
      if (this.disposed || !this.active) return;
      this.stallState = 'stalled';
      this.publishNow(this.now());
    });
    this.syncPauseState();
  }

  private syncPauseState(): void {
    const shouldPause = this.permissionWaiting || this.externalPauseCount > 0;
    if (shouldPause && !this.resumeDeadlines && (this.warningDeadline || this.stallDeadline)) {
      const resumeWarning = this.warningDeadline?.pause();
      const resumeStall = this.stallDeadline?.pause();
      this.resumeDeadlines = () => {
        resumeWarning?.();
        resumeStall?.();
      };
    } else if (!shouldPause && this.resumeDeadlines) {
      const resume = this.resumeDeadlines;
      this.resumeDeadlines = undefined;
      resume();
    }
  }

  private cancelDeadlines(): void {
    this.resumeDeadlines = undefined;
    this.warningDeadline?.cancel();
    this.stallDeadline?.cancel();
    this.warningDeadline = undefined;
    this.stallDeadline = undefined;
  }

  private cancelTimers(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.cancelDeadlines();
  }
}
