# Architecture review — November 2026

**Scope:** one read-only pass over the current tree (5.81.0). Bug-squashing speed and
runtime efficiency weighted equally. Nothing was changed to produce this document.

**Verdict:** the complexity is concentrated, not diffuse. Five structures account for
almost every bug of the last two days. Three of them can be simplified without touching
behaviour, in days not weeks. The overlay's 2,071-line state object is the one item that
needs a real project, and it is not the most urgent.

**Top three recommendations**

1. Give the canvas id a single type and one resolver (§4, item 1).
2. Make the registry observable before deleting any more fallbacks (§3, item 3).
3. Cut the two O(all canvases) scans off the hot paths (§5, items 2 and 4).

---

## 1. Method

- File inventory and line counts from the source tree (tests counted separately).
- Import graph: 111 source files, entry points from `manifest.yml` and the Vite configs.
- KVS inventory: every `kvsGet/Set/Delete/QueryAll` call site and every key builder.
- Call budget: counted from the code paths, worst case at the documented caps
  (2,000 tickets, 50-row pages), not measured against a large install.
- Coverage map: each test file mapped to the layer it exercises.
- Docs cost: line counts and how many documents a behaviour change touches.

**Not examined:** UI Kit surface behaviour, extension permissions correctness, Jira payload
correctness, security posture (`docs/SECURITY-REVIEW.md` is separate), visual quality.

---

## 2. Surface map

19,247 lines of non-test source in 111 files.

| Tree | Files | Lines | Role | Tests |
|---|---:|---:|---|---|
| `src/bookmarklet` | 26 | 8,298 | overlay SDK: pins, sidebar, form, capture, text preview, drag | 166 harness assertions + 3 unit files |
| `src/lib` | 29 | 2,332 | registry, config, metadata, tokens, invites, kvS wrappers | 10 unit files |
| `src/webtrigger` | 19 | 2,490 | public API actions, installer page, SDK bundle trigger | 2 resolver-style files (new) |
| `src/resolvers` | 7 | 1,996 | dashboard/admin/issue resolvers | 2 files, 28 tests (new) |
| `src/custom-ui` | 13 | 1,870 | dashboard: cards, canvas page, drawers, modals | **none** |
| `src/ui-kit` | 4 | 780 | admin page, issue panel, epic panel, project settings | **none** |
| `src/extension` | 4 | 876 | background, bridge, offscreen, options | harness covers background/bridge only |
| `src/shared` | 9 | 605 | URL normalisation, ADF, pin move, safe URL, seed pin | 9 unit files |

Largest files (maintenance gravity wells):

| File | Lines | Note |
|---|---:|---|
| `bookmarklet/index.js` | 2,071 | one `current` object holds pins, composer, drag, status, hydration, nav |
| `bookmarklet/form.js` | 1,199 | ticket form, attachment upload, create call |
| `bookmarklet/sidebar.js` | 877 | launcher, cards, status panel, accordion |
| `resolvers/actions/admin.js` | 827 | 15 actions, three authorisation styles |
| `extension/background.js` | 516 | enrolment, carry-over, resize, API relay |
| `custom-ui/dashboard/App.jsx` | 490 | install cards, search, folders, cards/list routing |
| `bookmarklet/inlineEdit.js` | 466 | inline field editing |

---

## 3. KVS inventory (15 namespaces)

| Namespace | Owner | Writers | Readers | Generation / notes |
|---|---|---|---|---|
| `canvas:<key>` | `canvasRegistry` | registry | aggregate, getPins, admin, createIssue | **Record** v1; carries `thumbnail` (v2), `thumbnailNote`, `folder`, `names` (history, never matched) |
| `canvasAux:<sha1(key)>` | `fieldPrefill` | admin, canvas create | createIssue, admin | Pre-fills; key is a digest, so only reachable from a canvas key |
| `canvasSummary:<accountId>` | `dashboard` | aggregate | aggregate | Cache, 1 h TTL, invalidated on writes |
| `canvasTokens:<token>` | `invites` + `admin` | token mint, exchange | exchange, install, list | **Dual use**: guest invitations *and* canvas tokens, split by `scope` |
| `userTokens:<token>` | `admin` | personal bookmark mint | exchange | — |
| `bindings:<id>` | `bindings` | pin record | createIssue, admin | Guest pin ledger |
| `pairings:<id>`, `pairingIndex:<ref>:<id>` | `pairingService` | pairing create | exchange, webtrigger auth | Guest session binding |
| `jiratack_licensed_users:<accountId>` | `license` | every licensed resolver call | guest create check | Seat tracking |
| `installationConfig` | `config` | many | many | Single config document, mutation-retried |
| `screenshot:<id>` + `screenshot:<id>:<NNN>` | `screenshotUpload` | chunked upload | attach | 15 min TTL, up to 72 chunks |
| `sessionSigningSecret` (secret) | `tokens` | first use | every JWT verify | — |
| `bindingSecret` (secret) | `secrets` | setup | guest create | — |

