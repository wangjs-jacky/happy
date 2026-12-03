/** The provider input gate is acquired before the first await. Durable messages
 * arriving thereafter remain behind the frozen receive cursor for the daemon. */
export async function retireIdleCodexWorker(options: {
    idle(): boolean; freeze(): void; cancel(): void | Promise<void>; cursor(): number;
    prepare(): Promise<boolean>; persist(cursor: number): Promise<void>;
    retain(): Promise<void>; exit(): void;
}): Promise<boolean> {
    if (!options.idle()) return false;
    options.freeze();
    const cursor = options.cursor();
    try {
        if (!await options.prepare()) throw new Error('Idle wake handoff is unavailable');
        await options.persist(cursor);
        await options.retain();
        options.exit();
        return true;
    } catch {
        await options.cancel();
        return false;
    }
}
