# Consultation POC acceptance record

Scope: synthetic market evidence, real Paws SDK and LangGraph integration, four remote Agent sessions. This record distinguishes encrypted test-relay verification from actual model execution.

## Verified before browser acceptance

- The existing SDK's focused message/image tests passed (13 tests).
- `node --test packages/paws-consultation/test/acceptance-fixture.test.mjs` passed: browser account-link protocol, encrypted SDK messages and image inputs, four independent session IDs, durable root completion.
- `src/sdkBoundary.test.ts` passed both integrated cases: four sessions/eight turns with shared image evidence, cross-review and revision context; failed root turn prevents moderator/report success.
- Production bundle imports the real SDK and `@langchain/langgraph/web`. The encrypted relay fixture is test-only; production has no canned response mode.

## Browser acceptance

Ego task space 65, isolated target `08A842575CD0CF611BB5D849527BB2E0`. Browser fixture identity explicitly says `TEST FIXTURE · not a real machine`; fixture answers explicitly say they are not a real model.

- First browser run exposed an entrypoint initialization-order error: `renderProgress()` ran before its stage list was initialized, so starting the consultation failed before creating any session. Fixed in `f537f62e`; the added shipped-HTML/jsdom startup regression passes, as does the subsequent real-browser rerun.
- Cross-origin browser path: production static bundle at `http://127.0.0.1:4177/` connected through normal SDK QR flow to the ephemeral encrypted fixture at `http://127.0.0.1:50054/`. This exercises browser CORS and real SDK transport, not a mocked UI function.
- Mixed text/image run: four independent session IDs, eight completed public statements and a final report. The relay recorded eight encrypted image uploads (11,855,944 encrypted bytes). No captured window errors or unhandled rejections.
- Agent detail: opening the 30-minute role showed 12 durable rows including root completion, and the direct link matched its actual fixture session ID.
- JSON download: browser saved a 50,424-character export with `report` and `runs`; the parsed final output matched the completed run. Recursive checks found no `token`, `secret`, `secretKey`, `contentKeyPair`, or `credentials` fields.
- Image-only run: completed another eight statements and report at 390 × 844. No horizontal document overflow or captured JavaScript errors. Desktop 1440 × 1000 also had no horizontal overflow.
- Stop: connection, server, target and input controls were disabled while running. Stop prevented a moderator session/final report, retained three created role session links, and explicitly warned that remote work may continue. The third run remained stopped even though the test relay finished its already-accepted turns.
- Verified timeline, trace dialog, mobile report and stopped state screenshots were reported to the Happy Skills entry, labeled as test-relay verification rather than live model output.
- Review fixes in `be9ff289`: account re-link/Disconnect/Start transitions are serialized and stale completions discarded; file count/type/size are checked before reading bytes. Covering DOM/helper tests passed, followed by a fresh 34/34 package run, typecheck and browser build.
- Post-fix browser rerun: during QR linking Start/Disconnect/target controls stayed disabled; cancelling restored the unlinked state without enabling Start; retry connected successfully. A pure-text consultation then completed eight statements and a report with no captured JavaScript errors. Text-only, image-only and mixed input paths have all been exercised in the actual browser against the test relay.
- The late-cancellation edge during old-client disposal was fixed in `ec42168f` and approved by scoped re-review. The deferred-disposal regression, 35/35 full tests, typecheck and build passed. A final real-browser connection → re-link → disconnect check also passed; the page was reset to the canonical real relay with no linked account, and that final verified entry state was reported to Happy.

## Live acceptance boundary

The canonical relay is reachable from the actual browser with normal TLS/CORS and correctly rejects unauthenticated machine requests (HTTP 401). No account credentials were extracted from another application. A real remote Agent round has **not** been observed: normal user QR account linking is required first. Passing fixture tests does not satisfy live-model acceptance.

## Final review

Whole-branch review approved the scoped POC code with no Critical or Important findings. The final bounded wave (`5f72540f`) fixes the Chinese document language and mobile report heading layout; scoped re-review found no new breakage. Controller verification on that source passed all 35 tests and typecheck; browser build also passed.

One nonblocking, source-inferred recovery edge remains documented in the README: if the first link is cancelled after QR authorization but before the client becomes ready, credentials may remain only in memory while Disconnect is unavailable. Retry the same server, or reload to clear memory before changing servers. This was not reproduced in the browser; origin binding prevents cross-server reuse. For the POC, this recovery path is retained instead of expanding authentication behavior. Its cost is a retry or a refresh/re-entry of unsaved input.

No production deployment, external preview publication, daemon reconfiguration, remote trading action, merge, or push was performed.
