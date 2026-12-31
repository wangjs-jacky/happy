# Paws Web Session Startup Performance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove full-account session hydration from the Web deep-link and new-session critical paths so a registered worker can be entered and messaged within seven seconds under constrained network conditions.

**Architecture:** Introduce one canonical encrypted session-snapshot contract, hydrate snapshots incrementally from Socket events or a new single-session API, and distinguish the first Socket connection from a genuine reconnect. Then move account history and non-visible message work behind the visible-session path, preserving the existing E2E encryption and the full-resync fallback for genuine unrecovered reconnects.

**Tech Stack:** TypeScript, React Native Web/Expo, Zustand storage, Socket.IO, Fastify, Prisma, Zod, Vitest, Ego Browser.

**Spec:** `docs/superpowers/specs/2026-09-04-web-session-performance-design.md`

## Global Constraints

- Preserve end-to-end encryption; do not log tokens, data keys, ciphertext, prompts, absolute working directories, or attachment URLs.
- Preserve `/v1/sessions` for old clients, but the upgraded client/Web deep-link and new-session critical paths must never call it, including error fallback.
- A `new-session` update and every V2 session endpoint must use one `ApiSessionSnapshot` field contract.
- First Socket connect must not invoke reconnect compensation; genuine reconnect with `recovered=false` must still compensate.
- No server, Web production, or OTA deployment occurs before the changes are merged to `main` through a PR.
- Root workspace remains clean `main`; implementation occurs in a sibling worktree.
- Metadata catalog extraction is a separate follow-up project; this plan only removes critical-path duplication and request amplification.
- Release in two PRs: server foundation first, then client critical-path changes after the production single-session route is verified.

---

## File map

| File | Responsibility after this plan |
|---|---|
| `packages/happy-app/sources/sync/apiTypes.ts` | Canonical Zod/type definition for an encrypted session snapshot and full `new-session` event |
| `packages/happy-app/sources/sync/apiSessions.ts` | Typed active, paginated, and single-session HTTP reads |
| `packages/happy-app/sources/sync/sessionSnapshotHydration.ts` | Purely coordinates key initialization, field decryption, and merge-safe snapshot conversion |
| `packages/happy-app/sources/sync/sync.ts` | Orchestrates bootstrap, realtime updates, visible-session messages, and storage application |
| `packages/happy-app/sources/sync/apiSocket.ts` | Distinguishes first connection from genuine reconnect |
| `packages/happy-app/sources/hooks/useSpawnSession.ts` | Creates, hydrates, configures, queues, and navigates a new session without account refresh |
| `packages/happy-server/sources/app/api/routes/sessionRoutes.ts` | Serves the authenticated single-session snapshot endpoint |
| `packages/happy-app/sources/sync/sessionStartupTrace.ts` | Emits sanitized stage timings using one trace ID |
| `packages/happy-app/scripts/check-session-critical-path.mjs` | Fails on forbidden `/v1/sessions` requests and reports critical-path timings |

## Task 1: Canonical session snapshot contract and single-session API

**Files:**

- Modify: `packages/happy-app/sources/sync/apiTypes.ts`
- Modify: `packages/happy-app/sources/sync/apiTypes.spec.ts`
- Create: `packages/happy-app/sources/sync/apiSessions.ts`
- Create: `packages/happy-app/sources/sync/apiSessions.test.ts`
- Modify: `packages/happy-server/sources/app/api/routes/sessionRoutes.ts`
- Create: `packages/happy-server/sources/app/api/routes/sessionRoutes.spec.ts`

**Interfaces:**

- Produces: `ApiSessionSnapshotSchema`, `ApiSessionSnapshot`, `fetchSessionSnapshot(credentials, sessionId)`, `fetchActiveSessionSnapshots(credentials, limit)`, and `fetchSessionSnapshotPage(credentials, options)`.
- Produces: `GET /v2/sessions/:sessionId -> { session: ApiSessionSnapshot } | 404`.
- Consumes: existing authentication middleware, `getServerUrl()`, `getHappyClientId()`, and Prisma `db.session.findFirst()`.

- [ ] **Step 1: Write failing App contract tests**

Extend `apiTypes.spec.ts` with a full event fixture and assert that parsing retains every encrypted snapshot field:

```ts
it('retains the complete new-session snapshot', () => {
    const parsed = ApiUpdateContainerSchema.parse({
        id: 'update-1',
        seq: 42,
        createdAt: 1_700_000_000_000,
        body: {
            t: 'new-session',
            id: 'session-1',
            seq: 3,
            metadata: 'encrypted-metadata',
            metadataVersion: 4,
            agentState: null,
            agentStateVersion: 0,
            dataEncryptionKey: 'encrypted-key',
            active: true,
            activeAt: 1_700_000_000_001,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_001,
        },
    });

    expect(parsed.body).toMatchObject({
        t: 'new-session',
        id: 'session-1',
        metadata: 'encrypted-metadata',
        dataEncryptionKey: 'encrypted-key',
    });
});
```

- [ ] **Step 2: Run the contract test and verify it fails**

Run:

```bash
pnpm --filter happy-app exec vitest run sources/sync/apiTypes.spec.ts
```

Expected: FAIL because the current Zod object strips `metadata`, `dataEncryptionKey`, and the other undeclared fields.

- [ ] **Step 3: Implement the canonical schema**

Move the local snapshot type out of `sync.ts` and define it in `apiTypes.ts`:

```ts
export const ApiSessionSnapshotSchema = z.object({
    id: z.string(),
    seq: z.number(),
    metadata: z.string(),
    metadataVersion: z.number(),
    agentState: z.string().nullable(),
    agentStateVersion: z.number(),
    dataEncryptionKey: z.string().nullable(),
    active: z.boolean(),
    activeAt: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    lastMessage: ApiMessageSchema.nullable().optional(),
});

export type ApiSessionSnapshot = z.infer<typeof ApiSessionSnapshotSchema>;

export const ApiUpdateNewSessionSchema = ApiSessionSnapshotSchema.extend({
    t: z.literal('new-session'),
});
```