Findings:

- **One dual-use prefix.** `canvasTokens:` holds both guest invitations and canvas access
  tokens. Every listing and cleanup has to filter by `scope`; today only the admin list
  does. A wrong filter is a security bug, not a cosmetic one.
- **Two unreachable-by-key namespaces.** `canvasAux:` is keyed by a digest of the canvas
  key, so a stored pre-fill cannot be found from a name at all. That is fine while keys are
  canonical, and dangerous while ids are sometimes names.
- **No single owner for TTLs.** 15 minutes, 30 days, 90 days, 1 hour are defined in four
  different modules.

---

## 4. Canvas identity — closed (D42 amendment, D93)

This was the codebase's main source of bugs: eight paths decided "which canvas is this",
and the same field name meant a name on one wire and a key on another. It is now one path.

| Path | Identity |
|---|---|
| Request payload `canvasId` | **a key**; a name does not resolve |
| Session JWT `canvasId` | **a key**; `canvasName` is the label, for display |
| Guest claims | `permittedCanvasKeys`; `canvasAccess` is `[{ key, name }]` for the picker |
| `metadata.pin.canvasId` | **a key**, matched by every read |
| `metadata.pin.canvas` | label at capture time; never matched |
| `canvas:<key>` record | key → current label + history (`names`) |
| Generated key | `sha1(name)[0:8]`, for a canvas with no seed ticket |
| Seed ticket key | `KAN-123` |

**What the trap cost:** the launcher listed one canvas twice (a ticket without
`pin.canvasId` fell into a keyless bucket); a preview was written under a key the card never
read; a key-shaped id lazily created an orphan record named after the key. All three were
answers to "resolved differently in different places".

**Closed by:** removing the `canvasName:` index and its repair/health actions, making
`resolveCanvas` key-only, refusing an unknown key in `createIssue` instead of lazily creating
a record, and moving tokens, claims, the launcher, guest picker and client caches to keys in
one deploy. The launcher snapshot stamp is a unique string rather than a bare millisecond, so
two writes in one millisecond cannot leave a stale list. **5.296.0:** the issue panel's related
tickets now match `pin.canvasId`; they were the last read still joining on the label, so this
table is true of every path again.

---

## 5. Call budgets (worst case, at the documented caps)

Caps: ticket scan 2,000 × 100/page = 20 Jira requests; records 2,000 × 50/page = 40 KVS
queries; name index 5,000 × 50/page = 100 KVS queries. All sequential (`await` per page).

| Flow | KVS reads | Jira requests | Cache | Runs |
|---|---:|---:|---|---|
| Dashboard, cold | ~144 + 2 × canvases without preview | 22 | 1 h per account | page open |
| Dashboard, warm | **~4** (config + meter + summary + preview map) | 0 | 1 h | page open |
| Launcher open | **~141** | 20 | **none** | every overlay open |
| `getPins`, index hit | ~3 | 20 | none | init + **every 15 s** |
| `getPins`, index miss | **~43** | 20 | none | init + **every 15 s** |
| `createIssue` | ~4 | 2–7 | — | per ticket |
| Epic panel, cold | ~canvases + 1 (+1 write) | up to 23 | 10 min per account | panel render |
| Epic panel, warm | ~canvases + 1 | 3 | 10 min | panel render |
| Issue panel | ~3 | 1–2 | — | per render |

Findings:

1. ~~**The warm dashboard still scans every record.**~~ **Closed by D110 (5.300.0):** the
   preview map is patched on write, so a warm dashboard read is a handful of KVS reads. The
   earlier fix cached the map under a stamp that any write bumped, which moved the scan from
   every view to every view *after a write* — the drift M-15 found.
2. **The launcher has no cache at all.** ~141 queries + up to 20 searches on every overlay
   open. The record list and name index change rarely and both already have invalidation
   hooks for writes.
3. **The `getPins` fallback is O(all canvases) on a 15-second loop.** When the name index
   misses (exactly the case observed), every poll loads all records: ~43 queries, ~10,300
   an hour for one open tab. A single deterministic read
   (`generatedCanvasKey(name)` → `canvas:<key>`) replaces the scan; the client already
   knows the key and could simply send it.
