import type { DurableMessage } from './protocol';
import type { RemoteAgentEvent, RoleId } from './types';

export type RunOutcome = 'running' | 'completed' | 'failed' | 'stopped';
export type RoleRecord = {
  status: Extract<RemoteAgentEvent, { type: 'status' }>['status'] | 'idle';
  detail?: string;
  sessionId?: string;
  trace: DurableMessage[];
};
export type RunRecord = {
  id: string;
  ordinal: number;
  serverUrl: string;
  outcome: RunOutcome;
  roles: Record<RoleId, RoleRecord>;
};

const ROLES: RoleId[] = ['trend', 'structure', 'micro', 'moderator'];

export class ConsultationRunRegistry {
  private readonly records = new Map<string, RunRecord>();
  private nextOrdinal = 1;
  activeId: string | null = null;

  begin(serverUrl = ''): string {
    if (this.activeId) throw new Error('A consultation is already running.');
    const id = globalThis.crypto.randomUUID();
    this.records.set(id, {
      id,
      ordinal: this.nextOrdinal++,
      serverUrl,
      outcome: 'running',
      roles: {
        trend: { status: 'idle', trace: [] },
        structure: { status: 'idle', trace: [] },
        micro: { status: 'idle', trace: [] },
        moderator: { status: 'idle', trace: [] },
      },
    });
    this.activeId = id;
    return id;
  }

  finish(runId: string, outcome: Exclude<RunOutcome, 'running'>): void {
    const record = this.records.get(runId);
    if (record) record.outcome = outcome;
    if (this.activeId === runId) this.activeId = null;
  }

  handle(runId: string, event: RemoteAgentEvent): RunRecord | null {
    const record = this.records.get(runId);
    if (!record) return null;
    const role = record.roles[event.role];
    if (event.type === 'session') role.sessionId = event.sessionId;
    if (event.type === 'trace') {
      role.sessionId ??= event.sessionId;
      role.trace.push(event.message);
    }
    if (event.type === 'status') {
      role.status = event.status;
      role.detail = event.detail;
    }
    if (event.type === 'public-statement') {
      role.sessionId ??= event.sessionId;
      role.status = 'completed';
    }
    return record;
  }

  get(runId: string): RunRecord | null {
    return this.records.get(runId) ?? null;
  }

  list(): RunRecord[] {
    return [...this.records.values()];
  }

  findSession(sessionId: string): { runId: string; role: RoleId } | null {
    for (const record of this.records.values()) {
      for (const role of ROLES) {
        if (record.roles[role].sessionId === sessionId) return { runId: record.id, role };
      }
    }
    return null;
  }
}
