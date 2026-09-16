import { describe, expect, it } from 'vitest';
import { runConsultation } from './consultation';
import type { ConsultationInput, RoleId } from './types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const input: ConsultationInput = {
  question: 'What does this snapshot support?', images: [], machineId: 'machine', directory: '/existing', agent: 'codex',
};

describe('runConsultation', () => {
  it('fans out analyses and revisions, then synthesizes actual outputs', async () => {
    const calls: Array<{ role: RoleId; prompt: string }> = [];
    const pending = {
      trend: deferred<string>(),
      structure: deferred<string>(),
      micro: deferred<string>(),
    };
    const runner = {
      run(role: RoleId, prompt: string) {
        calls.push({ role, prompt });
        if (calls.length <= 3) return pending[role as ResearchRole].promise;
        if (calls.length === 4) return Promise.resolve('Moderator review text');
        if (calls.length <= 7) return Promise.resolve(`Revised ${role} evidence`);
        return Promise.resolve('Final moderator report');
      },
    };
    const run = runConsultation(input, runner, () => {}, new AbortController().signal);
    await waitFor(() => calls.length === 3);
    expect(calls.map(call => call.role).sort()).toEqual(['micro', 'structure', 'trend']);
    pending.trend.resolve('Trend output');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toHaveLength(3);
    pending.structure.resolve('Structure output');
    await Promise.resolve();
    expect(calls).toHaveLength(3);
    pending.micro.resolve('Micro output');
    const report = await run;

    expect(calls[3]).toMatchObject({ role: 'moderator' });
    expect(calls[3].prompt).toContain('Trend output');
    expect(calls[3].prompt).toContain('Structure output');
    expect(calls[3].prompt).toContain('Micro output');
    expect(calls.slice(4, 7)).toHaveLength(3);
    for (const revision of calls.slice(4, 7)) expect(revision.prompt).toContain('Moderator review text');
    expect(calls[7].prompt).toContain('Revised trend evidence');
    expect(calls[7].prompt).toContain('Revised structure evidence');
    expect(calls[7].prompt).toContain('Revised micro evidence');
    expect(report.final).toBe('Final moderator report');
    expect(report.initial.trend).toBe('Trend output');
  });

  it('does not synthesize when one branch fails', async () => {
    const calls: RoleId[] = [];
    const runner = {
      run(role: RoleId) {
        calls.push(role);
        if (role === 'structure') return Promise.reject(new Error('remote failed'));
        return Promise.resolve(`${role} output`);
      },
    };
    await expect(runConsultation(input, runner, () => {}, new AbortController().signal)).rejects.toThrow('remote failed');
    expect(calls.filter(role => role === 'moderator')).toHaveLength(0);
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for graph scheduling');
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

type ResearchRole = Exclude<RoleId, 'moderator'>;
