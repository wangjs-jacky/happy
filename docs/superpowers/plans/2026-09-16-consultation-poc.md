# Multi-Agent Consultation POC Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** A usable standalone text/image consultation client with Mock market evidence and real remote Paws Agents.
**Architecture:** LangGraph coordinates parallel research, moderator review, parallel revisions and final synthesis. The existing browser-safe SDK handles linking, remote sessions, encrypted image input and durable messages.
**Tech Stack:** TypeScript, LangGraph.js (registry version 1.4.15 verified), Paws SDK workspace, esbuild, vanilla DOM, Vitest.
**Spec:** `docs/superpowers/specs/2026-09-16-consultation-poc-design.md`

## Global Constraints

- Work only in `/Users/jacky/jacky-github/happy--consultation-poc`; keep the root clean main.
- Mock market data, real Agent execution; no production mock response fallback.
- No trading, schedules, model API keys, auto-approval, YOLO, production deployment, npm publishing or changes to daemon configuration.
- Images: 1–4 PNG/JPEG/WebP, at most 10 MiB each; allow text alone and image alone.
- Credentials stay in memory and are bound to the chosen server; never export/log them.
- One active run; only matching durable root turn completion advances the workflow.
- Browser-only orchestration is not durable background execution; stop does not guarantee remote interruption.
- Paws session details retain raw trace and direct session links; renderer must not use untrusted innerHTML.

### Task 1: Runnable browser POC and tested remote turn integration

**Files:**
- Create `packages/paws-consultation/package.json`, `tsconfig.json`, `vitest.config.ts`, `index.html`, `scripts/build.mjs`, `README.md`.
- Create `src/types.ts`, `src/fixture.ts`, `src/protocol.ts`, `src/remoteAgent.ts`, `src/consultation.ts`, `src/connection.ts`, `src/main.ts`, `src/styles.css`.
- Tests `src/protocol.test.ts`, `src/remoteAgent.test.ts`, `src/consultation.test.ts`, `src/connection.test.ts`, `src/input.test.ts` (small helpers can live in `src/input.ts`).
- Modify only `pnpm-workspace.yaml` and `pnpm-lock.yaml` outside the new package.

**Interfaces:**
- `RoleId = 'trend' | 'structure' | 'micro' | 'moderator'`.
- `RemoteAgent` owns a session per role and durable cursors; `run(role, prompt, images, signal): Promise<string>`; emit typed session/trace/status/public-statement events to the UI. Keep SDK boundary injectable for tests.
- `runConsultation(input, runner, onEvent, signal)` invokes a real LangGraph with three parallel branches, review, three revision branches and synthesis. Reports contain actual outputs, not constants.
- `ConsultationInput` includes `question`, SDK image inputs and `machineId`, `directory`, `agent`; no credentials inside run/export records.
- UI uses `PawsAgentClient`, `BrowserCredentialProvider`, `startBrowserAccountLink` directly. QR rendering may use existing workspace qrcode dependency. Build bundles all static assets without external CDNs.

- [ ] Write failing behavior tests before implementation. Exact hand-checked test scenarios:
  ```ts
  // Different root turns and subagent ends must not complete this turn.
  const events = [
    {role:'agent',turn:'new',ev:{t:'turn-start'}},
    {role:'agent',turn:'old',ev:{t:'turn-end',status:'completed'}},
    {role:'agent',turn:'new',subagent:'child',ev:{t:'turn-end',status:'completed'}},
    {role:'agent',turn:'new',ev:{t:'text',text:'Evidence-based answer'}},
    {role:'agent',turn:'new',ev:{t:'turn-end',status:'completed'}},
  ];
  // Feed through real decoder/turn adapter using a fake SDK transport boundary.
  // Assert the run stays pending until the final event and resolves to the public text.
  ```
  Graph tests use deferred fake remote calls: all three initial calls must start before any resolves; moderator must not start before all three; revision prompts contain moderator text; final prompt contains revised text. Failing/cancelled branch prevents final report. Input validation tests empty, only text, only PNG, too many and oversize images. Connection test rejects mixed-content and changing server with existing credentials.
- [ ] Run failing tests (`pnpm --filter @wangjs-jacky/paws-consultation exec vitest run --maxWorkers=2`) and record actual failure evidence.
- [ ] Implement protocol adapter using current `content.type === 'session'` envelopes from CLI and existing legacy formats only when confidently supported. Gate on echoed submitted `localId` then a matching root turn; ensure unsupported protocol fails on deadline instead of assuming idle means finished. Keep all raw trace rows, deduplicate by durable seq. Deadline includes send/watch/spawn waits as appropriate; race abort with pending spawn while still recording late-created sessions. Do not emit `sessions.stop` as proof of remote cancellation.
- [ ] Implement graph using `StateGraph`, explicit parallel fanout/fanin and bounded one review cycle. Pass original synthetic data and user inputs to every relevant first turn; role prompts request concise evidence and uncertainty, never filesystem writes or transactions. Only publish completed public answers, maintain live progress and trace views.
- [ ] Implement connection and UI: server input, normal QR linking/cancel, machine picker, remote directory picker or explicit existing path, engine selector, image thumbnails/removal, question input, start/cancel, stage status, timeline, role detail dialog with raw trace + session link, final report and JSON/text export. Use sage/neutral Paws-like CSS variables, responsive mobile layout, accessible labels, actual error/status messages. Explicitly display real Agents / synthetic market data and the page-lifetime limitation. No canned-run button in production.
- [ ] Build with esbuild `platform:'browser'`, write only package `dist`; provide a loopback static start script and readme startup instructions. Prefer source workspace SDK after its build so image/watch features exist. Use pnpm only; do not rebuild linked global CLI or restart daemon.
- [ ] Run all package tests, typecheck, browser bundle build. Self-review diff and document actual checks, no invented live model results. Commit scoped files and report.

## Controller acceptance and delivery

- Independently review SDK protocol boundaries and new package diff.
- Use Ego exclusively for browser interaction. Report verified key-step frames with the current Happy capture session. Never publish credentials or private conversation artifacts.
- Inspect built login/input workflow and prove graph + adapter via fixtures. Request user account linking only if needed for real run; do not wait indefinitely.
- No production origin substitution: standalone local POC is not a deployed Paws feature. Any external static POC preview requires explicit permission before publishing the runnable client (unlike the earlier already-authorized Mock draft).
- Deliver commit/worktree, commands, verification results and the exact live-test gap. Do not claim POC live validation until real remote statements and final report have been observed.
