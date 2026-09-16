# Multi-Agent consultation POC

Approved scope: Mock market data, real remote Paws Agent sessions; text and images; public discussion timeline; each Agent's full execution details; one bounded cross-review and a final report. No trading, schedules, persistent autonomous employee, or new model API credentials.

## Architecture

An isolated `packages/paws-consultation` browser client reuses `@wangjs-jacky/paws-agent` from this workspace. LangGraph.js owns the finite workflow. It does not call model APIs: nodes send prompts to separate remote Paws sessions and await durable turn completion. All Agent execution and tools stay on the selected machine. The browser coordinates; closing it stops further coordination, not necessarily already-running remote work. This is a standalone POC, not a production App route or production deployment.

Browser account linking uses the SDK's existing QR flow. Credentials stay in memory, namespaced to the chosen server; they are never baked into static files, exported, logged, or copied from another application. An HTTPS page requires HTTPS relay transport (except local loopback development). No auto-approval or YOLO permissions. Permission requests visibly block with a link to the real Paws session, where the user handles them.

## Workflow

1. Validate text and/or 1–4 PNG/JPEG/WebP images, 10 MiB each; choose connected machine, existing working directory, and Agent engine (Codex default).
2. Create three independent researcher sessions. Each receives the same labeled synthetic market snapshot and input images, but a distinct scope: 30-minute background, 10-minute structure, 1-minute candidate signal. No 30-second evidence exists; never infer it.
3. Run these analyses concurrently via LangGraph nodes. Publish only completed public answers to the shared timeline; raw messages and tool records remain attached to their session.
4. Start the fourth, moderator session, give it the original input and the three reports, and ask for explicit cross-review questions.
5. Send that review and peers' reports back to the same three researchers concurrently for one revision each.
6. Moderator produces the final report using original evidence, independent findings and revisions. Preserve disagreements, uncertainty, missing data and invalidation conditions; do not require consensus or give executable trading orders.

## Correctness boundaries

- Durable `messages.watch` is authoritative. Subscribe before sending; correlate current localId and top-level turn ID. Streaming preview chunks never mean success.
- Ignore nested subagent completion, old turns, thinking text, and duplicate messages when deriving the public answer. Keep raw events available in the detail panel.
- Only a matching successful terminal turn with nonempty public text completes a node. Failed/cancelled turns, unsupported protocol, timeout and watch errors fail visibly; no synthetic fallback answers.
- At most one consultation at a time. Stop means cancel browser observation and prevent downstream work. Clearly warn that already accepted remote work may continue and provide direct session links.
- New-session results arriving after cancellation remain accounted for and visible; do not lose orphan session IDs.
- No automatic retries that could create duplicate remote turns. Retained run state is in memory; export a report/trace JSON without credentials. Do not claim crash recovery.
- Untrusted question, image names and Agent outputs use text nodes, never unsanitized HTML.

## Acceptance

C1: Pure text, pure image and mixed input validate correctly. C2: Three independent analyses overlap and moderator waits for all. C3: Every public statement opens its actual session trace. C4: Review, revisions and final report use real previous outputs. C5: Permission, cancellation, timeout, protocol and partial failure do not fabricate success. C6: Login and selected target cannot leak credentials to a different origin. C7: Build works in a browser without Node polyfills or model keys. C8: Automated protocol fixtures are labeled testing only; production has no mock Agent switch.

Test with unit/SDK boundary fixtures first, then Ego browser. A real remote round requires normal account linking by the user; missing login is a reported live-verification gap, never silently bypassed. No production deploy, npm publish or merge is included.

## Framework reference

LangGraph.js parallel workflow: https://docs.langchain.com/oss/javascript/langgraph/workflows-agents
The open-source graph runtime is reused; domain prompts, SDK turn adapter and UI are the integration glue.
