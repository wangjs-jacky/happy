// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  connects: [] as Promise<void>[],
  disposals: [] as Promise<void>[],
  nextId: 1,
  disposed: [] as number[],
}));

vi.mock('@wangjs-jacky/paws-agent/browser', () => ({
  BrowserCredentialProvider: class {
    async getCredentials() { return { token: 'fixture' }; }
    async clearCredentials() {}
  },
  PawsAgentClient: class {
    id = sdk.nextId++;
    machines = {
      list: async () => [{ id: 'machine', active: true, metadata: { displayName: 'Fixture machine' } }],
      browseDirectory: async () => ({ success: true, path: '/tmp', parent: null, home: '/tmp', directories: [] }),
    };
    connect() { return sdk.connects.shift() ?? Promise.resolve(); }
    async dispose() {
      sdk.disposed.push(this.id);
      await (sdk.disposals.shift() ?? Promise.resolve());
    }
    subscribe() { return () => {}; }
  },
  startBrowserAccountLink: vi.fn(),
}));

describe('browser entrypoint', () => {
  it('boots against the shipped HTML and renders all workflow stages', async () => {
    const html = await readFile(`${process.cwd()}/index.html`, 'utf8');
    const shippedDocument = new DOMParser().parseFromString(html, 'text/html');
    document.documentElement.innerHTML = html;
    await import('./main');
    expect(shippedDocument.documentElement.lang).toBe('zh-CN');
    expect(document.querySelectorAll('#progress li')).toHaveLength(5);
    expect(document.querySelector('#status')?.textContent).toContain('连接账户');
    expect((document.querySelector('#start') as HTMLButtonElement).disabled).toBe(true);
    expect((document.querySelector('#disconnect') as HTMLButtonElement).disabled).toBe(true);
  });

  it('locks start, disconnect and target controls throughout a re-link transition', async () => {
    const link = document.querySelector('#link-account') as HTMLButtonElement;
    const start = document.querySelector('#start') as HTMLButtonElement;
    const disconnect = document.querySelector('#disconnect') as HTMLButtonElement;
    const machine = document.querySelector('#machine') as HTMLSelectElement;
    const directory = document.querySelector('#directory') as HTMLInputElement;
    link.click();
    await vi.waitFor(() => expect(start.disabled).toBe(false));

    let finish!: () => void;
    sdk.connects.push(new Promise<void>(resolve => { finish = resolve; }));
    link.click();
    expect(start.disabled).toBe(true);
    expect(disconnect.disabled).toBe(true);
    expect(machine.disabled).toBe(true);
    expect(directory.disabled).toBe(true);

    finish();
    await vi.waitFor(() => expect(start.disabled).toBe(false));
    expect(disconnect.disabled).toBe(false);
    expect(machine.disabled).toBe(false);
  });

  it('discards a cancelled in-flight re-link completion instead of replacing the ready client', async () => {
    const link = document.querySelector('#link-account') as HTMLButtonElement;
    const cancel = document.querySelector('#cancel-link') as HTMLButtonElement;
    const start = document.querySelector('#start') as HTMLButtonElement;
    let finish!: () => void;
    sdk.connects.push(new Promise<void>(resolve => { finish = resolve; }));
    link.click();
    expect(start.disabled).toBe(true);
    await vi.waitFor(() => expect(sdk.connects).toHaveLength(0));
    cancel.click();
    expect(start.disabled).toBe(false);
    finish();
    await vi.waitFor(() => expect(sdk.disposed).toContain(3));
    expect(sdk.disposed).not.toContain(2);
    expect(start.disabled).toBe(false);
  });

  it('commits the ready replacement atomically before prior-client cleanup can expose cancellation', async () => {
    const link = document.querySelector('#link-account') as HTMLButtonElement;
    const cancel = document.querySelector('#cancel-link') as HTMLButtonElement;
    const start = document.querySelector('#start') as HTMLButtonElement;
    const status = document.querySelector('#status') as HTMLParagraphElement;
    let finishCleanup!: () => void;
    sdk.disposals.push(new Promise<void>(resolve => { finishCleanup = resolve; }));

    link.click();
    await vi.waitFor(() => expect(sdk.disposed).toContain(2));
    cancel.click();

    expect(start.disabled).toBe(false);
    expect(status.textContent).toContain('连接成功');
    expect(sdk.disposed).not.toContain(4);
    finishCleanup();
  });
});
