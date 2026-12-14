import { it, expect } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpBackend } from './AcpBackend';

const id = 'd8483fb4-4426-4b13-b5f9-250cd78b2fee';
it.each(['success', 'missing', 'unsupported', 'changed'])('uses the native ledger through ACP and never falls back on %s', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'paws-resume-'));
    const calls = join(dir, 'requests');
    const script = `
      const fs = require('node:fs');
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const msg = JSON.parse(line);
        if (msg.id === undefined) return;
        fs.appendFileSync(${JSON.stringify(calls)}, line+'\\n');
        const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,...value})+'\\n');
        if (msg.method === 'initialize') return send({result:{protocolVersion:1,agentCapabilities:{
          sessionCapabilities:${mode === 'unsupported' ? '{}' : '{resume:{}}'}}}});
        if (msg.method === 'session/new') return send({result:{sessionId:'${id}'}});
        if (msg.method === 'session/resume' && '${mode}' === 'missing') return send({error:{code:-32602,message:'missing database'}});
        if (msg.method === 'session/resume' && '${mode}' === 'changed') return send({result:{sessionId:'wrong'}});
        return send({result:{}});
      });`;
    const make = () => new AcpBackend({agentName: 'antigravity', cwd: dir, command: process.execPath, args: ['-e', script]});
    const first = make(), next = make();
    try {
        const handle = await first.startSession();
        expect(first.nativeSessionId).toBe(id);
        expect(handle.sessionId).not.toBe(id);
        await first.dispose();
        const resumed = next.startSession(undefined, id);
        if (mode === 'success') {
            await resumed;
            expect(next.nativeSessionId).toBe(id);
        } else await expect(resumed).rejects.toThrow();
        const messages = (await readFile(calls, 'utf8')).trim().split('\n').map(s => JSON.parse(s));
        expect(messages.filter(m => m.method === 'session/new')).toHaveLength(1);
        expect(messages.filter(m => m.method === 'session/resume').map(m => m.params.sessionId))
            .toEqual(mode === 'unsupported' ? [] : [id]);
    } finally {
        await first.dispose();
        await next.dispose();
        await rm(dir, {recursive: true, force: true});
    }
});
