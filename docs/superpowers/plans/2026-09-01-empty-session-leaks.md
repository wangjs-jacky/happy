# Empty Session Leak Repair Implementation Plan

> **For Codex:** Execute this plan in `/Users/jacky/jacky-github/happy--fix-empty-session-leaks` with test-first changes and keep the root `happy` workspace clean on `main`.

**Goal:** Prevent no-op version commands and immediately stopped daemon sessions from leaving empty records in the Paws timeline, then permanently remove the four verified zero-message records.

**Architecture:** Version requests exit at the CLI entry boundary before update checks, auth, daemon startup, or session creation. Daemon stop requests retain normal session history, confirm daemon-spawned child termination, then ask the server to delete the record through the capability-safe `DELETE /v1/sessions/:sessionId/empty` route backed by an atomic empty check; legacy servers return 404 without matching their unconditional delete endpoint, and sessions with any message remain untouched.

**Tech Stack:** TypeScript, Vitest, Fastify, Prisma, pnpm.

---

### Task 1: Version commands must be side-effect free

**Files:**
- Modify: `packages/happy-cli/src/index.version.test.ts`
- Modify: `packages/happy-cli/src/index.ts`

1. Add `version` to the bin-level regression table.
2. Run the targeted test and confirm it fails because the literal subcommand enters normal startup.
3. Add one early version-request predicate before update checks and logging.
4. Run the targeted test and confirm all aliases pass with isolated `HAPPY_HOME_DIR`.

### Task 2: Server must reject guarded deletion of non-empty sessions

**Files:**
- Create: `packages/happy-server/sources/app/session/sessionDelete.test.ts`
- Modify: `packages/happy-server/sources/app/session/sessionDelete.ts`
- Modify: `packages/happy-server/sources/app/api/routes/sessionRoutes.ts`

1. Add failing tests for `onlyIfEmpty`: empty owned session deletes; non-empty owned session returns `not-empty` and preserves data; missing/wrong-owner returns `not-found`.
2. Extend deletion with an atomic transaction guard and a structured outcome.
3. Add the optional `onlyIfEmpty=true` query to the existing DELETE route, returning HTTP 409 for a non-empty record while preserving unguarded delete behavior.
4. Run the new server tests, route-relevant tests, and server typecheck.

### Task 3: Daemon stop cleans only empty daemon-spawned sessions

**Files:**
- Modify: `packages/happy-cli/src/api/api.ts`
- Modify: `packages/happy-cli/src/daemon/run.ts`
- Modify: `packages/happy-cli/src/daemon/controlServer.ts`
- Modify: `packages/happy-cli/src/api/apiMachine.ts`
- Modify/Create focused tests beside the affected modules.

1. Add failing API-client coverage for guarded delete outcomes.
2. Add failing daemon/control-server coverage showing stop awaits cleanup and never requests deletion for externally started sessions.
3. Implement `ApiClient.deleteSessionIfEmpty` and make stop handlers await guarded cleanup after SIGTERM.
4. Run focused unit tests and CLI typecheck.

### Task 4: Verify and remove the four exact empty records

**Targets:**
- `cmtia5xw50cqqlk01uoxn6kt6`
- `cmtiamdbh0081lk01bg0db6o9`
- `cmtiavrf6004lo401qyglesx8`
- `cmtib1lzn00aho401p6zlvq80`

1. Freshly fetch all four records from the configured server.
2. Reconfirm every record is inactive and has exactly zero messages.
3. Permanently DELETE only those four IDs.
4. Verify all four are absent from the session list and return 404 on message lookup.

### Task 5: Final verification and delivery

1. Run focused tests, typechecks, and relevant broader tests.
2. Inspect the diff for unrelated changes and secrets.
3. Verify the root workspace is clean and exactly aligned with `origin/main`.
4. Commit the worktree branch and follow the repository PR workflow without merging unless explicitly authorized.

Visible UI cases: 0. This repair changes CLI/server lifecycle behavior only; no rendered UI code or visual contract changes.
