import { describe, expect, it } from 'vitest';
import { ConnectionBinding, ConnectionOperationGate, MemoryKeyValueStorage, credentialKeyForServer, validateServerUrl } from './connection';

describe('connection safety', () => {
  it('rejects mixed-content relay URLs on an HTTPS page', () => {
    expect(() => validateServerUrl('http://paws.example', 'https:')).toThrow(/HTTPS relay/i);
    expect(validateServerUrl('http://127.0.0.1:3005', 'https:')).toBe('http://127.0.0.1:3005');
  });

  it('rejects credentials embedded in a server URL', () => {
    expect(() => validateServerUrl('https://token:secret@paws.example', 'https:')).toThrow(/credentials/i);
  });

  it('does not let an authenticated binding silently change server', async () => {
    const storage = new MemoryKeyValueStorage();
    const binding = new ConnectionBinding(storage, 'https://one.example');
    await storage.set(credentialKeyForServer('https://one.example'), '{"fixture":true}');
    await expect(binding.changeServer('https://two.example', 'https:')).rejects.toThrow(/disconnect/i);
    expect(binding.serverUrl).toBe('https://one.example');
  });

  it('keeps credentials in memory and namespaces them to the normalized server', async () => {
    const storage = new MemoryKeyValueStorage();
    await storage.set(credentialKeyForServer('https://one.example/'), 'one');
    expect(await storage.get(credentialKeyForServer('https://one.example'))).toBe('one');
    expect(await storage.get(credentialKeyForServer('https://two.example'))).toBeNull();
  });
});

describe('ConnectionOperationGate', () => {
  it('serializes transitions and rejects stale completion tokens', () => {
    const gate = new ConnectionOperationGate();
    const first = gate.begin();
    expect(gate.busy).toBe(true);
    expect(() => gate.begin()).toThrow(/already in progress/i);
    gate.invalidate();
    const second = gate.begin();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
    gate.end(first);
    expect(gate.busy).toBe(true);
    gate.end(second);
    expect(gate.busy).toBe(false);
  });
});