- [ ] **Step 4: Write failing server endpoint tests**

Create `sessionRoutes.spec.ts` using the existing Fastify/Zod test setup and a mocked `db.session.findFirst`. Cover both ownership and serialization:

```ts
it('returns one owned session snapshot', async () => {
    dbMock.session.findFirst.mockResolvedValue(sessionRow({
        id: 'session-1',
        accountId: 'user-1',
        dataEncryptionKey: new Uint8Array([1, 2, 3]),
    }));

    const response = await app.inject({
        method: 'GET',
        url: '/v2/sessions/session-1',
        headers: { authorization: 'Bearer user-1' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
        session: {
            id: 'session-1',
            dataEncryptionKey: 'AQID',
        },
    });
});

it('returns the same 404 for missing and foreign sessions', async () => {
    dbMock.session.findFirst.mockResolvedValue(null);
    const response = await app.inject({
        method: 'GET',
        url: '/v2/sessions/foreign-session',
        headers: { authorization: 'Bearer user-1' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Session not found' });
});
```

- [ ] **Step 5: Run the server test and verify it fails**

Run:

```bash
pnpm --filter happy-server-self-host exec vitest run sources/app/api/routes/sessionRoutes.spec.ts
```

Expected: FAIL with route not found.

- [ ] **Step 6: Implement `GET /v2/sessions/:sessionId`**

Add the route before the legacy message route. Query by both id and authenticated account id, select exactly the snapshot fields, and serialize dates/data key with the same mapping already used by V1/V2 list routes:

```ts
app.get('/v2/sessions/:sessionId', {
    preHandler: app.authenticate,
    schema: { params: z.object({ sessionId: z.string() }) },
}, async (request, reply) => {
    const session = await db.session.findFirst({
        where: { id: request.params.sessionId, accountId: request.userId },
        select: sessionSnapshotSelect,
    });
    if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
    }
    return reply.send({ session: serializeSessionSnapshot(session) });
});
```

Extract `sessionSnapshotSelect` and `serializeSessionSnapshot()` inside `sessionRoutes.ts` and reuse them in V1, V2 active, V2 pagination, POST response, and `buildNewSessionUpdate()` call sites where types permit. Do not change field names.

- [ ] **Step 7: Implement typed App HTTP readers**

Create `apiSessions.ts` with one authenticated request helper and Zod parsing:

```ts
export async function fetchSessionSnapshot(
    credentials: AuthCredentials,
    sessionId: string,
): Promise<ApiSessionSnapshot | null> {
    const response = await fetch(`${getServerUrl()}/v2/sessions/${encodeURIComponent(sessionId)}`, {
        headers: buildSessionHeaders(credentials),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Failed to fetch session ${sessionId}: ${response.status}`);
    return z.object({ session: ApiSessionSnapshotSchema }).parse(await response.json()).session;
}
```

The active and paginated readers must parse arrays with the same schema. Their return types are:

```ts
Promise<ApiSessionSnapshot[]>;
Promise<{ sessions: ApiSessionSnapshot[]; nextCursor: string | null; hasNext: boolean }>;
```

- [ ] **Step 8: Run focused tests and typechecks**

Run:

```bash
pnpm --filter happy-app exec vitest run sources/sync/apiTypes.spec.ts sources/sync/apiSessions.test.ts
pnpm --filter happy-server-self-host exec vitest run sources/app/api/routes/sessionRoutes.spec.ts
pnpm --filter happy-app run typecheck
pnpm --filter happy-server-self-host run typecheck
```

Expected: all PASS.

- [ ] **Step 9: Commit Task 1**

```bash
git add packages/happy-app/sources/sync/apiTypes.ts \
  packages/happy-app/sources/sync/apiTypes.spec.ts \
  packages/happy-app/sources/sync/apiSessions.ts \
  packages/happy-app/sources/sync/apiSessions.test.ts \
  packages/happy-server/sources/app/api/routes/sessionRoutes.ts \
  packages/happy-server/sources/app/api/routes/sessionRoutes.spec.ts
git commit -m "feat(sync): add single-session snapshot contract"
```

### Release checkpoint A: merge and deploy the server foundation

Stop before Task 2. Push Task 1 on branch `feat/session-snapshot-endpoint`, open PR A, and merge only after its App/server tests and typechecks pass. After merge, deploy the self-hosted Happy Server through the repository's documented server deployment process with explicit production authorization.

Verify the production route before starting the client PR:

```text
unauthenticated GET /v2/sessions/<known-id> → authentication response, not generic route 404
authenticated GET /v2/sessions/<known-id> → 200 with one session snapshot
authenticated GET /v2/sessions/<foreign-or-missing-id> → 404 { error: "Session not found" }
```

Record the server commit SHA and deployment evidence. Then create a fresh sibling worktree from the updated `origin/main` on branch `fix/web-session-critical-path` and continue with Tasks 2–10. Do not publish the client changes while the production route is unverified.

## Task 2: Distinguish first Socket connection from reconnect

**Files:**

- Modify: `packages/happy-app/sources/sync/apiSocket.ts`
- Modify: `packages/happy-app/sources/sync/apiSocket.test.ts`

**Interfaces:**

- Produces: first `connect` only changes status; later unrecovered `connect` invokes registered reconnect listeners exactly once.
- Consumes: Socket.IO `socket.recovered` and the existing `onReconnected()` API.

- [ ] **Step 1: Add connection-event test helpers**

Capture registered handlers in the existing socket mock:

```ts
const handlers = new Map<string, (...args: unknown[]) => void>();
const socket = {
    // existing fields
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
        return socket;
    }),
};
```

Clear `handlers` in `beforeEach()`.

- [ ] **Step 2: Write the three failing semantics tests**

```ts
it('does not report the first connection as a reconnect', () => {
    const { encryption } = createEncryption();
    const api = createApiSocket(encryption);
    const listener = vi.fn();
    api.onReconnected(listener);
    handlers.get('connect')?.();
    expect(listener).not.toHaveBeenCalled();
});

