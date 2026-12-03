# Local orphan-worker guard

`packages/happy-cli/scripts/worker-resource-guard.mjs` is a bounded, single-run
macOS audit. It defaults to audit mode. `--apply` requests a cooperative retirement
from the local daemon; it never sends an OS signal, archives a conversation, deletes
history, removes a Codex home, restarts the daemon, or kills unknown descendants.

This is a fallback for orphaned workers. The native lifecycle owns ordinary idle
hibernation and send-time wake-up. A daemon inventory miss or `PPID=1` alone is not
evidence that a worker is safe to stop.

## Eligibility and handoff

Every gate must pass:

- The owned process is an orphaned, daemon-started Codex worker with its own process
  group and a verified start lifetime. It is at least 24 hours old.
- The current daemon inventory succeeds, and the worker is absent. The guard's
  ancestors, explicitly protected conversations, applications/personal agents,
  delegated tasks, archived sessions, and unknown identities remain protected.
- Exactly one persisted session matches the host PID and the log session identity.
  It has a native Codex thread ID. The log belongs to this process generation.
- The full captured log ends in an anchored completed turn followed by an idle
  message wait; its file has been quiet for at least 24 hours. Quoted tool output
  cannot supply lifecycle evidence. Ambiguous, missing, changed, or oversized logs
  stay protected.
- All descendants are known provider/MCP runtime processes. Every subtree lifetime
  and cumulative CPU counter is unchanged across two observations at least six
  hours apart. A first run records a baseline and does not reclaim without it.
- Immediately before the handoff, a fresh process table, daemon inventory, log,
  identity, and subtree check still match.

Even these audit checks do not prove that no input arrived in the intervening
instant. The final authority is the worker's atomic idle check. The guard sends
one `POST /worker-resource-retire` request:

```json
{
  "protocol": 1,
  "pid": 123,
  "sessionId": "example-session",
  "startedAt": "Mon Nov 30 12:00:00 2026",
  "commandDigest": "sha256-of-exact-ps-command",
  "quietSince": 1796000000000,
  "observedAt": 1796200000000
}
```

`startedAt` uses normalized `ps lstart`, `LC_ALL=C`, and `TZ=UTC`.
`quietSince` is a conservative last-log-write bound, not an invented absolute
timestamp for a time-only log entry. The daemon independently verifies the live
worker socket, process generation, ownership, and idle state.

Only `{ "protocol": 1, "pid": 123, "sessionId": "example-session", "accepted": true }`
counts as an accepted retirement request. It does not prove process exit or memory
recovery. Unsupported legacy workers, an old daemon, busy/queued/approval states,
changed evidence, and timeouts are preserved. There is no signal fallback.

## Local installation

Review the plan without changing launchd:

```bash
node packages/happy-cli/scripts/worker-resource-guard-install.mjs
```

Install and activate within the current task's authorization, protecting its actual
conversation ID:

```bash
node packages/happy-cli/scripts/worker-resource-guard-install.mjs \
  --install --activate --protect-session '<actual-session-id>'
```

The installer copies the standalone script into the internal home directory at
`~/.local/share/paws-worker-resource-guard/worker-resource-guard.mjs`, verifies its
SHA-256, and creates
`~/Library/LaunchAgents/build.paws.worker-resource-guard.plist`. It pins the current
Node executable and passes literal argument entries, including paths containing
spaces. The task runs once at load, then every six hours (`StartInterval=21600`).
It does not use a shell or `KeepAlive`. This is an explicitly authorized local
launchd schedule; it does not implement a Cloudflare polling service.

The background runtime and guard state must remain accessible on internal storage.
An external-volume target is rejected before directory creation. Activation errors
are reported as failures; an existing launchd label is not silently replaced or
stopped. After an upgrade, verify the installed script hash and the actual launchd
entry independently.

The guard keeps a bounded observation and only `last-report.json` plus
`previous-report.json` in `~/.happy/worker-resource-guard/`. It does not persist raw
process commands, session encryption keys, API credentials, or full logs. Log scans
have a shared 64 MiB budget per run, 64 KiB line limits, and captured file extents.
Insufficient evidence preserves the worker.

Run once in audit mode:

```bash
node ~/.local/share/paws-worker-resource-guard/worker-resource-guard.mjs
```

Audit mode writes only local observations/reports. It does not request retirement.
Inspect a registered job with a single `launchctl print` action; do not infer
business success merely from a loaded plist or a successful installer exit.

## Validation and retirement

```bash
node --test packages/happy-cli/scripts/worker-resource-guard.test.mjs \
  packages/happy-cli/scripts/worker-resource-guard-install.test.mjs
```

The fallback should be retired only after the native lifecycle is actually active
on the intended execution environment and its wake/exit flow has been verified.
Stopping this one job uses `launchctl bootout gui/$(id -u)/build.paws.worker-resource-guard`;
remove only its own plist/runtime after confirming that shutdown. Do not use this
as permission to clean unrelated processes, homes, logs, releases, or history.