4. **My own migration added cost.** The legacy-preview adoption reads the record *and* the
   old key for every canvas without a preview, on every cache fill. Bounded by the 1 h TTL
   and gone once canvases have previews, but it should be retired with the migration.

None of this matters on a 12-canvas install (one page, one query each); it matters at the
scale the 2,000-ticket cap exists for. Items 2 and 4 are cheap and measurable.

**5.300.0 (D110):** the preview map is patched on write rather than rebuilt on a stamp, so a
warm dashboard read no longer scans the records after a capture (the row above). The scan that
remains runs only when no map exists.

**5.299.0 (D109):** the epic panel's canvas totals were the one flow here with no cache at
all — up to 20 search requests on every render, for a number the panel displays beside the
epic count. They are now cached per viewer for 10 minutes, which leaves the two epic
searches and an uncached `serverInfo` as the per-render cost (the warm row above). That
`serverInfo` is the next cheap win here: the dashboard already caches it for a day
(`jiraBaseUrlCache`, D95).

---

## 6. Test coverage map

| Layer | Coverage | Gaps |
|---|---|---|
| `src/shared` (9 files) | 9 unit files | — |
| `src/lib` (29 files) | 10 unit files + resolver tests | `invites`, `bindings`, `canvasRegistry` only indirectly |
| `src/bookmarklet` (26 files) | 166 CDP harness assertions + 3 unit files | rendering states, drag edge cases, text preview resolution |
| `src/resolvers` (7 files) | **28 tests (new)** | `issue.js`, `epic.js`, `config.js`, `invites.js` |
| `src/webtrigger` (19 files) | 2 files (new) | **`exchangeToken`** (sessions!), `updatePinPosition`, `screenshotUpload`, `attachments`, `listCanvasesForUser` |
| `src/custom-ui` (13 files) | **none** | every dashboard component |
| `src/ui-kit` (4 files) | **none** | admin, issue panel, epic panel, project settings |
| `src/extension` (4 files) | background/bridge via harness | options page, manifests |

Ranked by risk, not by size: `exchangeToken` (session minting/renewal, the one thing every
surface depends on), then the dashboard components (where two bugs landed yesterday),
then the upload path. The stub harness added tonight makes the server-side ones cheap — the
same shape as the existing `admin`/`getPins` tests.

---

## 7. Dead code and documentation drift

- **Dead export:** `resolveCanvasKey` (canvasRegistry) is defined and never imported.
  It is the second identity resolver that survived the consolidation — exactly the kind of
  thing that gets used again by mistake.
- **No dead modules.** The import graph shows every file reachable from an entry point.
  The wasted code is *inside* the large files (unused branches and legacy paths), not in
  orphaned files.
- **Docs: 7,285 lines across 11 documents**, and a behaviour change touches five of them
  (SPEC, CONTRACTS, DECISIONS, CHANGELOG, BASELINE). `TEST_PLAN.md` alone is 1,723 lines
  with four of its nine parts marked historical. This is real tax: yesterday's phantom
  BASELINE rows came from exactly this manual surface.

---

## 8. Punch list

| # | Problem | Proposed change | Risk | Effort | Payoff |
|---|---|---|---|---|---|
| **1** | `canvasId` is a name on the wire and a key in metadata; 8 resolution paths | Key-typed ids, one `resolveCanvas`, legacy tolerance in one place | Medium (touches every surface) | M | Kills the top bug class; deletes 3 paths |
| **2** | `getPins` loads all records every 15 s when the index misses | Client sends `canvasKey` (the launcher list already carries it); server falls back to one deterministic read | Low | S | Removes an O(all canvases) loop |
| **3** | Legacy data is invisible, fallbacks are guesses | Registry health report: index orphans, tickets without `canvasId`, legacy thumb keys, duplicate labels | Low | S/M | Makes legacy observable; unblocks deleting fallbacks |
| **4** | Warm dashboard scans all records per view | Attach previews from the cached snapshot (already invalidated on write) or only for the visible page | Low | S | ~42 → ~2 KVS reads per view |
| **5** | Name-based joins persist only for legacy tickets | One idempotent admin pass stamping `pin.canvasId` — **optional**: D42 records that legacy tickets are explicitly out of scope | Medium (writes to tickets) | M | Lets the name fallbacks die |
| **6** | Launcher rebuilds the registry on every open | Cache `{records, index}` with write invalidation | Low | S/M | ~141 → a handful per open |
| **7** | Five documents per behaviour change | Archive historical TEST_PLAN parts, generate CHANGELOG from commits, keep SPEC/CONTRACTS/DECISIONS. **Done (5.90 docs):** Parts 1/4/6 archived (1,723 → 1,280 lines), AGENTS.md owns a per-document table, `changelog:since` drafts notes | Low | S/M | Faster, less drift |
| **8** | `exchangeToken` and upload paths untested | Add resolver-style tests with the new stubs | Low | S/M | Session/upload regressions caught |
| **9** | `index.js` state object (2,071 lines) | Extract composer, pins/status, navigation into modules with own state | High | L | Fewer subtle overlay bugs — **defer** |
| 10 | One dead identity resolver | Delete `resolveCanvasKey` after item 1 | Low | S | Stops reuse by mistake |