it('reports a later unrecovered connection once', () => {
    const { encryption } = createEncryption();
    const api = createApiSocket(encryption);
    const listener = vi.fn();
    api.onReconnected(listener);
    handlers.get('connect')?.();
    mocks.socket.recovered = false;
    handlers.get('connect')?.();
    expect(listener).toHaveBeenCalledTimes(1);
});

it('does not compensate a recovered reconnect', () => {
    const { encryption } = createEncryption();
    const api = createApiSocket(encryption);
    const listener = vi.fn();
    api.onReconnected(listener);
    handlers.get('connect')?.();
    mocks.socket.recovered = true;
    handlers.get('connect')?.();
    expect(listener).not.toHaveBeenCalled();
});
```

- [ ] **Step 3: Run the tests and verify the first test fails**

```bash
pnpm --filter happy-app exec vitest run sources/sync/apiSocket.test.ts
```

Expected: the first-connect test FAILS because the current implementation invokes the reconnect listener.

- [ ] **Step 4: Implement connection history state**

```ts
private hasConnectedOnce = false;

// inside connect handler
const isReconnect = this.hasConnectedOnce;
this.hasConnectedOnce = true;
if (isReconnect && !this.socket?.recovered) {
    this.reconnectedListeners.forEach(listener => listener());
}

// inside explicit disconnect()
this.hasConnectedOnce = false;
```

- [ ] **Step 5: Run focused tests and commit**

```bash
pnpm --filter happy-app exec vitest run sources/sync/apiSocket.test.ts
git add packages/happy-app/sources/sync/apiSocket.ts packages/happy-app/sources/sync/apiSocket.test.ts
git commit -m "fix(sync): separate initial socket connect from reconnect"
```

## Task 3: Incrementally hydrate `new-session`

**Files:**

- Create: `packages/happy-app/sources/sync/sessionSnapshotHydration.ts`
- Create: `packages/happy-app/sources/sync/sessionSnapshotHydration.test.ts`
- Modify: `packages/happy-app/sources/sync/sync.ts`
- Create: `packages/happy-app/sources/sync/sync.newSession.test.ts`

**Interfaces:**

- Consumes: `ApiSessionSnapshot`, `Encryption.initializeSessions()`, decryptors, and `applySessions()`.
- Produces: `hydrateSessionSnapshots(snapshots, encryption) -> Promise<HydratedSession[]>` and `Sync.ensureSessionHydrated(sessionId) -> Promise<boolean>`.
- Produces: `new-session` handler merges one session without `sessionsSync.invalidate()`.

- [ ] **Step 1: Write failing pure hydration tests**

Create one snapshot fixture and fake encryption. Assert key initialization happens before metadata decryption and the returned session has runtime defaults:

```ts
it('hydrates exactly the supplied snapshots', async () => {
    const result = await hydrateSessionSnapshots([snapshot], encryption);

    expect(encryption.decryptEncryptionKey).toHaveBeenCalledTimes(1);
    expect(encryption.initializeSessions).toHaveBeenCalledWith(
        new Map([['session-1', decryptedKey]]),
    );
    expect(sessionEncryption.decryptMetadata).toHaveBeenCalledWith(2, 'metadata');
    expect(sessionEncryption.decryptAgentState).toHaveBeenCalledWith(3, 'agent-state');
    expect(result).toEqual([
        expect.objectContaining({ id: 'session-1', thinking: false, thinkingAt: 0 }),
    ]);
});
```

Add a failure test: a snapshot whose data key cannot be decrypted is omitted and reported through the injected logger; it must not prevent another valid snapshot from hydrating.

- [ ] **Step 2: Verify the hydration test fails because the module is absent**

```bash
pnpm --filter happy-app exec vitest run sources/sync/sessionSnapshotHydration.test.ts
```

- [ ] **Step 3: Implement `hydrateSessionSnapshots()`**

The helper must:

```ts
export async function hydrateSessionSnapshots(
    snapshots: ApiSessionSnapshot[],
    encryption: Encryption,
): Promise<Session[]> {
    const keys = new Map<string, Uint8Array | null>();
    const accepted: ApiSessionSnapshot[] = [];
    for (const snapshot of snapshots) {
        const key = snapshot.dataEncryptionKey
            ? await encryption.decryptEncryptionKey(snapshot.dataEncryptionKey)
            : null;
        if (snapshot.dataEncryptionKey && !key) continue;
        keys.set(snapshot.id, key);
        accepted.push(snapshot);
    }
    await encryption.initializeSessions(keys);

    return Promise.all(accepted.map(async snapshot => {
        const sessionEncryption = encryption.getSessionEncryption(snapshot.id);
        if (!sessionEncryption) {
            throw new Error(`Session encryption not found for ${snapshot.id}`);
        }
        const [metadata, agentState] = await Promise.all([
            sessionEncryption.decryptMetadata(snapshot.metadataVersion, snapshot.metadata),
            sessionEncryption.decryptAgentState(snapshot.agentStateVersion, snapshot.agentState),
        ]);
        return {
            ...snapshot,
            lastMessage: snapshot.lastMessage ?? null,
            metadata,
            agentState,
            thinking: false,
            thinkingAt: 0,
        };
    }));
}
```

Do not write to Zustand from this helper; `Sync` remains responsible for merge/replace semantics.

- [ ] **Step 4: Write failing realtime update tests**

In `sync.newSession.test.ts`, inject/mocks so `handleUpdate()` receives a full new-session container. Assert:

```ts
expect(applySessions).toHaveBeenCalledWith([
    expect.objectContaining({ id: 'session-1' }),
]);
expect(fetchSessionSnapshots).not.toHaveBeenCalled();
expect(sessionsSyncInvalidate).not.toHaveBeenCalled();
```

Add a version-order test: if the store already has metadataVersion 5, an event carrying version 4 must not overwrite it.

- [ ] **Step 5: Implement incremental application in `Sync`**

Replace the `new-session` branch with:

```ts
const snapshot = stripNewSessionDiscriminator(updateData.body);
const hydrated = await hydrateSessionSnapshots([snapshot], this.encryption);
if (hydrated.length === 1) {
    this.applySessions(hydrated, { replace: false });
}
```

Move the existing `fetchSessions()` decryption loop to the same helper, passing `{ replace: true }` only for an intentional full account refresh.

Implement `ensureSessionHydrated()`:

```ts
public ensureSessionHydrated = async (sessionId: string): Promise<boolean> => {
    if (storage.getState().sessions[sessionId]
        && this.encryption.getSessionEncryption(sessionId)) return true;

    const raw = await fetchSessionSnapshot(this.credentials!, sessionId);
    if (!raw) return false;
    const hydrated = await hydrateSessionSnapshots([raw], this.encryption);
    if (hydrated.length !== 1) return false;
    this.applySessions(hydrated, { replace: false });
    return true;
};
```

Delete the misleading implementation that fetches `/v1/sessions` and then calls `.find()`.

- [ ] **Step 6: Run tests and typecheck**

```bash
pnpm --filter happy-app exec vitest run \
  sources/sync/sessionSnapshotHydration.test.ts \
  sources/sync/sync.newSession.test.ts \
  sources/sync/apiTypes.spec.ts
