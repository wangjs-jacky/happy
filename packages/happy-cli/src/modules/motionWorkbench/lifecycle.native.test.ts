/** Opt-in: only the explicitly supplied disposable fixture is used. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMotionEditor } from './editor';
const execute = promisify(execFile);
const executable = process.env.PAWS_MOTIONHARNESS_BIN;
const project = process.env.PAWS_MOTIONHARNESS_TEST_PROJECT;

describe.skipIf(!executable || !project)('native viewer lifecycle and actual editor context', () => {
 it('reads live view, preserves another viewer, stops the last film and reopens its saved document', async () => {
  const options = { executable };
  const first = createMotionEditor(dirname(project!), options), second = createMotionEditor(dirname(project!), options);
  try {
   const a = await first.open({ projectPath: project });
   expect(a.ok).toBe(true); if (!a.ok) throw new Error(JSON.stringify(a));
   const doc = a.value.state.document as any;
   expect(await first.view({ bindingId: a.value.bindingId, view: { buildId: a.value.state.buildId, documentRevision: doc.revision,
    playback: { time: 1.25, playing: false }, selection: { instances: [doc.rootInstanceId], keys: [], markers: [] } } })).toMatchObject({ ok: true });
   expect(await first.context({ projectPath: project, bindingId: a.value.bindingId })).toMatchObject({ ok: true, value: { view: { playback: { time: 1.25 }, selection: { instances: [doc.rootInstanceId] } } } });
   const b = await second.open({ projectPath: project });
   expect(b.ok).toBe(true); if (!b.ok) throw new Error(JSON.stringify(b));
   expect(await first.stop({ bindingId: a.value.bindingId })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
   expect(await first.activity(true)).toMatchObject({ ok: true });
   await first.close({ bindingId: a.value.bindingId });
   expect(await second.stop({ bindingId: b.value.bindingId })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
   expect(await first.activity(false)).toMatchObject({ ok: true });
   expect(await second.state({ bindingId: b.value.bindingId })).toMatchObject({ ok: true });
   expect(await second.stop({ bindingId: b.value.bindingId })).toMatchObject({ ok: true, value: { stopped: true } });
   const c = await first.open({ projectPath: project });
   expect(c.ok).toBe(true); if (!c.ok) throw new Error(JSON.stringify(c));
   expect(c.value.state.document).toEqual(doc);
   expect(await first.context({ projectPath: project, bindingId: c.value.bindingId })).toMatchObject({ ok: true, value: { view: null } });
   await first.close({ bindingId: c.value.bindingId });
  } finally {
   first.dispose(); second.dispose();
   await execute(executable!, ['close', '--project', project!], { env: { ...process.env, MH_NO_BROWSER: '1' }, timeout: 10000 }).catch(() => {});
  }
 }, 120000);
 it('releases an abandoned Paws viewer without stopping the native project during its idle grace', async () => {
  let expired!: () => void;
  const deadline = new Promise<void>(done => { expired = done; });
  const editor = createMotionEditor(dirname(project!), { executable, leaseDurationMs: 500, onExpired: expired });
  try {
   const opened = await editor.open({ projectPath: project });
   expect(opened.ok).toBe(true); if (!opened.ok) throw new Error(JSON.stringify(opened));
   await deadline;
   expect(await editor.state({ bindingId: opened.value.bindingId })).toMatchObject({ ok: false, error: { code: 'BINDING_NOT_FOUND' } });
   const { stdout } = await execute(executable!, ['status', '--project', project!, '--output-format', 'json'], { timeout: 10000 });
   expect(JSON.parse(stdout)).toMatchObject({ running: true, directory: project });
  } finally {
   editor.dispose();
   await execute(executable!, ['close', '--project', project!], { env: { ...process.env, MH_NO_BROWSER: '1' }, timeout: 10000 }).catch(() => {});
  }
 }, 120000);

 it('cancels a stop when AI work begins during the final owner check', async () => {
  let editor!: ReturnType<typeof createMotionEditor>;
  editor = createMotionEditor(dirname(project!), { executable, canStop: async () => { expect(await editor.activity(true)).toMatchObject({ ok: true }); } });
  try {
   const opened = await editor.open({ projectPath: project });
   expect(opened.ok).toBe(true); if (!opened.ok) throw new Error(JSON.stringify(opened));
   expect(await editor.stop({ bindingId: opened.value.bindingId })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
   expect(await editor.state({ bindingId: opened.value.bindingId })).toMatchObject({ ok: true });
  } finally {
   await editor.activity(false); editor.dispose();
   await execute(executable!, ['close', '--project', project!], { env: { ...process.env, MH_NO_BROWSER: '1' }, timeout: 10000 }).catch(() => {});
  }
 }, 120000);

});
