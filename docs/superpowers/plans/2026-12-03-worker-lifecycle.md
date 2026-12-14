# Worker lifecycle implementation plan (historical)

The [current operating guide](../../operations/worker-lifecycle.md) supersedes the original thresholds and provider scope.

**Goal:** Prevent idle Paws executors accumulating indefinitely while preserving messages, native history and running tasks.

**Architecture:** Cooperative worker retirement, a daemon event-driven wake listener and private local worker sockets. Automatic retirement requires a durable Codex thread and a connected wake listener. Retain unsupported legacy workers; process parentage, age and log silence alone do not authorize termination.

**Tech stack:** TypeScript, Node sockets/filesystem events, Socket.IO, Vitest; standalone Node maintenance command and launchd.

**Spec:** User-selected scheme 3 in this conversation. Defaults chosen by implementer: idle four hours, at most fifteen eligible idle workers, fallback every six hours with twenty-four-hour age protection.

## Constraints and review focus

- Root checkout stays clean main; develop only in this sibling worktree.
- Never retire active turns, pending inputs/approvals, delegated/application workers or unknown identities.
- Freeze input synchronously before the first retirement await; preserve the receive cursor. Messages crossing the retirement boundary must wake/replay once.
- Restart adoption validates process lifetime and a private worker socket, never PID alone.
- Missing/deleted session must stop its exact message retries; proxy 404 and other routes are not deletion proof.
- Preserve credentials/history before reclaiming homes; retained ordinary homes are intentional recovery data, not disposable cache.
- No browser or Cloudflare changes required for implementation. Do not introduce business-state polling.

## Tasks

- [x] Add tested idle state machine, private worker protocol and deadline timer.
- [x] Add tested daemon subscription/adoption, idle LRU and guarded retirement endpoint.
- [x] Add tested daemon wake listener with reconnect catch-up and frozen receive cursor.
- [x] Integrate Codex graceful idle retirement, signal cleanup and authoritative deletion exit.
- [x] Implement and test one-shot legacy audit/cooperative guard and reversible launchd installation.
- [x] Run CLI regressions, typecheck, build and initial independent review.
- [ ] Verify the combined local runtime and actual sleep/wake through Paws before retiring the fallback.

Initial scope intentionally auto-retires only Codex workers with verified durable native history. Claude/Antigravity and legacy workers remain protected until their own durable wake and shutdown contracts are demonstrated. This is a correctness boundary, not evidence that all resource growth is solved.

Validation evidence is recorded in the PR and private runtime receipts. Current-head CI, final combined-runtime review and real wake/exit acceptance remain separate gates. The latest combined review also protects cross-agent and continuation workers throughout their lifetime, because worker-local metadata does not prove the root conversation committed its switch.
