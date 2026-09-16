import { describe, expect, it } from 'vitest';
import { ConsultationRunRegistry } from './runRegistry';

describe('ConsultationRunRegistry', () => {
  it('keeps late-created sessions on their cancelled run without contaminating the next run', () => {
    const registry = new ConsultationRunRegistry();
    const oldRun = registry.begin();
    registry.finish(oldRun, 'stopped');
    const newRun = registry.begin();

    registry.handle(oldRun, { type: 'session', role: 'trend', sessionId: 'late-old-session' });
    registry.handle(newRun, { type: 'session', role: 'trend', sessionId: 'new-session' });

    expect(registry.get(oldRun)?.roles.trend.sessionId).toBe('late-old-session');
    expect(registry.get(newRun)?.roles.trend.sessionId).toBe('new-session');
    expect(registry.activeId).toBe(newRun);
  });

  it('recognizes permission events only for consultation-owned sessions', () => {
    const registry = new ConsultationRunRegistry();
    const runId = registry.begin();
    registry.handle(runId, { type: 'session', role: 'moderator', sessionId: 'owned' });
    expect(registry.findSession('owned')).toMatchObject({ runId, role: 'moderator' });
    expect(registry.findSession('unrelated-account-session')).toBeNull();
  });

  it('retains durable traces per run and role', () => {
    const registry = new ConsultationRunRegistry();
    const runId = registry.begin();
    const message = { id: 'm1', seq: 1, localId: null, createdAt: 1, updatedAt: 1, content: { role: 'agent' } };
    registry.handle(runId, { type: 'trace', role: 'micro', sessionId: 'micro-session', message });
    expect(registry.get(runId)?.roles.micro.trace).toEqual([message]);
  });
});
