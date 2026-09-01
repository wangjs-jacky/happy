# Final fix report — fail-closed endpoint and confirmed termination

Date: 2026-09-01

## Outcome

Implemented the complete final review fix wave without contacting a configured
server or modifying external data.

- Replaced the query-based guarded delete call with the capability-safe
  `DELETE /v1/sessions/:sessionId/empty` route.
- Kept `DELETE /v1/sessions/:sessionId` as the unconditional explicit-user
  deletion endpoint.
- Made the CLI treat a 404 from the guarded path as `not-found` and never fall
  back to the legacy destructive endpoint.
- Required daemon-spawned child termination to be observed before guarded
  server cleanup. An already-exited child is accepted; SIGTERM false/throw and
  exit-confirmation timeout skip cleanup with a reason in debug logs.
- Preserved external-session exclusion, avoided SIGKILL escalation, and kept
  cleanup failures from changing the matched stop request result.
- Updated the committed architecture paragraph to name the new endpoint and
  termination gate.

## Regression coverage

### Server route

- Guarded empty owned session: HTTP 200 and deletion.
- Guarded missing session: HTTP 404.
- Guarded wrong-owner session: HTTP 404 with the record preserved.
- Guarded non-empty session: HTTP 409 with session/messages preserved.
- Legacy unconditional DELETE: HTTP 200 for an owned non-empty session.

### CLI client

- HTTP 200/204/409/404/500 outcome mapping remains covered.
- Session IDs remain URL encoded on the new `/empty` path.
- Unsupported/legacy-server 404 makes exactly one request and performs no
  fallback to the old endpoint.

### Daemon termination

- Delayed exit blocks cleanup until the exit event.
- Already-exited child permits cleanup without another signal.
- SIGTERM returning false while still running skips cleanup.
- SIGTERM throwing while still running skips cleanup.
- Exit-confirmation timeout skips cleanup using a 10 ms injected test timeout.
- Terminal-started sessions remain excluded from automatic deletion.
- Non-deleted cleanup outcomes still preserve the successful matched-stop
  result.

## TDD evidence

Before production changes:

- Server focused test failed because the new `/empty` route returned 404.
- Client focused test failed because the request still used
  `?onlyIfEmpty=true`.
- Five daemon regressions failed because cleanup ran immediately after the
  signal attempt.

After production changes:

- `pnpm --filter happy-server-self-host exec vitest run sources/app/session/sessionDelete.test.ts`
  — 10/10 passed.
- `pnpm --filter @wangjs-jacky/paws exec vitest run src/api/api.deleteEmptySession.test.ts src/daemon/stopTrackedSession.test.ts`
  — API 7/7 passed; the first daemon green run exposed one old never-exiting
  fixture unrelated to its assertion. After marking that fixture already
  exited, `src/daemon/stopTrackedSession.test.ts` passed 10/10.

## Verification

- `pnpm --filter @wangjs-jacky/paws typecheck` — passed.
- `pnpm --filter happy-server-self-host typecheck` — passed.
- `pnpm --filter happy-server-self-host test` — 30 files, 173/173 tests passed.
- `pnpm --filter @wangjs-jacky/paws exec vitest run --project unit` — 109 files
  passed; 919/920 tests passed. The only failure was the prior-scope literal
  `version` subprocess exceeding its 30-second timeout under full parallel
  load, after the preceding aliases took 15.9 and 22.9 seconds.
- Isolated `src/index.version.test.ts` then passed 3/3 (11.6, 3.0, 2.5
  seconds), identifying load-sensitive timeout flakiness rather than a behavior
  failure. Its test-only margins were raised to 60/65 seconds as directed.
- Final isolated `src/index.version.test.ts` rerun passed 3/3 (2.9, 2.8, 2.6
  seconds). The full CLI suite was not redundantly rerun.
- `git diff --check` — passed.
- Root workspace status is clean and root `HEAD` equals `origin/main` at
  `08c6035c0f962ca88294a570d595d90e08244ee6`.
- Diff secret-pattern scan found no credentials.

Configured-server daemon integration tests were intentionally not run. No app
UI files, production data, or external server data were touched.

## Self-review

- Capability safety: an older server cannot match `/empty` to its legacy
  single-segment destructive route, and the client has no fallback.
- Deletion authority: the existing serializable transaction still owns the
  final ownership and empty-message checks, preventing a message/deletion race.
- Process race safety: the exit listener is attached before SIGTERM; exit state
  is checked before signaling, immediately after signaling, and at timeout.
- Failure safety: false/throw/timeout paths cannot invoke server cleanup, and no
  SIGKILL escalation was introduced.
- Scope: changes are limited to the endpoint boundary, daemon stop helper,
  focused tests, one test-timeout stabilization, and the architecture/report
  documents.

## Remaining concern

The full CLI unit sweep was not wholly green because of the one load-sensitive
version-test timeout described above. The failed behavior passed twice in
isolation, including after the timeout-margin change; no second full sweep was
run per direction.
