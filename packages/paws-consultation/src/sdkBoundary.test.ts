import { afterEach, describe, expect, it } from 'vitest';
import { PawsAgentClient, BrowserCredentialProvider, startBrowserAccountLink } from '@wangjs-jacky/paws-agent/browser';
import { startConsultationFixture } from '../test/acceptance-fixture.mjs';
import { RemoteAgent } from './remoteAgent';
import { runConsultation } from './consultation';
import type { ConsultationEvent } from './types';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function connectFixture(failTurn = 0) {
  const fixture = await startConsultationFixture('/tmp', { turnDelayMs: 20, failTurn });
  cleanups.push(() => fixture.close());
  const memory = new Map<string, string>();
  const credentials = new BrowserCredentialProvider({
    get: async key => memory.get(key) ?? null,
    set: async (key, value) => { memory.set(key, value); },
    remove: async key => { memory.delete(key); },
  });
  const link = await startBrowserAccountLink({ serverUrl: fixture.origin, credentials });
  await link.waitForAuthorization({ pollIntervalMs: 1 });
  const client = new PawsAgentClient({ serverUrl: fixture.origin, credentials });
  cleanups.push(() => client.dispose());
  await client.connect();
  return { fixture, client };
}

describe('encrypted SDK + LangGraph consultation boundary (test relay, not a real model)', () => {
  it('uses four sessions for eight real SDK turns with shared image evidence and revised context', async () => {
    const { fixture, client } = await connectFixture();
    const events: ConsultationEvent[] = [];
    const onEvent = (event: ConsultationEvent) => { events.push(event); };
    const runner = new RemoteAgent({ sdk: client, machineId: 'consultation-fixture-machine', directory: '/tmp/consultation-fixture', agent: 'codex', timeoutMs: 5000, onEvent });
    const report = await runConsultation({
      question: '只分析这些合成数据。',
      images: [{ name: 'evidence.png', mimeType: 'image/png', bytes: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]) }],
      machineId: 'consultation-fixture-machine', directory: '/tmp/consultation-fixture', agent: 'codex',
    }, runner, onEvent, new AbortController().signal);
    expect(fixture.state.spawned).toHaveLength(4);
    expect(fixture.state.prompts).toHaveLength(8);
    expect(fixture.state.uploads).toBeGreaterThanOrEqual(4);
    expect(report.final).toContain('TEST FIXTURE 8');
    expect(events.filter(event => event.type === 'public-statement')).toHaveLength(8);
    expect(fixture.state.prompts[3].text).toContain('TEST FIXTURE 1');
    expect(fixture.state.prompts[3].text).toContain('TEST FIXTURE 2');
    expect(fixture.state.prompts[3].text).toContain('TEST FIXTURE 3');
    for (const prompt of fixture.state.prompts.slice(4, 7)) expect(prompt.text).toContain('TEST FIXTURE 4');
    expect(fixture.state.prompts[7].text).toContain('TEST FIXTURE 5');
    expect(fixture.state.prompts[7].text).toContain('TEST FIXTURE 6');
    expect(fixture.state.prompts[7].text).toContain('TEST FIXTURE 7');
    expect(events.filter(event => event.type === 'trace').length).toBeGreaterThanOrEqual(40);
    // No credential-bearing object belongs in a report, even with a real SDK connection.
    const exported = JSON.stringify(report);
    expect(exported).not.toMatch(/"(?:token|secret|secretKey|contentKeyPair)"\s*:/);
  }, 10000);

  it('a failed durable remote turn prevents moderator synthesis and any success report', async () => {
    const { fixture, client } = await connectFixture(2);
    const events: ConsultationEvent[] = [];
    const onEvent = (event: ConsultationEvent) => { events.push(event); };
    const runner = new RemoteAgent({ sdk: client, machineId: 'consultation-fixture-machine', directory: '/tmp/consultation-fixture', agent: 'codex', timeoutMs: 5000, onEvent });
    await expect(runConsultation({ question: 'Synthetic test', images: [], machineId: 'consultation-fixture-machine', directory: '/tmp/consultation-fixture', agent: 'codex' }, runner, onEvent, new AbortController().signal)).rejects.toThrow();
    expect(events.filter(event => event.type === 'report')).toHaveLength(0);
    expect(fixture.state.spawned).toHaveLength(3);
    expect(fixture.state.prompts).toHaveLength(3);
  }, 10000);
});
