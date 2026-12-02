import { MotionWorkbenchRequests, type MotionWorkbenchResult, type MotionProjectContext } from '@slopus/happy-wire';
import type { createMotionWorkbenchHandlers } from './bridge';
import type { createMotionEditor } from './editor';

export async function readMotionProjectContext(handlers: Pick<ReturnType<typeof createMotionWorkbenchHandlers>, 'inspect'>,
    editor: Pick<ReturnType<typeof createMotionEditor>, 'context'>, input: unknown): Promise<MotionWorkbenchResult<MotionProjectContext>> {
    const request = MotionWorkbenchRequests.motionWorkbenchContext.parse(input);
    const snapshot = await handlers.inspect({ projectPath: request.projectPath });
    if (!snapshot.ok) return snapshot;
    const context = await editor.context(request);
    if (!context.ok) return context;
    const state = context.value.state;
    const document = state.document as { revision?: number } | undefined;
    if (snapshot.value.buildId !== state.buildId || snapshot.value.documentRevision !== document?.revision) {
        return { ok: false, error: { code: 'CONFLICT', message: 'The film changed while reading its context. Read it again before sending.' } };
    }
    return { ok: true, value: { ...context.value, snapshot: snapshot.value } };
}
