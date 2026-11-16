# Baseline — pre-pivot state

**Tag:** `baseline/pre-pivot-2026-10-30`
**Captured:** 2026-10-30
**Purpose:** an immutable reference point for the build as it stands before the business plan changes the product. Every "what changed since?" question resolves to this tag.

---

## 1. Versions

**Updated after the baseline deploy on 2026-10-31.** The tag still points at the pre-deploy commit; this section tracks current reality.

| | Value | Source |
| --- | --- | --- |
| Tagged commit (pre-deploy snapshot) | `git rev-parse baseline/pre-pivot-2026-10-30` | git |
| App version (deployed) | **5.162.0** | `forge deploy` output, `forge install list` |
| Development last deployed | 2026-11-16T10:05Z (scopes unchanged unless stated) | `forge deploy list` |
| Installation | upgraded to major 5 | `forge install --upgrade` |
| SDK hash (deployed) | `df20c9076d26` | served `ETag`, `src/lib/version.js` |
| SDK hash (tree) | `86da66a835c1` | `src/lib/version.js` |
| Bookmarklet bundle (tree) | 362,911 bytes (`dist/bookmarklet/jiratack.js`) | `npm run build` (byte-identical across rebuilds; `SDK_VERSION` is its SHA-256 prefix) |
| Bookmarklet URL length | ~3,500 chars with a 64-char token | `buildBookmarklet()` |
| Runtime | `nodejs24.x`, JavaScript only | `manifest.yml` |
| Scopes (deployed) | `storage:app`, `read:jira-work`, `write:jira-work`, `read:jira-user` | `forge version details` |

**Staging and production environments** also exist and were last deployed on 2026-10-24T15:07Z — older than development and not part of the active loop. Decide whether they are kept, refreshed, or removed; they are not a valid demo target today.

## 2. Deployed vs tree

**Deployed 2026-11-16.** Development runs the current tree as app **5.162.0**, SDK `df20c9076d26`, four scopes. No `forge install --upgrade` was needed: scopes were unchanged since 5.0.0.