pnpm --filter happy-app run typecheck
```

Expected: all PASS and no remaining `fetch(.../v1/sessions)` inside `ensureSessionHydrated()`.

- [ ] **Step 7: Commit Task 3**

```bash
git add packages/happy-app/sources/sync/sessionSnapshotHydration.ts \
  packages/happy-app/sources/sync/sessionSnapshotHydration.test.ts \
  packages/happy-app/sources/sync/sync.ts \
  packages/happy-app/sources/sync/sync.newSession.test.ts
git commit -m "feat(sync): hydrate new sessions incrementally"
```

## Task 4: Remove account refresh from the new-session critical path

**Files:**

- Modify: `packages/happy-app/sources/hooks/useSpawnSession.ts`
- Modify: `packages/happy-app/sources/hooks/useSpawnSession.test.tsx`
- Modify: `packages/happy-app/sources/components/ComposeHome.tsx`

**Interfaces:**

- Consumes: `machineSpawnNewSession()`, `sync.ensureSessionHydrated()`, `sync.sendMessage()`, and `navigateToSession()`.
- Produces: one ordered new-session flow with no `refreshSessions()` fallback.

- [ ] **Step 1: Replace the old fallback test with bounded single-session behavior**

Update the hook mocks from `refreshSession` to `ensureSessionHydrated`. Replace “falls back to a full refresh” with:

```ts
it('does not refresh the account when one spawned session is temporarily absent', async () => {
    mocks.ensureSessionHydrated.mockResolvedValue(false);
    const hook = renderHook();

    let result;
    await act(async () => {
        result = await hook.current().spawnSession(args);
    });

    expect(result).toEqual({
        type: 'error',
        message: 'newSession.sessionHydrationFailed',
        sessionId: 'session-1',
    });
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
});
```

Add an ordering test using an array of markers:

```ts
expect(order).toEqual([
    'spawn',
    'hydrate',
    'configure',
    'send',
    'navigate',
]);
```

- [ ] **Step 2: Verify focused hook tests fail**

```bash
pnpm --filter happy-app exec vitest run sources/hooks/useSpawnSession.test.tsx
```

- [ ] **Step 3: Implement bounded hydration retry without full refresh**

Use a small helper local to the hook:

```ts
async function hydrateSpawnedSession(sessionId: string): Promise<boolean> {
    for (const delayMs of [0, 100, 250, 500]) {
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        if (await sync.ensureSessionHydrated(sessionId)) return true;
    }
    return false;
}
```

The immediate attempt covers the event-first case because `ensureSessionHydrated()` returns from store. The retries cover a short read-after-create race. Do not invoke `sync.refreshSessions()`.

- [ ] **Step 4: Preserve the user draft on hydration failure**

Return a typed error carrying `sessionId`; `ComposeHome` must not clear its input in this case. Show a retry action that calls `ensureSessionHydrated(sessionId)` and, once successful, continues configuration/send/navigation exactly once.

The copy must distinguish this from spawn failure: “会话已创建，但页面尚未同步完成。请重试进入。”

- [ ] **Step 5: Run hook tests and typecheck**

```bash
pnpm --filter happy-app exec vitest run sources/hooks/useSpawnSession.test.tsx
pnpm --filter happy-app run typecheck
```

- [ ] **Step 6: Commit Task 4**

```bash
git add packages/happy-app/sources/hooks/useSpawnSession.ts \
  packages/happy-app/sources/hooks/useSpawnSession.test.tsx \
  packages/happy-app/sources/components/ComposeHome.tsx
