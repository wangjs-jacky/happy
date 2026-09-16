// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('browser entrypoint', () => {
  it('boots against the shipped HTML and renders all workflow stages', async () => {
    const html = await readFile(`${process.cwd()}/index.html`, 'utf8');
    document.documentElement.innerHTML = html;
    await import('./main');
    expect(document.querySelectorAll('#progress li')).toHaveLength(5);
    expect(document.querySelector('#status')?.textContent).toContain('连接账户');
  });
});