| Change | Commits | Status |
| --- | --- | --- |
| Dropped `manage:jira-project` + `manage:jira-configuration` | `cf685a7` | **Deployed** — scopes confirmed as four |
| CSP failure card in the bootstrap | `027d590` | **Deployed** |
| Epic panel canvas-wide totals | `2c960de` | **Deployed** |
| Page identity (D23): normaliser, canonical storage, match modes | `6b50692`, `4733b9f`, `76d3d90` | **Deployed** |
| Docs rewrite | `2c06aa9` … `201bc2f` | No runtime effect |
| Pairings (S2 refactor) and the two-phase installer with 72h invites (S4/B1) | `82c18e8`, `792f0db`, `62966f6` | **Deployed** 2026-11-02 — server-side harness checks pass; manual cases in `docs/TEST-SCRIPT-S2-S4.md` still pending |
| Admin token inventory + revoke; malformed-token hardening | `5fbad06` | **Deployed** 2026-11-02 — unblocks TEST_PLAN Case 6 |
| KVS query pagination (token list + pairing index) | `376935b` | **Deployed** 2026-11-02 — the token list previously failed at 1,000 rows |
| Guest invitations: named reviewers, sponsor, deactivate/regenerate/revoke, pairings until revoked | `993f478` | **Deployed** 2026-11-02 — SDK changed to `b975e80725d7`; guest bookmarks must be re-dragged |
| Guest identity prefill, sponsor default/contact, mailto link | `f4fd5e3` | **Deployed** 2026-11-02 — SDK `b975e80725d7`; re-drag guest bookmarks |
| Admin list payload fix, bound-email display, sponsor backfill | `3efc160` | **Deployed** 2026-11-02 — SDK `b975e80725d7` |
| Session schema version; pre-identity invitation warning | `3942417` | **Deployed** 2026-11-02 — SDK `b975e80725d7` |
| Session cache keyed by invitation token; auth tests | `401c2b1` | **Deployed** 2026-11-02 — SDK `b975e80725d7` |
| Out-of-date bookmarklet notice with refresh link | `18daf6d` | **Deployed** 2026-11-02 — SDK `b975e80725d7`; last manual re-drag |
| KVS paginated query uses WhereConditions | `a1735bd` | **Deployed** 2026-11-02 — fixes the admin invitations list |
| Popover capture, selection pill, carried defaults (D36) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.37.0 — SDK `ed48471c681f` |
| Immediate composer, grouped UI, New Pin, tab-only recording (D36/D37) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.38.0 — SDK `734f61050568` |
| Standalone text-change card, wrapping pair, larger centered toggle, wording (D35/D36) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.39.0 — SDK `b236dedb171c` |
| Pill waits for mouse release and survives native selection collapse (D36) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.41.0 — SDK `c3cd88869218` |
| Screenshot off the typing path; pill captures the selection during drag (D36) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.42.0 — SDK `36d292155846` |
| Status rule replaces retirement; View All / Filter By Status; New Pin defers to the selection; capture only on Add (D38) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.43.0 — SDK `157010554ac8`; harness 138/138 |
| Extension self-enrollment: toolbar click connects/repairs from a live overlay; options page demoted; sharper exchange errors (D39) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.44.0 — SDK `71a0f4a09673`; harness 141/141 |
| Pin drag feedback: fast grab arms, ghost stays under the cursor, dragged pin keeps its presence and changes colour (D33 amendments) | working tree (uncommitted) | **Deployed** 2026-11-03 as 5.45.0 — SDK `40406e3d5ede`; harness 145/145 |
| Per-reviewer status checklist; card selection centres the pin; cross-URL overlay carry (D40, host permissions); viewport presets on maximised windows | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.46.0 — SDK `a2f3d8630170`; harness 153/153 |
| Canvas auxiliary text fields: description or mapped Jira field with a per-ticket Create-screen check and fallback (D41) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.47.0 — SDK `a2f3d8630170`; unit 26, harness 153/153 |
| Project text-field catalogue + per-canvas pre-fills (create modal accordion, editable via row action), per-ticket Create-screen check with description fallback (D41 revised) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.48.0 — SDK `a2f3d8630170`; unit 26, harness 153/153 |
| Field catalogue picker switched to checkboxes (UI Kit multi-Select would not open); creatable projects included in the canvas project list; save feedback | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.49.0 — SDK `a2f3d8630170`; lint clean |
| Stable canvas keys + registry, rename, `pin.canvasId`; dashboard split into Install/Canvases, inline create, cards/list toggle, canvas page (Pages/Fields/Access); installation-level field catalogue (D42) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.50.0 — SDK `a2f3d8630170`; unit 26, harness 153/153 |
| Pre-fill cleanup: catalogue only on the admin page, per-project picker removed, `projectKey` dropped from the canvas record, create-canvas accordion, Fields action on cards/list | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.52.0 — SDK `a2f3d8630170`; unit 26, harness 153/153 |
| Install cards (4 actions), guest extension page with connected dot, 90-day guest links, folders rail, bookmark scope drawer, launcher filter + name/key (D43) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.53.0 — SDK `02f0865f9265`; unit 26, harness 153/153 |
| Scale + polish: per-user aggregate cache and server-side search/pagination, capture-time canvas thumbnails, friendly session-expiry message, replace-connection confirmation, configurable store URLs, invite page self-enrollment, zero-click enrollment hook, enterprise distribution doc, wording (D43 follow-up) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.54.0 — SDK `4dbdd732c1c0`; unit 26, harness 153/153 |
| Local canvas previews (no third-party image service), launcher current names, Clear preview, inline text-preview preference, build stamps, issue-type default fallback, element-path inline preview, own-UI exclusion, pin hover label/title removed, card accordion (5.55–5.71) | working tree (uncommitted) | **Deployed** 2026-11-04 up to 5.71.0 |
| Canvas previews stored on the canvas record (Clear cannot miss); bare-host target URLs honoured and invalid schemes rejected (unit-tested); dashboard external links use `router.open` (5.72.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.72.0 — SDK `58044686e6ab`; unit 27, harness 166/166 |
| Restored `canvasKeyFromPayload` (delete/archive/clear/folder/rename were throwing); URL-shaped canvas name supplies the target when the URL field is blank (5.73.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.73.0 — SDK `58044686e6ab`; unit 27, harness 166/166 |
| Extension API transport through the isolated bridge so page `connect-src` CSP cannot block it; background relays only to the configured `apiUrl` (5.74.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.74.0 — SDK `7a6698c53dfd`; unit 27, harness 166/166 |
| Preview pipeline hardening: aggregate groups by the record key that holds the preview; tab capture falls back to an in-page render; canvas page reports whether a preview is stored (5.75.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.75.0 — SDK `864f8cb2f7db`; unit 27, harness 166/166 |
| Preview state shown under the canvas title and at the top of the Fields tab, with one-click Clear (5.76.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.76.0 — SDK `864f8cb2f7db`; unit 27, harness 166/166 |
| Preview capture fallbacks: ticket screenshot used when the page capture yields nothing, encoding steps down until it fits, key-shaped canvas ids resolve to their record, failure reason stored as `thumbnailNote` (5.77.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.77.0 — SDK `1deef13a76c3`; unit 27, harness 166/166 |
| Clear preview updates the status line immediately instead of waiting for a refresh (5.78.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.78.0 — SDK `1deef13a76c3`; unit 27, harness 166/166 |
| Launcher lists each canvas once: tickets without `pin.canvasId` resolve by name against the records when the name index is missing (unit-tested), entries merge by label, `ensureCanvasRecord` reuses a record already at the derived key instead of overwriting it (5.79.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.79.0 — SDK `1deef13a76c3`; unit 28, harness 166/166 |
| Card preview shows the full page width: the card clips the bottom of the image instead of `object-fit: cover` cropping the sides, and the capture always scrolls to the top-left and renders at the exact viewport width (no offset) (5.80.0) | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.80.0 — SDK `86da66a835c1`; unit 28, harness 166/166 |
| Card previews have one generation: a pre-5.72 `canvasThumb:` key is adopted onto the canvas record and deleted; resolver/webtrigger tests (28) with in-memory Forge stubs; the deployment ledger is written and checked by a script | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.81.0 |
| One canvas identity resolver used by every surface (key, name index, deterministic key, optional scan); labels and keys separated in metadata; read-only registry health report on the admin page — architecture-review items 1 and 3 | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.82.0 |
| A lost `canvasName:` row is repaired on use (no scan per 15 s poll); card previews cached under a stamp so a warm dashboard read no longer scans every record — architecture-review items 2 and 4 | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.83.0 |
| Launcher serves its canvas list from a stamped registry snapshot instead of rebuilding up to 140 KVS queries per open; invalidated by any record write — architecture-review item 6 | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.84.0 |
| Session-exchange tests (canvas, user and guest tokens, revocation, expiry, malformed); four unreferenced exports removed — architecture-review items 8 (partial) and 10 | working tree (uncommitted) | **Deployed** 2026-11-04 as 5.85.0 |
| Registry report names both records behind a duplicate label (with ticket counts) and lists unindexed names; `repairCanvasIndex` restores missing name-index rows idempotently without touching tickets | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.86.0 |
| Name-index keys are KVS-safe (slug + digest, `{ name, canvasKey }`); raw names containing `+` could never be keyed and failed silently, which is why canvases were unindexed; legacy rows still read | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.87.0 |
| Duplicate ticket counts follow the resolved canvas key; `deleteStrayCanvasRecord` removes a duplicate record by key, refusing when tickets resolve to it or the label is unique | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.88.0 |
| Tests for the chunked upload path, multipart attachments and pin moves (guards, guest comment branch, failed-attachment behaviour) — 73 resolver tests | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.89.0 |
| Preview capture no longer hides the reviewer's UI: in-page renders omit JiraTack chrome, tab captures restore before cropping, and a render past 2.5 s falls back to the ticket screenshot; harness asserts the sidebar is never hidden | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.90.0 |
| Capture never hides the sidebar: tab captures keep it on screen and crop/mask it out (only the pin layer hides for the instant of the capture), removing the flash on Add to ticket and save; fixed the unimported `thumbnailFromDataUrl` fallback and a lost card encoder | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.91.0 |
| Optimistic save (D44): Create closes the form and the pin shows a pending card while uploads run concurrently and the Jira create completes; failure checks whether the ticket landed and otherwise reopens the form with the full draft; preview capture moved into the background save | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.92.0 |
| Sidebar lists tickets newest first (client-side sort, undated last), including within each URL group | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.93.0 |
| Extension sign-in (D46): Connect this browser mints a one-time code in the resolver, a Jira-origin relay hands it to the extension, and the background exchanges it for a 90-day credential; onInstalled injects the relay into tabs opened before install; install card marks the unpacked fallback as temporary. | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.94.0 |
| Guest codes (D46 Flow 2): generateGuestToken mints a short typed code (JT-XXXX-XXXX), stores only its SHA-256 under guestCodeHashes, and the installer link carries ?code=; the page exchanges it for the composite invite token; guests get a stable guestId claim; revocation deletes the hash. | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.95.0 |
| Guest code fix (D46 Flow 2/4): exchangeGuestCode also returns the bare invite token so the installer page composes it with its own device id exactly once; added install-page coverage for the code form. | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.96.0 |
| Usage meter (D47): exchangeToken and exchangeLoginCode record one row per distinct identity (user or guest) with a heartbeat; dashboardAggregate returns counts inside a 20-minute window and admins see them under the title. Measurement only, no cap. | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.97.0 |
| Person-level guest identity (D48): the usage meter keys guests by bindingId so one person counts once, and the invites list gains Revoke guest, which ends every invitation for the same reviewer binding and deletes their typed codes; New link now issues a ?code= URL. | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.98.0 |
| Guest invitations as one card per reviewer (D48): invites grouped by email, active first, revoked collapsed behind a toggle, person-level pins in the header, and Revoke all invites shown only when more than one invite is live. | working tree (uncommitted) | **Deployed** 2026-11-05 as 5.99.0 |
| Quiet pin-placement warning: the 'pin is absolute' console.warn now fires once per pin per placement mode instead of on every render (it repeated on each 15-second poll). | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.100.0 |
| QA pack gating (D51): installationConfig.qaPackEnabled is surfaced as the qaAvailable claim on every credential exchange, defaulting off; clients hide the QA UI without it and the server will re-check every QA write. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.101.0 |
| QA shell (D51): the session carries qaAvailable (false for guests), the extension passes a per-browser qaTools preference into the overlay, and the SDK renders a QA launcher whose panel lists every tool as 'Not run' until one is started. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.102.0 |
| QA pack admin toggle (D51): the admin page can switch qaPackEnabled on or off for the installation, so the gate can be exercised without editing storage by hand. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.103.0 |
| QA gate diagnostic: one console line, logged only when the gate changes, naming availability, per-browser preference and guest status so a missing launcher can be traced instead of guessed. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.105.0 |
| QA tool 12 (D51): per-tool run states plus passive network capture — buffered resource entries, responseStatus failures, and unreadable cross-origin responses counted as unknown rather than passed or failed. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.106.0 |
| QA findings raise as pins: each network finding has a Raise action that opens the normal ticket form pre-filled with the tool, status and URL, pinning at the viewport centre because the finding has no element. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.107.0 |
| QA tool 7 (D51): missing assets — images, media and stylesheets that already failed to load, with 'still loading' deliberately excluded so lazy images are not false positives. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.108.0 |
| QA tool 6 at depth 0 (D51): the page's anchors are collected in the SDK, probed by the service worker (HEAD, GET fallback with the body cancelled, concurrency 5, 5s timeout) and classified; 401/403 report unverified rather than broken. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.109.0 |
| Link checker recursion (D51): same-site pages are fetched to depth 2 (page cap 20) and parsed in the offscreen document (Firefox parses inline), so links found on linked pages are checked too; cross-site links are checked but never followed. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.110.0 |
| QA tool 15 (D51): page hygiene — duplicate ids, skipped heading levels, deprecated tags, inline handlers, javascript: links, unlabelled fields and broken in-page anchors, each naming its element. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.111.0 |
| QA tool 14 v1 (D51): style guide — compares rendered colours, font families and type sizes against the design tokens the page declares on :root, groups findings by value and reports 'No tokens declared' rather than passing silently. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.112.0 |
| QA tools 3, 8 and 14 v2 (D51): readability (Flesch/Fog), accessibility via axe-core injected into the isolated world, and a per-canvas style guide stored on the canvas record and edited from the Fields tab. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.113.0 |
| QA tools 2 and 13 (D51): common grammar rules (repeated words, could of, a/an, their is, spacing) and large-asset identification using resource timing plus header probes; capture context now appears as one line in the ticket description. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.114.0 |
| QA tool 4 (D51): diff check — the selection is compared word-by-word with pasted text, with removed and added phrases merged so the panel reads as phrases rather than single words. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.115.0 |
| QA tool 1 (D51): spelling from its own injected bundle (nspell + vendored dictionary-en, 551 KB), parsed once per tab; the SDK only extracts text and the bridge carries the result. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.116.0 |
| QA tool 5 (D51): copy doc review — pasted reference document aligned to page paragraphs by word overlap, unmatched blocks reported instead of diffed against unrelated copy; the panel gains a text input for tools that need one. | working tree (uncommitted) | **Deployed** 2026-11-06 as 5.117.0 |
| QA tranche 1: reviewer decisions (Q7) stored per account, synced across that reviewer's browsers and never shared; new qaGetDecisions/qaSaveDecisions actions with the pack gate and guest refusal; UPGRADE_REQUIRED registered. Fixes getStyleGuide importing canAccessCanvas from the wrong module. | working tree (uncommitted) | **Deployed** 2026-11-09 as 5.118.0 |
| QA tranche 2a: panel shell — one table-driven renderer in place of thirteen branches, alphabetical tools, resizable width (480 default, 320-720, remembered), run states with elapsed time and cancel, severity filters, and a timestamp/page line on every result. | working tree (uncommitted) | **Deployed** 2026-11-09 as 5.119.0 |
| QA tranche 2b (part 1): Keep/Stet triage per finding with a review queue (K/S), synced per reviewer and surviving re-runs; triage requires an open canvas. Fixes every scan excluding JiraTack's own overlay/sidebar, which had made the link checker report JiraTack's own links. | working tree (uncommitted) | **Deployed** 2026-11-09 as 5.120.0 |
| QA tranche 2b (part 2): rule mute (M, per reviewer, undoable) and the shared canvas ignore list with Q17 promotion after two stets; ignored terms are filtered from later scans and counted. New qaGetIgnore/qaSetIgnore actions. | working tree (uncommitted) | **Deployed** 2026-11-09 as 5.121.0 |
| QA tranche 2c: raise the kept set as one master Task per canvas+page with a Sub-task per tool; server-built bodies, qa metadata block, qa-* labels, project picker, per-subtask failure reporting, and a flat-task degrade when the project has no subtask type. | working tree (uncommitted) | **Deployed** 2026-11-09 as 5.122.0 |
| QA tool 1: spelling selection mode, sentence-based finding identity (word + sentence, so a reworded sentence re-flags and a stet survives edits elsewhere), and evidence {word, suggestions, sentence} for the subtask body. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.123.0 |
| QA tool 2: grammar selection mode, sentence-based identity and evidence through the shared qaText extractor (also now used by spelling), so the two text tools cannot disagree about what a selection or a block is. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.124.0 |
| QA tool 3: readability selection mode, identity on (block, opening sentence), and evidence carrying grade, ease and the worst sentence so the ticket quotes prose. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.125.0 |
| QA tool 4 (diff check): the window.prompt is gone. A comparison is an input, not a run — a live-selection target chip (selectionchange + cloned Range + anchor), a shared in-panel reference textarea, and a '+' that accumulates comparisons so Run diffs all of them into one result set and one Diff subtask. Sentence-level comparison with fuzzy alignment, case-sensitive with a separate casing rule, identity on (sentence, expected sentence), and rows showing current vs proposed with the changed words marked. 'View on page' previews the difference under the review cursor. The subtask lists kept differences only and states the reference was reviewer-supplied. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.129.0 |
| Fix: a tool's expanded area (results rows, filters, decision line, on-page toggle) was never visible — an inline display:none outranked the hidden attribute, so only DOM-presence assertions passed. Remove it, assert visibility in the harness, move the tool input control inside the expanded area, raise the panel to calc(100vh-100px), and enlarge the reference textarea. Clicking a finding row no longer collapses the tool. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.130.0 |
| QA panel chrome and labels: the panel widens to 90vw with a Wide/Restore button, collapses to a corner launcher carrying the count of findings to add, and keeps an on-page preview running when it closes (turning a preview on collapses it). Triage reads Add to ticket / Leave as is and the group action reads Add N findings to Jira; stored states stay kept/stet. A decision that fails to save now shows the reason instead of a bare 'not saved'. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.131.0 |
| QA tool 4 merged with tool 5 into Copy diff: one reference document aligned to the page (or to a selection) by section overlap, then sentence by sentence, rendered side by side and grouped by document section. A comparison may target the whole page, several comparisons still accumulate into one subtask, and the ticket groups kept differences by section. Removes the separate copy doc review tool (tool list 13 -> 12 in the panel). Fixes the whole-page comparison throwing inside applyResult and leaving the decision line unrendered. | working tree (uncommitted) | **Deployed** 2026-11-10 as 5.132.0 |
| Copy diff: leaving a difference as is clears it from the page instead of leaving its redline in place, and a re-enabled preview skips left-as-is rows. The one-off per-finding action is now Create ticket so a row no longer shows two buttons labelled Add to ticket. | working tree (uncommitted) | **Deployed** 2026-11-11 as 5.133.0 |
| Fix: the qaAvailable claim was never minted into the session JWT (only returned in the exchange response), so the QA panel appeared while every decision save, ignore-list write and group raise was refused with UPGRADE_REQUIRED. Mint it in all three exchange branches and the resolver session, keep guests false, and bump the client session schema so cached sessions re-exchange. Unit tests now decode the JWT; the harness cannot, because its stub does not verify claims. | working tree (uncommitted) | **Deployed** 2026-11-11 as 5.134.0 |
| Copy diff on-page view shows every difference at once, word by word, instead of only the row under the cursor — a paragraph with three changed sentences now shows all three. Several changes in one text node are applied in a single pass, because splitting it per change invalidated the second range. Leaving a difference as is removes just its marks. Filter chips read All (n) / Warnings (n) / To add (n) behind a Filter label, and a single-section document no longer repeats its opening line above every row. | working tree (uncommitted) | **Deployed** 2026-11-11 as 5.135.0 |
| Copy diff preview correctness: the 'N of M could not be shown' note counted rebuilt text nodes instead of changes, so one node holding three changes reported two missing. Count rendered changes. Rows whose anchor is missing or stale now keep their sentence and fall back to searching the page, instead of being dropped from the preview. | working tree (uncommitted) | **Deployed** 2026-11-11 as 5.136.0 |
| Copy diff: scan every paragraph on the page instead of the first sixty. A long marketing page compared the reference against the paragraphs at the top and reported the real match as 'not in the reference'. Section matching now scores how much of the reference appears in the block (recall) rather than a max()-denominator similarity that penalises long paragraphs, and a truncated scan says so. Harness fixture puts its matching paragraph at block 76. | working tree (uncommitted) | **Deployed** 2026-11-11 as 5.137.0 |
| QA ticketing reworked: one epic per canvas, one task per work item (a comparison for copy diff, a tool run otherwise), no sub-tasks. Raising again updates the same ticket — the panel sends back the key it was given, the server accepts it only when it is registered to that canvas and page, the previous body is archived as a comment, and an unchanged raise writes nothing. A work item emptied of kept findings gets a comment and keeps its status. Summaries carry page + tool with no count; counts live in the body. Ticket keys are links on the tool row (and per comparison) and the epic key is in the footer; after a reload the panel offers this page's tickets newest-first so a re-added comparison can attach. New qaGetTickets read action and qaTickets store. | working tree (uncommitted) | **Deployed** 2026-11-11 as 5.138.0 |
| Explain the project list in the raise dialog: it is a snapshot minted when the browser connected, so a Jira space created afterwards is absent until the reviewer reconnects (dashboard: Connect this browser) or pastes a fresh canvas link. A webtrigger cannot re-derive it, because it has no user identity. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.139.0 |
| Project picker is live: the extension reads the user's create-capable projects from Jira with their own session (project/search?action=create through the isolated-world bridge), so a space created after the connection appears with no user action. The server authorises a project by checking CREATE_ISSUES for the account (/permissions/check) and treats the token snapshot as a fast path; a view token is still held to its snapshot. Session schema 7. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.140.0 |
| Spelling is rebuilt on the round model: a container (epic or project) is chosen in the panel header and stored on the canvas; one click adds a finding to the page's spelling ticket and a second removes it; the first click creates it and inherits the epic's assignee; the last removal rewrites the body to 'No spelling suggestions at this time'. Every finding is marked and numbered on the page, hidden blocks are skipped and counted, rows show placement and sentence instead of CSS selectors, the filter is boxed and the open tool tinted. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.141.0 |
| The assignee field is a live picker: typing asks Jira for the project's assignable users and the name you click is saved (searchUsers answered { users }, which the panel was treating as an array, so every lookup failed). The container stores the chosen display name beside the account id, so the header says 'assigned to ...' and a joined epic's assignee is shown. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.142.0 |
| Spelling rows carry the same number as their mark on the page, assigned once per run so filtering never renumbers; the marks follow the filter. The assignee dropdown floats over the rows with avatars. A site-wide spelling dictionary: add a word from a finding (row menu) and it stops being flagged on every page and canvas; removable from the tool's Words list. Ignoring or dictionary-ing a finding that is on the ticket takes it off the ticket. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.143.0 |
| One right-hand workspace (D53): the QA tools dock to the right edge and replace the ticket sidebar while open; Tickets closes them and the sidebar returns; the floating panel is gone; the grip widens towards the page. Clicking a spelling finding reviews it in place: the dock footer shows the number, word, sentence and position with Add to ticket, Ignore word, prev/next and Done, and A/I/arrows/Esc work with the tooltip on the tool name. The mark under review is drawn strongest. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.144.0 |
| The QA/Tickets switch lives at the top of both dock views at the same height, and the floating launcher is gone. The Create/join epic form folds after Save and whenever the workspace opens. The Review on page control is a single toggle (it was appending a copy on every render) and the review bar no longer collapses the dock. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.145.0 |
| A site-dictionary entry is attributed and auditable: it stores who added it and when; the run reports 'N skipped by the site dictionary' with a show control that lists the words, who added them and a Remove that brings the finding back; audited words are marked grey (never red) and only while auditing; the ticket records 'Skipped by the site dictionary: ...'. Suppressed findings are retained in the result instead of being discarded. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.146.0 |
| Spelling marks survive a page re-render: when the stored node path no longer resolves, the mark is found from the sentence and then the word inside it, so findings are no longer lost from the page (the 'N of M could not be marked' note). Canvas-ignored terms appear in the same audit as dictionary words and can be un-ignored there. The hidden-block count stops shouting when a page has thousands of hidden nodes. | working tree (uncommitted) | **Deployed** 2026-11-12 as 5.147.0 |
| The container form asks the decision first: a segmented Create a new epic / Join an existing epic with a 'File tasks without an epic' checkbox, then the project. The epic list and paste-a-key field exist only for Join (the inline-display bug that always showed an empty dropdown is fixed), and completed epics are excluded by JQL and by the panel. Noise pass: un-run tools no longer say 'Not run', the stale 'ignored by the canvas or dictionary' line is gone (the audit owns it), filter chips stay in one row, and the pixel readout is out of the header. | working tree (uncommitted) | **Deployed** 2026-11-13 as 5.148.0 |
| Custom Terms replaces the site dictionary and the per-canvas ignore list: one installation-wide, attributed word list (definition, source, author) with a per-canvas on/off switch and CSV import (word,definition; single words only; dry-run preview; rejected rows reported). The audit and the ticket say 'Skipped by Custom Terms'. The dock shows 'Custom Terms (n) · off' and the switch; management belongs on the Jira canvas page. | working tree (uncommitted) | **Deployed** 2026-11-13 as 5.149.0 |
| Custom Terms are managed on the Jira canvas page: a Words tab with the per-canvas switch, the word list (definition, author, source), one-at-a-time add/remove and CSV import with a preview report, open to Jira admins and QA-seat holders. The dock's chip is read-only and says where to manage them. Restores the review bar controls (an edit had swallowed them). | working tree (uncommitted) | **Deployed** 2026-11-13 as 5.150.0 |
| Sector word packs end to end: an installation-wide catalogue served as data (qaWordPacks: list/words/set), enabled per canvas on the Words tab, checked by the spelling engine before the dictionary, and shown read-only in the dock (Packs: Medical). Two sample packs (Medical, Legal) prove the pipeline and are labelled samples; a release pack needs a licensed, versioned source. | working tree (uncommitted) | **Deployed** 2026-11-13 as 5.151.0 |
| Language axis: one base dictionary per canvas, auto-detected from the page's lang attribute with a canvas override and a clear stop when no dictionary exists; Spanish added (dictionary-es, MPL-1.1) and built lazily; the tokeniser accepts accented Unicode letters so España/niño are checked rather than skipped. The dock shows the language; the canvas page chooses it. | working tree (uncommitted) | **Deployed** 2026-11-13 as 5.152.0 |
| Spelling navigation is two-way: the numbers on the page are buttons, and clicking one reopens the dock (if it was collapsed) and selects that finding, with the review bar on it and the row flashed. Keyboard reachable (Enter/Space) with an aria-label. | working tree (uncommitted) | **Deployed** 2026-11-14 as 5.153.0 |
| Fix stacked chips in the Spelling footer: the language and pack labels were appended on every render without clearing (same defect as the duplicated Review button). The line is now cleared of all rebuilt chips before painting, and the harness asserts exactly one language chip. | working tree (uncommitted) | **Deployed** 2026-11-14 as 5.154.0 |
| Two fixes: every spelling finding gets a mark attempt (a missing stored anchor no longer drops the mark; the sentence then the word locate it, so 'N could not be marked' drops), and the container sheet is actually hidden (inline display:flex was beating the hidden attribute and leaving an empty strip under the epic line). | working tree (uncommitted) | **Deployed** 2026-11-14 as 5.155.0 |
| Uploaded language packs: Jira admins add a Hunspell .aff/.dic on the canvas page; it is validated structurally and by parsing, stored chunked with hard limits (2/6/6 MB, 20 packs), is selectable on every canvas, cannot be deleted while in use, and is fetched on first use with a phase label in the tool row. Baseline en/es stay bundled; qaLangPack serves only uploaded pairs. | working tree (uncommitted) | **Deployed** 2026-11-14 as 5.156.0 |
| QA settings page in the dashboard for installation-wide objects: Custom Terms (list, add, CSV import), languages (baseline plus admin uploads/removal) and the sector-pack catalogue. The canvas Words tab is reduced to per-canvas choices (language, Custom Terms switch, pack ticks) with a link to QA settings. getQaSettings resolver; admins and QA-seat holders may open it, uploads admin-only. | working tree (uncommitted) | **Deployed** 2026-11-14 as 5.157.0 |
| Language upload no longer times out: dictionary chunks are written six-at-a-time instead of sequentially (a 2.5 MB French pair is ~25 writes; sequential hit the resolver's 25 s limit). Sector packs are renamed Glossaries and can now be uploaded as custom glossaries in QA settings (one word per line or a word/definition CSV, 5,000 words/1 MB, delete blocked while a canvas enables it); they are enabled per canvas like the provided packs and checked before the dictionary. | working tree (uncommitted) | **Deployed** 2026-11-15 as 5.158.0 |
| Language upload is chunked end to end: begin, one call per ~180k characters, then finish (assemble, validate with nspell, publish). A single call carrying a 2.5 MB pair exceeded the resolver's 25 s function limit; the pieces make each invocation small. The UI shows 'Uploading 3 of 10…' and 'Checking the dictionary…'. Glossaries (provided + custom) were added in 5.158.0. | working tree (uncommitted) | **Deployed** 2026-11-15 as 5.159.0 |
| Language upload no longer times out at the finish step: the browser parses the pair with the same nspell build before uploading, the server checks structure from the first chunk of each file and publishes without reassembling, and chunk reads elsewhere are parallel. Verified end to end with the 2.9 MB French pair: 19 calls, finish uses 4 KVS reads, read-back byte-identical. | working tree (uncommitted) | **Deployed** 2026-11-15 as 5.160.0 |
| Uploaded language packs take the language code as their id: a pack added as fr is used by any page with lang=fr with no canvas configuration, and a second pack for the same code is refused. QA settings asks for the code. The dock updates its language chip when a pack uploaded after page load is fetched. Verified end to end with the 2.9 MB French pair: validation passes, finish uses 4 KVS reads, the webtrigger serves it by id fr. | working tree (uncommitted) | **Deployed** 2026-11-15 as 5.161.0 |
| Language codes are guided on upload (ISO 639-1 datalist, suggested from the name, with a note that regional variants fall back to the base). The dock gains a Dictionaries control: per-page language and glossary override, marked (manual), reset by Canvas defaults and discarded on navigation, without changing the canvas. | working tree (uncommitted) | **Deployed** 2026-11-16 as 5.162.0 |

**Deployed scopes are the four in `manifest.yml`.** Confirmed with `forge version details -e development --non-interactive --json`: `storage:app`, `read:jira-work`, `write:jira-work`, `read:jira-user`. The two `manage:jira-*` scopes were dropped before 5.0.0.

**Consequence for bookmarks:** the SDK trigger serves the current bundle with `Cache-Control: no-cache` and `ETag: "<SDK_VERSION>"`, verified after the 5.79.0 deploy (`ETag: "1deef13a76c3"`). An existing bookmark revalidates and picks up SDK changes without a re-drag; the `?v=` in the URL is cache-busting, not a pinned version. A re-drag is only needed when the bootstrap in the bookmark URL itself changes (D31).

## 3. Development environment URLs

| Trigger | Key | URL |
| --- | --- | --- |
| API | `jiratack-api` | `https://47873476-1bf1-4291-9178-a65ef01abd46.hello.atlassian-dev.net/x1/Us8pTLsbDXsqHqcobrf71rFWy3E` |
| SDK | `jiratack-sdk` | `https://47873476-1bf1-4291-9178-a65ef01abd46.hello.atlassian-dev.net/x1/wyoCUU1yS9-KMKRe01iPdMH03CY` |
| Installer | `jiratack-install` | `https://47873476-1bf1-4291-9178-a65ef01abd46.hello.atlassian-dev.net/x1/pqfyQ4olXCvYoIGgU63lDe_9DdY` |

Regenerate with `forge webtrigger list -f <key> -s jiratack.atlassian.net -p Jira -e development --json`. URIs change if a trigger is deleted and recreated; they do not change on deploy.

## 4. Verification status

| Check | Result |
| --- | --- |
| `npm run build` | Clean; idempotent (`SDK_VERSION` stable across rebuilds) |
| `forge lint` | 0 issues |
| Unit suites (`node --test src/shared/*.test.js src/lib/*.test.js src/bookmarklet/*.test.js`) | 24 tests pass; 55 URL vectors, plus ADF/text/safeUrl and popover geometry |
| Extension harness (`npm run test:extension`) | 131/131 pass (immediate composer, defaults, grouped sections, New Pin state, standalone text-change card, preview, card switch) |
| Manual: current-tab recording without a picker (D37) | **Not run in the headless harness** — requires a real Chrome tab with an audible page and the extension invoked |
| Manual: status rule in project settings (D38) | **Not run against a live project** — settings UI, explicit status list, Removed status, and View All on a real canvas |
| Manual: pin drop on a heavy page (mlb.com) at 5.43.0 | **Awaiting verification** — capture now happens on Add, after the composer is dismissed |
| Manual: TEST_PLAN §2.20 resolver authorisation | **Not run** |
| Manual: TEST_PLAN §2.21 screenshot upload and URL safety | **Not run** |
| Manual: TEST_PLAN §3.12 CSP failure card | **Not run on a live strict-CSP site** (verified against a synthetic CSP page) |
| Manual: TEST_PLAN §3.13 match modes | **Not run against a real canvas** (verified in a stubbed harness) |

## 5. What is built

- Forge app, five surfaces: dashboard (Custom UI), admin page, project settings, epic panel, issue panel.
- Three web triggers: client API (12 actions), SDK bundle, public guest installer page.
- Three client channels: canvas bookmarklet (30 d), personal launcher bookmarklet (90 d), guest link (365 d).
- Pin data in `com.jiratack.metadata`; labels `jiratack` / `jiratack-guest`; `jiratackCanvas` search alias.
- Per-operation authorisation: resolver `requireAdmin`, web-trigger `isAdmin` claim, seat-gated guest minting.
- Chunked screenshot upload (≤200 KiB base64 chunks, 15-min TTL), http(s) URL allowlist.
- Inline editing incl. summary and description, dual layout modes, launcher and guest canvases.

Deliberately **not** built: browser extension (D22), data migration/backfill (D18), custom fields (removed), Run-on-Atlassian eligibility (D16).

## 6. Open items

Ordered by what would embarrass a demo or a review, not by effort.

1. **Deploy is outstanding and bumps the major version.** Run `forge install --upgrade -e development`, then `forge deploy`. Update the version line in this file and the doc headers afterwards.
2. **Strict-CSP sites cannot run the bookmarklet** (github.com, accounts.google.com, developer.mozilla.org, en.wikipedia.org). The failure is now explained, not fixed. Real coverage needs the extension (D22).
3. **Guest links delegate the issuer's browse access** for the selected canvases (D19). Accepted and recorded; needs to appear in Marketplace/privacy copy before review.
4. **Revocation lag ≤8 h** (D11) and **admin-claim staleness** at demotion (D21). Both are inherent to the token design; document, don't debug.
5. **`universal` is a vestigial scope.** Accepted in web-trigger allowlists and SDK scope checks, never minted by any generator. Dead capability; remove in a cleanup pass.
6. **`sessionSigningSecret` is stored as a plain KVS value**, not via `kvs.setSecret`. Migration documented in the security review, not applied.
7. **Epic panel queries do not paginate.** `searchIssues` in `epic.js` requests `maxResults: 100` with no page loop, so an epic with more than 100 children is silently truncated. The canvas-total scan does paginate; the epic queries do not.
8. **Scan caps.** Canvas reads stop at 2,000 tickets. `getPinsForCanvasAndUrl` reports `truncated`; dashboard and panels do not surface a partial-result signal.
9. **Duplicate helpers and dead code** (security review §5): `fetchJiraBaseUrl` ×3, `mapUser` ×2, `escapeJql` ×2; `readMetadata`, `successResponse`, and the never-written `config.webtriggerUrls` read.
10. **Marketplace materials are drafts.** `docs/PRIVACY.md` and `docs/MARKETPLACE.md` reflect current behaviour but need a final review pass, screenshots, support URLs, categories and pricing.
11. **No visual assets.** Every diagram in the docs is ASCII; there are no screenshots of the overlay, dashboard or guest flow.
12. **Property alias is not retroactive.** `jiratackCanvas` indexes from deployment forward; in-memory filtering remains the primary path for older tickets.
13. **The pivot itself is undecided.** D22 records the extension as the chosen CSP-resilient channel, but there is no scope, effort estimate or sequencing for it.

## 7. What this baseline does not capture

- **Dev KVS contents and test tickets.** Transient; D18 already chose no backfill.
- **`dist/` output.** Reproducible with `npm run build`; committing it would create a second source of truth.
- **Screenshots.** None exist.
- **The deployed bundle bytes.** Recorded only as a hash (`a2f3d8630170`), which is sufficient to detect drift.

## 8. How to re-verify this baseline

```bash
git rev-parse baseline/pre-pivot-2026-10-30
git status --porcelain                  # expect empty
npm run build                           # expect SDK_VERSION 276425585326
node --test src/shared/*.test.js src/lib/*.test.js src/bookmarklet/*.test.js   # expect all suites pass
forge lint                              # expect 0 errors
forge environments list --json          # expect development deployed
forge install list -s jiratack.atlassian.net -p Jira -e development --json   # expect majorVersion 5
forge version details -e development --non-interactive --json   # expect appVersion 5 and exactly four scopes
```

If any of those disagree, this document is stale and should be updated rather than trusted.

---

**Related:** `SPEC.md` (behaviour), `ARCHITECTURE.md` (shape), `CONTRACTS.md` (wire), `DECISIONS.md` (why), `TEST_PLAN.md` (verification), `docs/SECURITY-REVIEW.md` (findings and remediation), `docs/AI-CONTEXT.md` (brief for other agent contexts).
