# Paws consultation lab

Standalone browser POC for a bounded consultation over fixed synthetic market data and real remote Paws Agent sessions. It is not a Happy/Paws production route and has no canned Agent mode.

## Run locally

From the repository root:

```bash
pnpm --filter @wangjs-jacky/paws-agent build
pnpm --filter @wangjs-jacky/paws-consultation build
pnpm --filter @wangjs-jacky/paws-consultation start
```

Open `http://127.0.0.1:4177`. Link an account through the displayed Paws QR flow, choose a connected machine and an existing directory, then submit text and/or up to four PNG/JPEG/WebP images. Credentials live only in page memory and are namespaced to the selected server.

## Deliberate limits

- The snapshot is labeled synthetic; all analysis turns use real remote Agent sessions.
- One engine selector applies to all roles. Four independent sessions do not imply four model providers.
- LangGraph coordinates three concurrent analyses, moderator review, three concurrent revisions, and final moderator synthesis. There is one bounded review cycle.
- One successful run creates four remote sessions and submits eight Agent turns, consuming the selected engine's normal quota. The sessions remain visible in Paws; this POC does not automatically archive them.
- Orchestration lasts only for this page. Closing it or pressing Stop prevents downstream browser work but does not prove already accepted remote execution was cancelled.
- Only an echoed submission plus a matching durable root `turn-end` can complete a role. Unknown/legacy message shapes wait until the deadline and never silently become success.
- Permission and input requests are never auto-approved. Open the real Paws session and handle them there.
- Direct session links require the same Paws account. Exports contain report/input metadata, not credentials.
- Cancelling a first link after QR authorization but before the client is ready can leave server-scoped credentials in page memory while Disconnect remains disabled. Retry Link against the same server, or reload the page to clear them; server-origin binding prevents reuse on another relay.
- No trading, schedules, persistent background employee, production deploy, model API key, or crash recovery is provided.

## Checks

```bash
pnpm --filter @wangjs-jacky/paws-consultation test
pnpm --filter @wangjs-jacky/paws-consultation typecheck
pnpm --filter @wangjs-jacky/paws-consultation build
```

The encrypted relay fixture is test-only and is never bundled into the production browser entry.
