import { describe, expect, it } from 'vitest';
import { DurableTurnDecoder, type DurableMessage } from './protocol';

function sessionMessage(seq: number, envelope: Record<string, unknown>): DurableMessage {
  return {
    id: `message-${seq}`,
    seq,
    localId: null,
    createdAt: seq,
    updatedAt: seq,
    content: { role: 'session', content: { type: 'session', data: envelope } },
  };
}

describe('DurableTurnDecoder', () => {
  it('waits for the echoed submission and matching root turn completion', () => {
    const decoder = new DurableTurnDecoder('submitted-local-id');
    const events = [
      sessionMessage(1, { id: 'e1', time: 1, role: 'agent', turn: 'new', ev: { t: 'turn-start' } }),
      { ...sessionMessage(2, { id: 'e2', time: 2, role: 'user', ev: { t: 'text', text: 'prompt' } }), localId: 'submitted-local-id' },
      sessionMessage(3, { id: 'e3', time: 3, role: 'agent', turn: 'new', ev: { t: 'turn-start' } }),
      sessionMessage(4, { id: 'e4', time: 4, role: 'agent', turn: 'old', ev: { t: 'turn-end', status: 'completed' } }),
      sessionMessage(5, { id: 'e5', time: 5, role: 'agent', turn: 'new', subagent: 'child', ev: { t: 'turn-end', status: 'completed' } }),
      sessionMessage(6, { id: 'e6', time: 6, role: 'agent', turn: 'new', ev: { t: 'text', text: 'private reasoning', thinking: true } }),
      sessionMessage(7, { id: 'e7', time: 7, role: 'agent', turn: 'new', ev: { t: 'text', text: 'Evidence-based answer' } }),
      sessionMessage(8, { id: 'e8', time: 8, role: 'agent', turn: 'new', ev: { t: 'turn-end', status: 'completed' } }),
    ];

    for (const event of events.slice(0, -1)) {
      expect(decoder.accept(event)).toBeNull();
    }
    expect(decoder.accept(events.at(-1)!)).toEqual({ type: 'completed', text: 'Evidence-based answer' });
    expect(decoder.trace).toHaveLength(8);
  });

  it('deduplicates durable sequence rows but retains unsupported rows in the trace', () => {
    const decoder = new DurableTurnDecoder('local');
    const unsupported: DurableMessage = {
      id: 'legacy', seq: 4, localId: null, createdAt: 4, updatedAt: 4,
      content: { role: 'agent', content: { type: 'mystery' } },
    };
    expect(decoder.accept(unsupported)).toBeNull();
    expect(decoder.accept(unsupported)).toBeNull();
    expect(decoder.trace).toEqual([unsupported]);
    expect(decoder.cursor).toBe(4);
  });

  it.each(['failed', 'cancelled'] as const)('fails a matching root turn with %s status', status => {
    const decoder = new DurableTurnDecoder('local');
    decoder.accept({ ...sessionMessage(1, { id: 'u', time: 1, role: 'user', ev: { t: 'text', text: 'prompt' } }), localId: 'local' });
    decoder.accept(sessionMessage(2, { id: 's', time: 2, role: 'agent', turn: 'turn-1', ev: { t: 'turn-start' } }));
    expect(decoder.accept(sessionMessage(3, { id: 'x', time: 3, role: 'agent', turn: 'turn-1', ev: { t: 'turn-end', status } })))
      .toEqual({ type: 'failed', status });
  });
});