git commit -m "fix(app): remove full refresh from session spawn"
```

## Task 5: Make deep links and bootstrap active-first

**Files:**

- Modify: `packages/happy-app/sources/sync/sync.ts`
- Create: `packages/happy-app/sources/sync/sessionBootstrap.test.ts`
- Modify: `packages/happy-app/sources/-session/SessionView.tsx`
- Create: `packages/happy-app/sources/-session/SessionView.hydration.test.tsx`

**Interfaces:**

- Consumes: `fetchActiveSessionSnapshots()`, `fetchSessionSnapshotPage()`, and `ensureSessionHydrated()`.
- Produces: `bootstrapSessions()` for active sessions and `hydrateHistoricalSessionPage(cursor)` for append-only background history.
- Produces: `openSession(sessionId)` that starts the target snapshot and latest encrypted-message HTTP reads together, then decrypts the messages after the target key is initialized.
- Produces: deep-link route that requests the target session independently of the sidebar index.

- [ ] **Step 1: Write failing bootstrap tests**

Test these exact properties:

```ts
it('marks the app ready after active sessions without awaiting history pages', async () => {
    const history = deferred<SessionPage>();
    mocks.fetchActive.mockResolvedValue([activeSnapshot]);
    mocks.fetchPage.mockReturnValue(history.promise);

    await sync.bootstrapForTest();

    expect(applyReady).toHaveBeenCalledTimes(1);
    expect(applySessions).toHaveBeenCalledWith(
        [expect.objectContaining({ id: activeSnapshot.id })],
        { replace: false },
    );
    expect(history.settled).toBe(false);
});

it('does not call the legacy session list during bootstrap', async () => {
    await sync.bootstrapForTest();
    expect(fetch).not.toHaveBeenCalledWith(
        expect.stringMatching(/\/v1\/sessions$/),
        expect.anything(),
    );
});
```

- [ ] **Step 2: Implement active bootstrap and background history pagination**

Create separate sync queues:

```ts
private sessionBootstrapSync = new InvalidateSync(this.fetchActiveSessions);
private sessionHistorySync = new InvalidateSync(this.fetchNextSessionHistoryPage);
private nextSessionHistoryCursor: string | null | undefined = undefined;
```

During `#init()`:

```ts
this.sessionBootstrapSync.invalidate();
this.sessionBootstrapSync.awaitQueue()
    .then(() => storage.getState().applyReady());
```

Apply active/history snapshots with `replace: false`. Deduplicate by id and never let an older metadata/agentState version overwrite a newer store value. Schedule exactly one history page after the current route reports interactive; load later pages only when the sidebar reaches its existing near-end threshold. Do not run an automatic loop over every cursor.

- [ ] **Step 3: Write the failing deep-link route test**

For a deep-linked id absent from the bootstrap result, assert the view calls `ensureSessionHydrated(id)` immediately and does not wait for history pagination. The loading state must be session-scoped, not the global “not found” terminal state.

```ts
expect(mocks.ensureSessionHydrated).toHaveBeenCalledWith('deep-session');
expect(screen.getByTestId('session-loading')).toBeTruthy();
expect(mocks.fetchNextHistoryPage).not.toHaveBeenCalled();
```

- [ ] **Step 4: Implement deep-link hydration**

On route mount:

```ts
useEffect(() => {
    let cancelled = false;
    if (!session) {
        void sync.ensureSessionHydrated(sessionId).then(found => {
            if (!cancelled) setResolution(found ? 'ready' : 'not-found');
        });
    }
    return () => { cancelled = true; };
}, [sessionId, session]);
```

Implement `Sync.openSession(sessionId)` so the two network transfers overlap:

```ts
public openSession = async (sessionId: string): Promise<'ready' | 'not-found'> => {
    const latestPagePromise = this.fetchLatestMessagePageRaw(sessionId);
    const found = await this.ensureSessionHydrated(sessionId);
    if (!found) return 'not-found';
    const latestPage = await latestPagePromise;
    await this.applyLatestMessagePage(sessionId, latestPage);
    return 'ready';
};
```

`fetchLatestMessagePageRaw()` only performs and parses the HTTP request. `applyLatestMessagePage()` obtains the now-initialized session encryption, decrypts messages, sets newest/oldest seq anchors, and marks the page loaded. Reject/ignore the result when the route has been abandoned through the message-load epoch. Do not wait for the sidebar history cursor.

- [ ] **Step 5: Run bootstrap, route, and type tests**

```bash
pnpm --filter happy-app exec vitest run \
  sources/sync/sessionBootstrap.test.ts \
  sources/-session/SessionView.hydration.test.tsx
pnpm --filter happy-app run typecheck
```

- [ ] **Step 6: Commit Task 5**

```bash
git add packages/happy-app/sources/sync/sync.ts \
  packages/happy-app/sources/sync/sessionBootstrap.test.ts \
  packages/happy-app/sources/-session/SessionView.tsx \
  packages/happy-app/sources/-session/SessionView.hydration.test.tsx
git commit -m "perf(app): hydrate session routes before account history"
```

## Task 6: Stop off-screen message and Git refresh amplification

**Files:**

- Modify: `packages/happy-app/sources/sync/sync.ts`
- Create: `packages/happy-app/sources/sync/sessionMessageLoadGate.ts`
- Create: `packages/happy-app/sources/sync/sessionMessageLoadGate.test.ts`
- Create: `packages/happy-app/sources/sync/sessionMessageRetention.ts`
- Create: `packages/happy-app/sources/sync/sessionMessageRetention.test.ts`
- Create: `packages/happy-app/sources/sync/sync.messageVisibility.test.ts`

**Interfaces:**

- Consumes: `storage.getState().currentViewingSessionId`, existing message seq maps, and `gitStatusSync`.
- Produces: stale-load epochs that prevent responses for an abandoned session from applying.
- Produces: bounded retained message caches for the three most recently viewed sessions.

- [ ] **Step 1: Write failing visibility tests**

Cover the two branches explicitly:

```ts
it('does not fetch messages or git for an off-screen new-message event', async () => {
    currentViewingSessionId = 'visible-session';
    await handleUpdate(newMessageUpdate('background-session', 8));
    expect(messagesInvalidate).not.toHaveBeenCalled();
    expect(gitInvalidate).not.toHaveBeenCalled();
});

it('fills a sequence gap only for the visible session', async () => {
    currentViewingSessionId = 'visible-session';
    lastSeq.set('visible-session', 4);
    await handleUpdate(newMessageUpdate('visible-session', 7));
    expect(messagesInvalidate).toHaveBeenCalledTimes(1);
});
```

- [ ] **Step 2: Write load-gate and retention tests**

`SessionMessageLoadGate` tests must prove that `invalidate(sessionId)` changes the epoch and makes an old in-flight response stale. `SessionMessageRetention(3)` tests must prove that touching a fourth session evicts exactly the least recently used session.

- [ ] **Step 3: Verify the new tests fail**

```bash
pnpm --filter happy-app exec vitest run \
  sources/sync/sessionMessageLoadGate.test.ts \
  sources/sync/sessionMessageRetention.test.ts \
  sources/sync/sync.messageVisibility.test.ts
```

- [ ] **Step 4: Remove unconditional `onSessionVisible()` from realtime updates**

Implement the decision table:

```ts
const isVisible = storage.getState().currentViewingSessionId === sid;

if (isConsecutive) {
    enqueueMessages(sid, [lastMessage]);
} else if (isVisible) {
    getMessagesSync(sid).invalidate();
} else {
    releaseSessionMessageCache(sid);
}
```

Only invalidate Git when a visible message contains a mutable tool result or when the user explicitly opens that session.

- [ ] **Step 5: Remove automatic old-history prefetch**

On initial load call only:

```ts
GET /v3/sessions/:id/messages?before_seq=2147483647&limit=100
```

Delete the background loop that repeatedly calls `loadOlderMessages()`. Preserve the existing explicit scroll-to-top pagination entry point.

Before applying any message response, check that its load epoch is still current. On cache eviction, clear message sync, seq anchors, locks, Zustand messages, and invalidate the epoch.

- [ ] **Step 6: Run focused and regression tests**

```bash
pnpm --filter happy-app exec vitest run \
  sources/sync/sessionMessageLoadGate.test.ts \
  sources/sync/sessionMessageRetention.test.ts \
  sources/sync/sync.messageVisibility.test.ts \
  sources/sync/storage.lifecycle.test.ts
pnpm --filter happy-app run typecheck
```

- [ ] **Step 7: Commit Task 6**

```bash
git add packages/happy-app/sources/sync/sync.ts \
  packages/happy-app/sources/sync/sessionMessageLoadGate.ts \
  packages/happy-app/sources/sync/sessionMessageLoadGate.test.ts \
  packages/happy-app/sources/sync/sessionMessageRetention.ts \
  packages/happy-app/sources/sync/sessionMessageRetention.test.ts \
  packages/happy-app/sources/sync/sync.messageVisibility.test.ts
git commit -m "perf(sync): bound message work to visible sessions"
```

## Task 7: Deduplicate attachment download signing

**Files:**

- Modify: `packages/happy-app/sources/sync/apiAttachments.ts`
- Create: `packages/happy-app/sources/sync/apiAttachments.downloadSource.test.ts`
- Modify: `packages/happy-app/sources/hooks/useAttachmentImage.test.tsx`
- Modify: `packages/happy-app/sources/hooks/useAttachmentImage.web.test.tsx`

**Interfaces:**

- Produces: one in-flight `request-download` promise per `sessionId + ref`.
- Consumes: the existing server response `{ downloadUrl: string }` and existing URL rewrite/auth-header logic.

- [ ] **Step 1: Write a failing concurrency test**

```ts
it('shares one request-download call for concurrent consumers', async () => {
    const response = deferred<Response>();
    vi.mocked(fetch).mockReturnValue(response.promise);

    const first = requestAttachmentDownloadSource(credentials, 'session-1', 'file-1');
    const second = requestAttachmentDownloadSource(credentials, 'session-1', 'file-1');

    expect(fetch).toHaveBeenCalledTimes(1);
    response.resolve(jsonResponse({ downloadUrl: 'https://objects.test/file-1' }));
    await expect(Promise.all([first, second])).resolves.toEqual([
        { uri: 'https://objects.test/file-1', headers: {} },
        { uri: 'https://objects.test/file-1', headers: {} },
    ]);
});
```

Add a failure test proving the rejected promise is removed, so a later retry calls `fetch` again.

- [ ] **Step 2: Verify the test fails with two fetches**

```bash
pnpm --filter happy-app exec vitest run sources/sync/apiAttachments.downloadSource.test.ts
```

- [ ] **Step 3: Implement single-flight**

```ts
const downloadSourceInFlight = new Map<string, Promise<AttachmentDownloadSource>>();

export function requestAttachmentDownloadSource(/* existing args */) {
    const key = `${sessionId}:${ref}`;
    const existing = downloadSourceInFlight.get(key);
    if (existing) return existing;
    const request = requestAttachmentDownloadSourceUncached(credentials, sessionId, ref)
        .finally(() => downloadSourceInFlight.delete(key));
    downloadSourceInFlight.set(key, request);
    return request;
}
```

Do not add TTL caching in this task because the server response does not expose a normalized expiry contract. Single-flight removes duplicate concurrent signing without risking expired signed URLs.

- [ ] **Step 4: Run attachment regressions and commit**