**Status (5.89.0):** items **1**, **2**, **3**, **4**, **6** and **10** are done. Item **8**
is covered for every server path: sessions, the chunked upload and attachment transport, pin
moves (including the guest branch), the launcher, the dashboard aggregate and the admin
actions. What remains untested is the presentation layer — the dashboard Custom UI and the
UI Kit pages. Item **5** is optional per D42; item **9** stays deferred. Item **7** is done:
the historical TEST_PLAN parts are archived, AGENTS.md names the owner of each
document, and `npm run changelog:since` drafts release notes from commits. `resolveCanvas` is the only identity resolver and repairs a lost name-index row on
use; the registry report ships on the admin page; previews are cached under a stamp; and the
launcher serves its canvas list from a stamped registry snapshot.

**Sequence:** 1 → 3 → 2 → 4 → 6, then reassess 5, 7, 8. Item 1 removes the bug class;
item 3 makes the data visible before any more fallbacks are deleted; 2/4/6 are cheap and
pay back the cost of this review.

---

## 8b. What the first health report found (5.87.0)

The report was run against the development install: 13 canvases, 12 name-index rows,
3 unindexed canvases, 1 duplicate label, 4 previews stored / 9 missing, 60 tickets of which
45 carry no canvas key, 0 unresolvable.

**Repair index then failed** with `Field 'key' must match pattern …`. That error explained
the unindexed count and the original mystery: `canvasName:` keys were built from the raw
canvas name, and the store rejects characters such as `+` — which `Shopify + Example.com`
contains. `writeCanvasRecord` wrapped the write in a catch that ignored the error, so the
loss was invisible. Index keys are now a KVS-safe slug plus a digest, holding
`{ name, canvasKey }`; legacy rows are still read and the repair writes the new shape.

This is the useful shape of an audit: the report surfaced a count, the repair surfaced the
cause, and the cause was a one-line assumption nobody could see.

## 8c. Post-audit regression (5.90.0)

The capture hardening hid the whole overlay for the duration of an in-page render, so the
sidebar vanished for seconds while a ticket saved, and a tab capture stayed hidden through
the decode. The UI is now never hidden for a raster: the in-page path ignores JiraTack's chrome
(`ignoreElements`), and a tab capture keeps the sidebar on screen and crops or masks it out
of the bitmap (only the pin layer is hidden, for the instant of the capture). A render past
2.5 s is abandoned. The harness asserts the sidebar is never hidden during a save, and the
assertion was verified against the old behaviour (it fails). The same pass caught two latent
bugs in the fallback chain: a missing import (`thumbnailFromDataUrl`) that aborted any save
whose page capture failed, and a lost encoder helper.

## 9. Considered and rejected

- **Rewrite the overlay in React.** Shadow-DOM and CSP constraints, contract churn across
  four surfaces, no user-visible gain.
- **TypeScript.** Repo rule is JavaScript only; the win is smaller than the migration.
- **One shared client for bookmarklet and extension.** They genuinely differ in world and
  capture capability; `transport.js` already shares what can be shared.
- **Server-side previews / external screenshot service.** Forbidden by the no-third-party
  rule and no browser exists in the function.
- **Merge SPEC/CONTRACTS/DECISIONS into one document.** The precedence rules are what stop
  contradictions; trim and automate the mechanical parts instead.
- **Full domain-model rewrite of the registry.** The record shape is fine; the *identity
  convention* around it is not.

---

## 10. How accurate this review was

Predictions made before the pass, scored honestly:

| Prediction | Result |
|---|---|
| ≥ 8 KVS prefixes | **13 prefixes + 2 secrets** — undercounted |
| ≥ 4 identity paths | **8 paths**, plus the field-name/type trap — undercounted |
| ≥ 3 dead modules | **0 dead modules, 1 dead export** — **wrong**; waste is inside files |
| `loadCanvasRecords` in ≥ 4 hot paths | **4 call sites** (two in one request) |
| ≥ 2 surfaces with no tests | **3** (dashboard UI, UI Kit, extension options) |

The two misses are informative: the file layout is sound, so the cost is in *semantics*
(identity, generations) and in *large functions*, not in sprawl.
