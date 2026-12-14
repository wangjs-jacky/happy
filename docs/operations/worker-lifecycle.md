# Cooperative worker sleep

An idle executor can release its Node, Codex app-server and MCP runtime without
archiving the Paws conversation. The daemon watches encrypted message events and
starts the same session/thread when another user message arrives. Existing
clients use this path without an app update.

The initial implementation covers ordinary daemon-started Codex workers with a
verified durable rollout and ordinary Antigravity ACP workers after a completed
turn, with native resume support and an owned local conversation database. ACP
resumes the same ID through session/resume. A missing ledger or a rejected resume
must not fall back to a new conversation. Active turns, queued input, approvals, attachments,
RPCs, subagents, application bindings and delegated tasks prevent retirement.
Cross-agent and continuation workers also remain protected for their lifetime:
their launch binding can still belong to an uncommitted conversation switch,
even after runtime preparation or a native turn completes. A target-local root
hint does not prove that the root conversation committed its active pointer.
Other providers, legacy workers and uncertain identities remain protected. This
does not impose a total machine-memory limit. Session file/tool RPCs require a
live executor; dormant sessions wake on user input.

Defaults are one idle hour and ten eligible idle workers. Optional daemon
settings are `HAPPY_WORKER_IDLE_LIMIT` and worker `HAPPY_WORKER_IDLE_MS`.
Timeout values must be integers between zero and 2,147,483,647 milliseconds;
unsupported values use the one-hour default instead of Node's 1ms overflow.
Zero disables the timeout only; the idle limit remains independent. Busy workers
do not count toward the idle limit. Each deadline is a single timer reset by real
activity; discovery and wake use filesystem/socket events.

Before exit, the worker freezes delivery, flushes output, commits a sleep token
and receive cursor, and obtains a daemon checkpoint acknowledgement. Input that
crosses this boundary remains in the relay. Resume consumes that frozen cursor,
rechecks the original token and account after credential preparation, and waits
for native readiness before announcing startup. A failed startup retains its
original input cursor without immediately retrying itself.

Valid sleeping checkpoints survive the ordinary fourteen-day startup-cache
expiry. The retirement acknowledgement follows a strict atomic persistence
write; a failed write retains the executor. A rollback interrupted by a network
outage retries only on a new connection/handoff event and unfreezes input after
the rollback acknowledgement.

The private `~/.happy/worker-lifecycle/` directory contains owner-only socket
records bound to PID, process start time, command digest and generation. A new
daemon adopts only verified live identities. Socket closure alone is not exit
proof, and no cleanup decision relies on PID or process parentage alone.

Authoritative missing-session responses stop that session's message retries and
gracefully close its executor. A generic route/proxy 404 is not deletion proof.
The retained outbox is not falsely acknowledged as delivered.

Managed Codex homes with `.paws-native-exit-unconfirmed` remain protected from
credential synchronization, history copying and deletion. They require explicit
reconciliation; a dead PID does not clear the marker. Ordinary retained session
homes can contain recovery credentials/history and are not disposable merely
because they are old.

The temporary six-hour guard and its conservative legacy-worker policy are
documented in [worker-resource-guard.md](worker-resource-guard.md). Retire that
fallback only after the native wake/exit flow is verified on the intended host.