```bash
pnpm --filter happy-app exec vitest run \
  sources/sync/apiAttachments.downloadSource.test.ts \
  sources/hooks/useAttachmentImage.test.tsx \
  sources/hooks/useAttachmentImage.web.test.tsx
git add packages/happy-app/sources/sync/apiAttachments.ts \
  packages/happy-app/sources/sync/apiAttachments.downloadSource.test.ts \
  packages/happy-app/sources/hooks/useAttachmentImage.test.tsx \
  packages/happy-app/sources/hooks/useAttachmentImage.web.test.tsx
git commit -m "perf(attachments): deduplicate download signing"
```

## Task 8: Add cross-layer startup tracing

**Files:**

- Create: `packages/happy-app/sources/sync/sessionStartupTrace.ts`
- Create: `packages/happy-app/sources/sync/sessionStartupTrace.test.ts`
- Modify: `packages/happy-app/sources/hooks/useSpawnSession.ts`
- Modify: `packages/happy-app/sources/sync/ops.ts`
- Modify: `packages/happy-app/sources/sync/apiSocket.ts`
- Modify: `packages/happy-server/sources/app/api/socket/rpcHandler.ts`
- Modify: `packages/happy-cli/src/api/apiMachine.ts`
- Modify: `packages/happy-cli/src/daemon/run.ts`

**Interfaces:**

- Produces: optional `traceId` propagated in spawn params and structured stage logs.
- Consumes: existing logger/tracking infrastructure; no new telemetry vendor.

- [ ] **Step 1: Write the sanitizer and unit tests first**

The event type is:

```ts
export type SessionStartupStage =
    | 'web.spawn.clicked'
    | 'server.rpc.received'
    | 'server.rpc.daemon_found'
    | 'daemon.spawn.child_started'
    | 'worker.session.created'
    | 'daemon.spawn.webhook_received'
    | 'worker.socket.ready'
    | 'web.session.hydrated'
    | 'web.first_message.queued'
    | 'web.session.navigated';
```

Test that serialization retains only `traceId`, stage, timestamps, duration, outcome, sessionId, machineId, and errorCode. Supply a fixture containing `token`, `prompt`, `directory`, `dataEncryptionKey`, and `downloadUrl`; assert none appears in serialized output.

- [ ] **Step 2: Verify the trace tests fail because the module is absent**

```bash
pnpm --filter happy-app exec vitest run sources/sync/sessionStartupTrace.test.ts
```

- [ ] **Step 3: Implement trace creation and App stages**

Create one UUID in `useSpawnSession.spawn()` and pass it through `machineSpawnNewSession()`:

```ts
const traceId = randomUUID();
traceStartup({ traceId, stage: 'web.spawn.clicked', timestamp: Date.now(), outcome: 'success' });
```

Emit `web.session.hydrated`, `web.first_message.queued`, and `web.session.navigated` at their actual boundaries. Do not mark HTTP delivery as accepted from `sendMessage()`; it only proves local queueing.

- [ ] **Step 4: Propagate and log server/daemon stages**

Add `traceId?: string` to the encrypted RPC params. Log structured stage objects at RPC receipt, daemon lookup, child spawn, worker session creation, daemon webhook, and worker socket readiness. Preserve calls without traceId for older clients.

- [ ] **Step 5: Run package tests and typechecks**

```bash
pnpm --filter happy-app exec vitest run sources/sync/sessionStartupTrace.test.ts sources/hooks/useSpawnSession.test.tsx
pnpm --filter happy-server-self-host exec vitest run sources/app/api/socket/rpcHandler.spec.ts
pnpm --filter happy-app run typecheck
pnpm --filter happy-server-self-host run typecheck
pnpm --filter happy-cli run build
```

- [ ] **Step 6: Commit Task 8**

```bash
git add packages/happy-app/sources/sync/sessionStartupTrace.ts \
  packages/happy-app/sources/sync/sessionStartupTrace.test.ts \
  packages/happy-app/sources/hooks/useSpawnSession.ts \
  packages/happy-app/sources/sync/ops.ts \
  packages/happy-app/sources/sync/apiSocket.ts \
  packages/happy-server/sources/app/api/socket/rpcHandler.ts \
  packages/happy-cli/src/api/apiMachine.ts \
  packages/happy-cli/src/daemon/run.ts
git commit -m "feat(observability): trace session startup stages"
```

## Task 9: Add a repeatable critical-path browser gate

**Files:**

- Create: `packages/happy-app/scripts/check-session-critical-path.mjs`
- Create: `packages/happy-app/scripts/check-session-critical-path.test.mjs`
- Modify: `packages/happy-app/package.json`
- Create: `docs/acceptance/session-critical-path/README.md`

**Interfaces:**

- Consumes: a Web origin, authenticated browser storage, a known deep-link session, and a selectable online machine.
- Produces: JSON measurements and a non-zero exit code when forbidden full-list requests occur.

- [ ] **Step 1: Write parser tests for the browser evidence JSON**

Use a pure exported evaluator:

```js
export function evaluateCriticalPath(run) {
  const legacyCalls = run.resources.filter(r => /\/v1\/sessions$/.test(new URL(r.name).pathname));
  return {
    ok: legacyCalls.length === 0
      && run.deepLinkInteractiveMs <= 2_000
      && run.spawnNavigateMs <= 7_000,
    legacySessionCalls: legacyCalls.length,
    deepLinkInteractiveMs: run.deepLinkInteractiveMs,
    spawnNavigateMs: run.spawnNavigateMs,
  };
}
```

Test one passing fixture and three independent failing fixtures: legacy call present, deep link over 2 seconds, and spawn navigation over 7 seconds.

- [ ] **Step 2: Run the parser tests and verify they fail**

```bash
node --test packages/happy-app/scripts/check-session-critical-path.test.mjs
```

- [ ] **Step 3: Implement the CLI contract**

The script accepts:

```text
--origin <https-origin>
--session-id <known-session-id>
--mode <evaluate-json|print-ego-probe>
--input <measurement-json-path>   # required for evaluate-json
```

