import { expect, it } from 'vitest';
import { onlyProviderRuntime } from './workerDescendants';

const acp = '1 0 node /p/dist/index.mjs acp antigravity\n2 1 /bin/agy acp\n3 2 node /cli/bin/happy-mcp.mjs --url http://127.0.0.1:1234';
it('protects external services and unrecognized workers even after a completed turn', () => {
    expect(onlyProviderRuntime(acp, 1, 'antigravity')).toBe(true);
    for (const extra of ['4 2 python -m http.server', '4 3 cloudflared tunnel', '4 1 sh', 'missing']) {
        expect(onlyProviderRuntime(acp + '\n' + extra, 1, 'antigravity')).toBe(false);
    }
    expect(onlyProviderRuntime(acp, 1, 'codex')).toBe(false);
    expect(onlyProviderRuntime(acp, 10, 'antigravity')).toBe(false);
    const codex = acp.replace('/bin/agy acp', 'codex app-server --listen stdio://');
    expect(onlyProviderRuntime(codex, 1, 'codex')).toBe(true);
    expect(onlyProviderRuntime(codex + '\n4 2 bash', 1, 'codex')).toBe(false);
});
