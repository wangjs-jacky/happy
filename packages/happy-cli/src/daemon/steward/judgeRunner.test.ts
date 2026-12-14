import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStewardJudgeRunner } from './judgeRunner';

const dirs: string[] = [];

async function makeFakeBinary(scriptBody: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'paws-steward-bin-'));
    dirs.push(dir);
    const binPath = join(dir, 'fake-cli');
    await writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
    await chmod(binPath, 0o755);
    return binPath;
}

afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('createStewardJudgeRunner', () => {
    it('runs stateless Codex app-server judge and extracts real tokenUsage', async () => {
        const fakeCodex = await makeFakeBinary(`
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.id == null) return;
  if (m.method === 'initialize') {
    console.log(JSON.stringify({ id: m.id, result: {} }));
    return;
  }
  if (m.method === 'thread/start') {
    console.log(JSON.stringify({ id: m.id, result: { thread: { id: 't-1' }, model: m.params.model } }));
    return;
  }
  if (m.method === 'turn/start') {
    console.log(JSON.stringify({ id: m.id, result: {} }));
    console.log(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 1450, cachedInputTokens: 520, outputTokens: 61 } } } }));
    console.log(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '{"decision":"silent","summary":"ok"}' } }));
    console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }));
  }
});
`);
        const runner = createStewardJudgeRunner({ codexBinary: fakeCodex, codexHome: tmpdir() });
        const result = await runner({
            engine: 'codex',
            model: 'gpt-6.3-astra',
            effort: 'low',
            systemPrompt: 'sys',
            userPrompt: '{}',
            signal: new AbortController().signal,
        });
        expect(result.text).toBe('{"decision":"silent","summary":"ok"}');
        expect(result.actualModel).toBe('gpt-6.3-astra');
        expect(result.usage).toEqual({
            inputTokens: 1450,
            cachedInputTokens: 520,
            outputTokens: 61,
            reported: true,
        });
    });

    it('rejects any unexpected tool execution attempt in Codex judge', async () => {
        const fakeCodex = await makeFakeBinary(`
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.id == null) return;
  if (m.method === 'initialize') console.log(JSON.stringify({ id: m.id, result: {} }));
  if (m.method === 'thread/start') console.log(JSON.stringify({ id: m.id, result: { thread: { id: 't-1' } } }));
  if (m.method === 'turn/start') {
    console.log(JSON.stringify({ id: m.id, result: {} }));
    console.log(JSON.stringify({ method: 'item/started', params: { item: { type: 'commandExecution' } } }));
  }
});
`);
        const runner = createStewardJudgeRunner({ codexBinary: fakeCodex, codexHome: tmpdir() });
        await expect(runner({
            engine: 'codex',
            model: 'gpt-6.3-astra',
            effort: 'low',
            systemPrompt: 'sys',
            userPrompt: '{}',
            signal: new AbortController().signal,
        })).rejects.toThrow('tool-request-denied');
    });

    it('runs stateless Claude judge and extracts real usage tokens', async () => {
        const fakeClaude = await makeFakeBinary(`
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', () => {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-haiku-4-5', tools: [], mcp_servers: [] }));
  console.log(JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-4-5', content: [{ type: 'text', text: '{"decision":"silent","summary":"ok"}' }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 980, cache_read_input_tokens: 310, output_tokens: 45 } }));
  process.exit(0);
});
`);
        const runner = createStewardJudgeRunner({ claudeBinary: fakeClaude });
        const result = await runner({
            engine: 'claude',
            model: 'claude-haiku-4-5',
            effort: 'low',
            systemPrompt: 'sys',
            userPrompt: '{}',
            signal: new AbortController().signal,
        });
        expect(result.text).toBe('{"decision":"silent","summary":"ok"}');
        expect(result.actualModel).toBe('claude-haiku-4-5');
        expect(result.usage).toEqual({
            inputTokens: 980,
            cachedInputTokens: 310,
            outputTokens: 45,
            reported: true,
        });
    });
});