`evaluate-json` parses an Ego-collected measurement file and exits 1 when the evaluator fails. `print-ego-probe` prints the exact browser-side resource/timing probe consumed by the existing Ego workflow; it must not contain credentials or hard-coded infrastructure addresses.

- [ ] **Step 4: Add the package script and acceptance instructions**

Add:

```json
"perf:session-critical-path": "node scripts/check-session-critical-path.mjs"
```

The acceptance README must specify two runs:

1. Fresh-context deep link: measure navigation start to visible header and latest-message completion.
2. New text session: measure send click to new-session event, message queue, route navigation, first agent event, and turn completion.

It must also require a final resource assertion of zero `/v1/sessions` calls in both critical paths.

- [ ] **Step 5: Run the script tests and App typecheck**

```bash
node --test packages/happy-app/scripts/check-session-critical-path.test.mjs
pnpm --filter happy-app run typecheck
```

- [ ] **Step 6: Commit Task 9**

```bash
git add packages/happy-app/scripts/check-session-critical-path.mjs \
  packages/happy-app/scripts/check-session-critical-path.test.mjs \
  packages/happy-app/package.json \
  docs/acceptance/session-critical-path/README.md
git commit -m "test(web): gate session critical-path performance"
```

## Task 10: Full verification, PR, and staged production validation

**Files:**

- Modify: `.github/pull_request_template.md` only if the current template lacks a place for performance evidence; otherwise do not modify it.
- Create: `docs/evidence/session-critical-path/README.md`
- Add: sanitized JSON measurements and PNG screenshots under `docs/evidence/session-critical-path/`.

**Interfaces:**

- Consumes: all earlier tasks and repository PR/release rules.
- Produces: a reviewable PR with functional, performance, and production evidence.

- [ ] **Step 1: Run all focused automated checks**

```bash
pnpm --filter happy-app exec vitest run \
  sources/sync/apiTypes.spec.ts \
  sources/sync/apiSocket.test.ts \
  sources/sync/apiSessions.test.ts \
  sources/sync/sessionSnapshotHydration.test.ts \
  sources/sync/sync.newSession.test.ts \
  sources/sync/sessionBootstrap.test.ts \
  sources/sync/sessionMessageLoadGate.test.ts \
  sources/sync/sessionMessageRetention.test.ts \
  sources/sync/sync.messageVisibility.test.ts \
  sources/hooks/useSpawnSession.test.tsx \
  sources/sync/apiAttachments.downloadSource.test.ts \
  sources/sync/sessionStartupTrace.test.ts
pnpm --filter happy-server-self-host exec vitest run \
  sources/app/api/routes/sessionRoutes.spec.ts \
  sources/app/api/socket/rpcHandler.spec.ts
pnpm --filter happy-app run typecheck
pnpm --filter happy-server-self-host run typecheck
pnpm --filter happy-cli run build
```

Expected: every command exits 0.

- [ ] **Step 2: Run local Web functional verification**

Start the App/server using the repository's existing local development environment. Verify:

- deep link absent from bootstrap still resolves;
- new session config is applied before the first message;
- attachments still upload and render;
- recovered and unrecovered reconnect paths preserve messages;
- scrolling upward loads older messages;
- returning to `/new` remains immediate.

Record the local origin and commit SHA in the evidence README; do not record credentials.

- [ ] **Step 3: Run Ego Browser performance cases**

Use one isolated Ego task space. For each meaningful verified round, capture and report a screenshot. Produce sanitized measurement JSON for PERF-01 through PERF-12 from the spec.

Hard gates:

```text
deepLinkInteractiveMs <= 2000
spawnNavigateMs <= 7000
legacySessionCallsOnDeepLink == 0
legacySessionCallsOnSpawn == 0
firstConnectReconnectCompensations == 0
```

- [ ] **Step 4: Create the evidence index**

`docs/evidence/session-critical-path/README.md` must map every PERF case to:

- tested commit SHA;
- environment category (`local`, `preview`, or `production`);
- timing JSON filename;
- screenshot filename when user-visible;
- pass/fail result;
- any waived or manually verified condition.

- [ ] **Step 5: Commit verification artifacts**

```bash
git add docs/evidence/session-critical-path
git commit -m "docs(perf): record session startup evidence"
```

- [ ] **Step 6: Push and create the PR**

```bash
git push -u origin HEAD
gh pr create --repo wangjs-jacky/happy --base main --head fix/web-session-critical-path
```

Set `Visible UI cases` to the real number of changed loading/error states and include one before/after pair for each visible case. Backend-only and timing-only cases do not increment that number.

- [ ] **Step 7: Review and merge only after all gates pass**

Require:

- focused tests and typechecks green;
- independent code review;
- PR visual evidence complete for every visible case;
- preview Web behavior verified without publishing an unauthorized alternate origin;
- no secret or private infrastructure value in committed evidence.

- [ ] **Step 8: Validate the merged production release**

After merge, wait for the main-push Web production workflow. Confirm its revision equals the merge SHA and its configured production origin. Then rerun PERF-01 through PERF-12 with Ego Browser against production.

Do not report the fix complete if the workflow succeeds but either of these remains true:

```text
legacySessionCallsOnDeepLink > 0
legacySessionCallsOnSpawn > 0
```

If production timings miss the numerical goals while request counts are correct, use the new trace stages to identify the remaining subsystem before changing bandwidth, timeouts, or encryption.

---

## Deferred follow-up: capability metadata catalog

After Tasks 1–10 have production evidence, create a separate design and implementation plan for extracting models, Skills, Commands, and MCP catalogs from per-session metadata. Its acceptance gate is payload reduction, backward-compatible dual reads, and unchanged E2E privacy. It must not be folded into the critical-path PR because it changes persistence/data compatibility independently of navigation and synchronization behavior.
