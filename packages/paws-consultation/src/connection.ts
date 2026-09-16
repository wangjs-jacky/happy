import type { KeyValueStorage } from '@wangjs-jacky/paws-agent/browser';

export class MemoryKeyValueStorage implements KeyValueStorage {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export function validateServerUrl(raw: string, pageProtocol = globalThis.location?.protocol ?? 'http:'): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Enter a valid Paws server URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Paws server URL must use HTTP or HTTPS.');
  }
  if (url.username || url.password) {
    throw new Error('Do not put credentials in the Paws server URL.');
  }
  if (pageProtocol === 'https:' && url.protocol !== 'https:' && !isLoopback(url.hostname)) {
    throw new Error('An HTTPS page requires an HTTPS relay (loopback development is allowed).');
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/$/, '');
}

export function credentialKeyForServer(serverUrl: string): string {
  return `paws-consultation.credentials:${validateServerUrl(serverUrl, 'http:')}`;
}

export class ConnectionBinding {
  serverUrl: string;

  constructor(private readonly storage: KeyValueStorage, serverUrl: string) {
    this.serverUrl = validateServerUrl(serverUrl, 'http:');
  }

  async changeServer(next: string, pageProtocol?: string): Promise<string> {
    const normalized = validateServerUrl(next, pageProtocol);
    if (normalized === this.serverUrl) return normalized;
    if (await this.storage.get(credentialKeyForServer(this.serverUrl))) {
      throw new Error('Disconnect and clear the current in-memory credentials before changing server.');
    }
    this.serverUrl = normalized;
    return normalized;
  }
}

export class ConnectionOperationGate {
  private sequence = 0;
  private current: number | null = null;

  get busy(): boolean {
    return this.current !== null;
  }

  begin(): number {
    if (this.current !== null) throw new Error('A connection operation is already in progress.');
    this.current = ++this.sequence;
    return this.current;
  }

  isCurrent(token: number): boolean {
    return this.current === token;
  }

  end(token: number): void {
    if (this.current === token) this.current = null;
  }

  invalidate(): void {
    this.sequence += 1;
    this.current = null;
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}
