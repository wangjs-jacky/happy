import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startConsultationFixture } from './acceptance-fixture.mjs';
import { PawsAgentClient, BrowserCredentialProvider, startBrowserAccountLink } from '../../paws-agent/dist/browser.mjs';

test('real browser SDK links, sends encrypted images and consumes complete fixture turns', { timeout: 10000 }, async t => {
    const fixture = await startConsultationFixture('/tmp');
    t.after(() => fixture.close());
    const values = new Map();
    const credentials = new BrowserCredentialProvider({
        get: async key => values.get(key) ?? null,
        set: async (key, value) => { values.set(key, value); },
        remove: async key => { values.delete(key); },
    });
    const link = await startBrowserAccountLink({ serverUrl: fixture.origin, credentials });
    await link.waitForAuthorization({ pollIntervalMs: 1, timeoutMs: 3000 });
    const client = new PawsAgentClient({ serverUrl: fixture.origin, credentials });
    t.after(() => client.dispose());
    await client.connect();
    const machines = await client.machines.list();
    assert.equal(machines[0].id, 'consultation-fixture-machine');
    const sessions = await Promise.all(Array.from({ length: 4 }, () => client.sessions.spawn({
        machineId: machines[0].id, directory: '/tmp/consultation-fixture', agent: 'codex',
    })));
    assert.equal(new Set(sessions.map(session => session.sessionId)).size, 4);
    for (const session of sessions) assert.equal(session.type, 'success');
    await Promise.all(sessions.map(async session => {
        const rows = [];
        let completed;
        const done = new Promise(resolve => { completed = resolve; });
        const watch = await client.messages.watch(session.sessionId, {
            afterSeq: 0,
            onMessage(message) {
                rows.push(message);
                if (message.content?.content?.data?.ev?.t === 'turn-end') completed();
            },
        });
        t.after(() => watch.unsubscribe());
        const receipt = await client.messages.send({ sessionId: session.sessionId, text: 'TEST ONLY: inspect synthetic evidence', images: [{
            name: 'public-fixture.png', mimeType: 'image/png', bytes: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
        }] });
        await done;
        assert.equal(rows[0].content.content.data.ev.t, 'file');
        assert.equal(rows[1].localId, receipt.localId);
        assert.deepEqual(rows.slice(2).map(row => row.content.content.data.ev.t), ['turn-start', 'tool-call-start', 'text', 'turn-end']);
        assert.equal(rows.at(-1).content.content.data.ev.status, 'completed');
        assert.match(rows.at(-2).content.content.data.ev.text, /^TEST FIXTURE/);
    }));
    assert.equal(fixture.state.uploads, 4);
    assert.ok(fixture.state.encryptedBytes > 4 * 8);
    assert.equal(fixture.state.completedTurns, 4);
});
