# QA pack — working plan

**Status:** working notes, 2026-11-08; accessibility/UI and scan-wizard passes reconciled 2026-12-16/18 (D115–D125). **Nothing here is binding.**

This is the scratch pad for the next phase of the QA pack: the questions still open, the
decisions we have leaned toward but not formalised, and the order we intend to build in.
It exists so nothing gets forgotten between conversations. It is **not** a specification.

When something settles, it graduates to its owner and is deleted from here:

| Settles as | Goes to |
| --- | --- |
| A choice between options | `DECISIONS.md` (next id: D145) |
| A request/response, metadata field or manifest change | `CONTRACTS.md` |
| Product behaviour | `SPEC.md` |
| A per-tool rule or build note | `docs/QA-PACK.md` |

---

## 0. Framing corrections

**The unit of QA is a canvas *and* a page, never a canvas alone.** A canvas is a URL
collection; two pages in the same canvas are unrelated documents with unrelated copy,
styles and links. Anything keyed by canvas only will conflate results across pages. This
applies to review state, QA tickets, run history and the suite.

```
QA scope = (canvasKey, canonicalPageUrl)
```

- `canvasKey` — the seed ticket key (D42), stable across renames.
- `canonicalPageUrl` — `src/shared/urlNormalize.js`, the same normalisation pins use.
- **Query strings are stripped by default** (Q10), with a per-canvas toggle to keep them where
  the query selects different content. Changing the toggle later splits the page's QA history,
  so it is chosen on the first QA run and recorded in the master's metadata.

Consequences to keep in mind:

- A canvas with 12 pages can produce 12 QA masters. The canvas page must group QA by page.
- The panel is opened *on* a page, so the scope is implicit — but every stored decision and
  every ticket must carry both halves explicitly.
- Pins are already scoped by URL, so QA issue pins render on the right page for free.
- Suite runs are per page. There is no "run the canvas".

**Ticket hierarchy is chosen over one-ticket-per-finding.** One master per
canvas+page, one subtask per tool. This is what makes the singular-pin metadata model
sufficient — no `pins: []` schema change is needed.

**Edit history lives in comments, not in extra tickets.** Reusing the same master and
subtasks across cycles, and archiving the superseded description into a comment on each
update, keeps one QA ticket pair per scope instead of a growing pile.

---

## 1. What exists today (verified)

| Tool | # | Built | Notes |
| --- | --- | --- | --- |
| Spelling | 1 | yes | own injected bundle (`spelling.js`, 551 KB), parsed once per tab |
| Common grammar | 2 | yes | 24 rules, POS `compromise` for homophones (D134); style rules + toggles pending |
| Readability | 3 | yes | Flesch / Fog |
| Diff check | 4 | yes (tranche 3) | sentence-level, `window.prompt` gone, "+" accumulates comparisons |
| Copy doc review | 5 | merged into 4 | block alignment is the section alignment in copy diff |
| Link checker | 6 | yes | depth 2, page cap 20, SW probes |
| Missing assets | 7 | yes | lazy images excluded |
| Accessibility | 8 | yes | axe-core in the isolated world; evidence/grouping/locate pass built (D115) |
| Status change | 9 | **no** | needs the hierarchy decision below |
| Status automation | 10 | **no** | ditto |
| Capture context | 11 | yes | one line in the ticket description |
| Network failures | 12 | yes | passive `PerformanceObserver` |
| Large assets | 13 | yes | tiered probes; re-encode tier unbuilt |
| Style guide | 14 | yes (v1) | page `:root` only; no uploaded guide |
| Page hygiene | 15 | yes | 12 checks |

**What is missing everywhere:** configuration, input UI, review decisions, and the
ticket hierarchy. No tool reads a setting today; every threshold is a constant.

Known gaps found while reviewing the code:

- [x] Panel order does not match the numbered tool list — decided alphabetical (Q9), and the
      panel now renders alphabetically.
- [x] Findings have index ids (`diff:0`, `spelling:3`) — tools now supply content-derived key
      parts (tranche 3).
- [x] Diff check uses `window.prompt` for the expected text.
- [ ] Style guide has no uploaded/entered guide, only the page's own `:root`.
- [ ] No per-tool ticket body: every finding raises its own ticket today.
- [x] `docs/QA-PACK.md` status line is stale (says tool 5 is unbuilt) — corrected 2026-12-24.

### 1.1 Remaining work inventory

No tool is finished. Roughly half of what remains is **shared UI**, not scanning.

**Cross-cutting — touches every tool:**

| Item | Today | Still needed |
| --- | --- | --- |
| Panel width | fixed **300px** | D51's selectable width: 480 default, drag 320–720, remembered, layout applied on release |
| Rendering | **13 bespoke branches** in `qa.js` | one table-driven renderer over the finding model (the biggest global-edit risk) |
| Finding rows | plain text, capped with "…and N more" | rule, severity, target, fix, evidence; expand/collapse; filters |
| Run states | not run / running / result text | progress, **cancel**, timestamp, source URL, "engine restarted" |
| Decisions | none | Keep / Stet, rule suppression, ignore list, promotion prompt |
| Raise | per-finding Raise opens the compose form | Raise as QA group (project picker + counts) |
| Settings | none | ⚙ sheet, three config tiers |
| Suite | none | run all, ordering, consent line |
| Keyboard | none | queue navigation (K / S / →) |
| Selection mode | page only | selection mode for 1, 2, 3 and diff |
| Control kit | textarea only | ignore-list editor, file drop, two-pane editor |

**Per tool:**

| Tool | Still needed |
| --- | --- |
| 1 Spelling | ignore list editor, payload |
| 2 Grammar | per-rule toggles (24 rules now), `write-good` style set unbuilt; `compromise` POS now used for homophones (D134) |
| 3 Readability | configurable thresholds, block vs page |
| 4 Diff | pick-element target, clipboard file drop, side-by-side, persisted comparisons |
| 5 Copy doc | heading/section parsing (flat today), two-pane mapping queue, persisted mapping, confidence labelling |
| 6 Links | progress + cancel, filters, surrounding-text extraction, URL ignore list, depth/cap config |
| 7 Missing assets | CSS-background toggle, payload |
| 8 Accessibility | region screenshot; reviewer-applied third-party ownership triage (optional, not built) |
| 9 Status change | unbuilt; rework status config; capture-timing labelling |
| 10 Status automation | unbuilt; reframed onto the QA hierarchy |
| 11 Capture context | done |
| 12 Network | cross-origin `0` handling, initiator detail |
| 13 Large assets | re-encode tier (Squoosh approved, unbuilt), threshold config, filename-first payload |
| 14 Style guide | uploaded guide (css/json/txt), scheme toggle, deep scan, per-discrepancy decisions |
| 15 Hygiene | rule toggles, payload |

---

## 2. Model under discussion

### 2.1 Finding identity (prerequisite for everything else)

```
findingKey = hash(toolId + ruleId + targetSelector + normalisedText + occurrence)
```

Not the run id, not the array index. A decision (keep/stet) must survive re-runs, edits and
reloads. If the page changes so the finding is genuinely different, a new key is correct.

### 2.2 Review state

Keyed by `(accountId, canvasKey, canonicalPageUrl, toolId)`:

```
{ decisions:      { [findingKey]: { state: 'kept' | 'stet', reason?, by, at } },
  suppressedRules:{ [ruleId]:    { reason, by, at } },
  lastRun:        { at, count } }
```

Three decision levels, because instance-only triage is exhausting:

| Level | Means | Example |
| --- | --- | --- |
| Instance stet | this occurrence is fine | "JiraTack" flagged as misspelled |
| Rule suppression | this rule is noise on this page | passive voice on legal copy |
| Ignore list | this value is legitimate | brand name, brand hex |

**Screen labels are not the state names.** The two decisions read **Add to ticket** (which
toggles to **Remove from ticket**) and **Leave as is**; ticket membership is read from the
server work item (`entry.onTicket`), while a stored `stet` is the reviewer's private review
state. The wire and storage states stay `kept` / `stet` because they are the contract
(CONTRACTS §3.13/§3.17). Renaming the label is a wording change, not a migration.

Storage (Q7): **per reviewer account, synced across their browsers, never shared with another
reviewer.** The key is `(accountId, canvasKey, canonicalPageUrl, toolId)`.

- Server: Forge storage, `qa_decisions:<accountId>:<canvasKey>:<pageHash>:<tool>`, read and
  written only for `claims.sub`.
- Local: `chrome.storage.local` cache for instant writes, flushed to the server on a debounce.
- Pruning: drop entries unseen for 30 days; drop findings that no longer exist each cycle.
- Guests never reach this path — no QA entitlement (D49).

The *ticket* stays the shared audit trail; a reviewer's stets are their own working notes,
which is why they must not land in a shared store but must still follow the person between
machines.

The **ignore list is config, not a decision** (shared, on the canvas record): a brand name is
a fact about the client, not an opinion. That is the escape hatch when the same stet keeps
recurring (Q17).

### 2.3 Review queue (one shared UI)

Run → findings list → **Review N** → one finding at a time, page scrolls and highlights the
element, `K` keep / `S` stet / `→` next → **Raise as QA group**. Six tools need this; build
once.

### 2.4 Ticket hierarchy (amended 2026-11-11)

```
[JiraTack] QA — <Canvas>                                  epic, one per canvas
├── [/cancer-center] [Copy diff]: Marketing brief          task, one per work item
├── [/cancer-center] [Spelling]
└── [/pricing] [Links]
```

| Level | Summary | Body | Pin | Metadata |
| --- | --- | --- | --- | --- |
| Epic | `[JiraTack] QA — <Canvas>` | index of pages and their work items, with ticket keys | viewport centre | `qa.role = 'epic'`, `qa.canvasKey` |
| Task | `[/page] [<Tool>]: <label>` | the work item's kept findings (§4) | the work item's first finding | `qa.role = 'work'`, `qa.tool`, `qa.canvasKey`, `qa.pageUrl` |

**Structure.** A **container** is chosen before anything is raised: an **epic**, or a **project**
when the reviewer wants standalone tasks. One task per **work item** — a comparison for copy diff,
a tool run otherwise. **No sub-tasks.** One epic avoids putting twenty epics on the board for a
twenty-page review, and the summary carries the page so the epic still reads page by page.

Rules that follow:

- **The container is chosen up front** and stored on the canvas; a raise never invents one
  (`NO_CONTAINER`). Project mode files the same tasks with no parent and no epic link, and says
  `degraded: true`. A project with no Epic type can therefore still be reviewed; it just cannot
  host an epic.
- **The container is the round.** Its id (`epic:ET-1` or `project:ET`) scopes every work item
  record, so choosing a different epic starts a new round with no association to the old one, and
  no ticket is moved, commented on or deleted.
- **Copy diff has one work item per comparison label.** The work-item key includes an optional
  label digest for copy diff, and existing round tickets are matched by tool + label, so two
  comparisons stay separately ticketable while the result set stays merged (D118).
- A work item with nothing kept and no ticket **creates nothing**.
- Summaries carry **no counts**; a count only means anything inside the session that produced
  it, so it lives in the body where the next update archives it.
- Labels: `jiratack`, `jiratack-qa`, `jiratack-qa-epic` / `jiratack-qa-<tool>`. The canvas and
  page live in metadata, not labels — URLs are not label-safe.
- Storage keys never embed the canvas name or the URL.

### 2.5 Updating a ticket (amended 2026-11-12)

1. A work item's record is keyed by **(canvas, round, page, tool[, comparison label])**, so
   "does this have a ticket?" is one deterministic read. The record holds the **finding set**; a
   click adds or removes one finding, and the server renders the body from what it stored. Clicks
   commute, and two reviewers cannot overwrite each other's view of the set.
2. The first click creates the ticket, inheriting the container's assignee and epic. Later clicks
   update the same key. If the identity record is missing but the page listing has a ticket from
   this round for the same tool (and the same comparison label for copy diff), that ticket is
   adopted rather than a second one filed.
3. If the work item's contents hash the same, nothing is written: no GET, no update.
4. Removing the last finding **keeps the ticket** and rewrites the body — for spelling, "No
   spelling suggestions at this time." Deleting would break the key on the row, the link in the
   epic body and any notification, so it is never automatic.
5. **Tool-owned task bodies are replaced, not archived.** Archiving every change would turn one
   ticket into a comment log of every click; the archive comment stays for human-edited bodies.
6. A click carrying a `roundId` that is not the canvas's current round is refused
   (`CONTAINER_MISMATCH`), so a tab opened before the epic changed cannot update the old ticket.
7. After a reload the panel renders the rows from `work` in `qaGetTickets`: on-ticket findings are
   ticked because the record says so (including each work item's comparison label), not because
   the panel remembered.
8. The dock's static **View Ticket** control opens an in-panel overlay over the current tool's
   findings: ticket status/links, on-ticket findings grouped by rule or section, and the container
   destination controls. There is no per-row/per-rule Create ticket or footer raise bar (D118).

### 2.6 Run modes

| | Individual | Full suite |
| --- | --- | --- |
| Runs | one tool | the tool list in order, each with its own state, timeout and cancel |
| Creates/updates | master + that tool's subtask | master + one subtask per tool with kept findings |
| Master shows | one row | every row |

Suite notes: **all tools are in the default suite** (Q6), link checking is slow and
failure-prone, so it runs **last** and its failure does not stop the others. The consent line
names it explicitly: "this will crawl up to 20 pages of <host> to check links" alongside the
total request estimate for the other probes. Suite is 13 independent runs with a coordinator,
not one scan.

---

## 3. Inputs each tool needs

| # | Tool | Input needed | Config needed |
| --- | --- | --- | --- |
| 1 | Spelling | page or selection (**built**) | ignore list, skip-acronyms, locale |
| 2 | Grammar | page or selection (**built**) | per-rule toggles; passive voice off by default |
| 3 | Readability | page, block or selection (**built**) | grade / ease thresholds |
| 4 | Diff | **target**: whole page, or a selection to narrow it; **expected**: the reference document, paste or file (**built**) | case sensitivity, ignore whitespace |
| 5 | Copy doc | merged into 4 — one engine, one diff view | — |
| 6 | Links | none | depth 1–2, page cap, timeout, external-link handling, URL ignore list |
| 7 | Missing assets | none | CSS background images toggle |
| 8 | Accessibility | none | WCAG level, rule disable list, impact threshold |
| 9 | Status change | none | rework status (per canvas) |
| 10 | Status automation | none | sub-task issue type, comment template |
| 11 | Capture context | already built | none |
| 12 | Network | none | third-party-only toggle |
| 13 | Large assets | none | heavy-bytes threshold, B/px overrides, oversized factor, re-encode tier on/off |
| 14 | Style guide | **uploaded/entered guide** (§3.2) | token source, colour scheme, deep-scan toggle |
| 15 | Hygiene | none | rule toggles |

### 3.1 The three conversations

**Style guide — "upload the styles".** One token parser, several intakes, all resolving to
`{ colours, fonts, typeScale }`:

- [ ] paste a `:root` block (lowest friction, already designed)
- [ ] drop a `.css` file (parse custom properties without a DOM)
- [ ] drop a `.json` design-tokens file (W3C / Style Dictionary shape)
- [ ] paste a plain list (hexes, font stacks, one per line)
- [ ] "use this page's `:root`" — current v1 behaviour, becomes the fallback

Always show a parsed preview ("14 colours, 3 families, 6 type steps") with a **Reject**
button; a silently-wrong guide produces confidently-wrong findings.

**Diff check — target and expected text.** `window.prompt` goes.

- [ ] target chip: current selection (first ~60 chars + word count), *Capture selection*,
      *Pick element* (reuse the pin-drop picker)
- [ ] expected: in-panel textarea (the `needsText` control), *paste from clipboard*,
      `.txt`/`.md` drop
- [ ] result: side-by-side, removed/added highlighted, *copy expected over actual*

**Copy doc review — traversing a client-structured doc.** Greedy word overlap is the wrong
primary mechanism; it is the fallback.

- [ ] parse the reference into a **tree**: `#`/`##` headings → sections, paragraphs and list
      items → blocks
- [ ] align **sections first, blocks second** (headings anchor even when body copy is rewritten)
- [ ] score pairs, show confidence, and let the reviewer resolve low-confidence ones in a
      two-pane queue: *Pick on page* / *Mark missing* / *Ignore*
- [ ] persist the confirmed mapping per canvas+page so later runs reuse it
- [ ] diff **only confirmed pairs** (keeps the current honesty rule)

**Blocked on:** a real (or redacted) client doc, so the model fits one real structure rather
than an invented one.

---

## 4. Results in the ticket (per-tool payload)

The reviewer triages with **Keep** (raise) or **Stet** (let it stand), then raises the kept
set as one group. "Raise as pin" per finding is replaced by "Raise as QA group" per tool.

| # | Tool | Decision unit | Subtask body | Pin | Screenshot |
| --- | --- | --- | --- | --- | --- |
| 1 | Spelling | per instance | sentence with the word emphasised, suggestion, block | text block | none — the quoted sentence is the evidence |
| 2 | Grammar | per instance | sentence, rule name, suggestion | text block | none |
| 3 | Readability | per block | scores + worst sentences | first block | none |
| 4 | Diff | per changed sentence | current → proposed, side by side, grouped by document section; reviewer-supplied caveat; accepted count | selection or block | none |
| 5 | Copy doc | merged into 4 | — | — | — |
| 6 | Links | per link | **anchor text, surrounding sentence**, status, redirect target | the `<a>` | none — surrounding text is the context (Q16) |
| 7 | Missing assets | per asset | src, type, selector | the element | element crop |
| 8 | Accessibility | per rule, node list shown (Q15) | plain-language title/fix, rule id, WCAG, impact, each element's label/selector/reason | first node | page shot with the region highlighted |
| 9 | Status change | n/a | comment + screenshot | n/a | required — it is the tool's purpose |
| 10 | Status automation | n/a | comment / subtask | n/a | as configured |
| 11 | Capture context | n/a | one line in the description | n/a | n/a |
| 12 | Network | per failed request | URL, status, initiator | n/a | none |
| 13 | Large assets | per asset | **filename first**, intrinsic vs rendered size, bytes, named fix | the element | element crop (filename is the identifier) |
| 14 | Style guide | per discrepancy | expected token → actual value, selector, scheme checked | the element | element crop |
| 15 | Hygiene | per instance | rule, selector, snippet | the element | none |

**Screenshots (Q16):** attached **per subtask, only where they add information** — never on
the master. The rule is that a subtask carries the context its reader needs: a link failure
carries the surrounding sentence; a visual defect carries a crop. Screenshot defaults in the
table are a starting point, to confirm per tool during the pass.

Rule of thumb: ≤5 kept findings may raise individually if the reviewer asks; the default is
one subtask per tool. Grouped bodies are tables, not repeated paragraphs.

---

## 5. AI assist (parked until the above is decided)

Deterministic first: **AI never detects.** Engines produce findings; AI adds four verbs over
them — *Explain*, *Triage* (likely false positive), *Rewrite*, *Draft ticket*. Scans stay
free and reproducible; every tool works with AI off.

### What "explainer" means, concretely (Q8)

AI is given **one finding and the text around it**, and writes the human parts:

| Finding | Without AI | With AI assist |
| --- | --- | --- |
| `"teh" → the` | a word and a suggestion | the sentence rewritten with the fix applied, plus a one-line reason |
| axe `image-alt` | "Ensure <img> elements have alternate text or a role of none/presentation" | "This image has no alt text, so a screen-reader user hears nothing where it sits. Add a short description, or mark it decorative." |
| Readability 28 (hard) | a score | a shortened rewrite of the paragraph, keeping the meaning |
| Copy doc mismatch | − "30 days" / + "a month" | "The page promises a month; the reference says 30 days — a contract-visible difference." |
| All findings | a list | the master's executive summary: counts, clusters, what to fix first |

**The contrasting option is "detector":** AI reads the page and reports problems no rule
covers — inconsistent terminology, ambiguous sentences, tone drift, contradictory claims. That
is a different product: every scan costs money, results are not reproducible, and a second run
can disagree with the first. **Scope is agreed: explainer only.**

### How AI is engaged (still open, Q8)

| Mode | What it does | Cost | When it helps |
| --- | --- | --- | --- |
| Interactive | one finding, one verb, on demand | one call per click | drilling into a single confusing finding |
| **Batch after scans ("lazy")** | run every scan first, then send the kept finding set **once**; return per-finding notes, rewrites, triage suggestions and the master summary | one call per suite run | the default — cheapest, and AI failure can never block a scan |
| Draft pass | after triage, one call writes the subtask bodies and the master summary | one call per raise | at raise time, so reviewers never write ticket prose |

The lazy mode matches how a review actually goes — scan, triage, then ask for help — and it
keeps the cost predictable per cycle instead of per click. Open: whether interactive is
offered at all, or only lazy + draft.

### AI decisions still open

| Question | Lean |
| --- | --- |
| Key storage | per-installation, in Forge storage, write-only; show last 4 + Test. Env var as self-hosted fallback |
| Call path | overlay → bridge → SW → authenticated webtrigger → provider; never from the browser |
| Cost control | one call per run, input capped (~8k chars / ~40 findings), content-hash cache, monthly token budget with hard stop, usage ledger of counts only |
| Consent | off by default, per-installation toggle, one-line disclosure naming the provider, guests excluded |
| Scope | per tool, not uniformly — links, missing assets and network have nothing to reason about |
| Future | `aiMode: 'off' \| 'byok' \| 'jiratack'`; the paid mode is the same endpoint with a different credential |

Strongest fits: accessibility fix copy, grammar/spelling rewrite + triage, readability
simplify, copy-doc semantic mismatch, the **master executive summary**, and status-automation
comment text.

**Policy conflict:** `docs/QA-PACK.md` says under *Explicitly not planned*: "Grammar/validation
as a service — text would leave the browser, against the no-egress rule." `CONTRACTS.md` says
no outbound HTTP outside `requestJira`, and D16 removed `external.fetch.backend`. AI assist
reverses that and needs a D52. The app is already Runs-on-Atlassian-ineligible because of
dynamic webtriggers, so nothing further is lost there.

**Research item:** does Forge's `external.fetch.backend` allow a wildcard? If not, a
provider-agnostic base URL needs the domain declared at build time, which forces a fixed
provider list.

---

## 6. Open questions

Copy a question to the top when it becomes blocking. **Everything except Q8 is closed — see
§7.** Numbering is kept stable so references elsewhere stay valid.

| # | Question | Lean | Status |
| --- | --- | --- | --- |
| Q8 | AI engagement: interactive per finding, lazy batch after the scans, draft at raise, or a mix? | explainer only (agreed); **lazy batch as the default**, draft at raise, interactive optional | **discuss** |

The remaining AI sub-decisions (key storage, consent, per-tool coverage) are agreed as
recommended in §5; engagement mode is the open one.

## 7. Decisions taken (not yet formalised)

**Confirmed in conversation, 2026-11-08 / 09.** Recorded here; formalise as D52+ when we
codify.

| From | Decision |
| --- | --- |
| Q1 | Master and subtasks are **reused across cycles**; superseded findings are archived as **comments**, not new tickets. One master per canvas+page, one subtask per tool. |
| Q2 | The QA top level is a **Task**; tool groups are **Sub-tasks**. Under an Epic, standard nesting applies (Epic → Task → Sub-task). **User-configurable.** **Superseded by D118/D125:** each QA tool creates its own ticket (Task by default, or the reviewer's chosen type) with no sub-task hierarchy; copy-diff creates/updates one ticket per comparison label. |
| Q3 | The **project is chosen at raise time** — canvases can span projects, so never infer it. Default to the canvas's project or the last choice. |
| Q4 | The master is created **at suite start**, so a crashed run leaves evidence. **Superseded by D125:** ticket definitions are saved as server-side drafts; no Jira issue exists until the reviewer sends the reviewed ticket after the scan. |
| Q5 | A closed subtask **reopens** when new findings appear; a clean cycle **moves it to Done** and says so. |
| Q6 | **All tools** are in the default suite, link checker last, with an explicit crawl message in the consent line. |
| Q7 | Review decisions are **per reviewer account**, synced across that reviewer's browsers, **never shared between reviewers**. The ticket is the shared audit trail. |
| Q9 | Panel order is **alphabetical**. The numbered tool list stays as the reference numbering in docs. |
| Q10 | Page identity **strips query strings by default**, configurable per canvas for pages where the query selects content. **Superseded by D23:** `src/shared/urlNormalize.js` canonical storage keeps non-deep-link query parameters (sorted) and strips only tracking/deep-link params; matching offers Smart/Exact/Whole page on the client. |
| Q11 | QA issues are **normal tickets** — they appear in the dashboard and listing — but are **excluded from the card preview** so a thumbnail is never replaced by a QA subtask. |
| Q12 | **No QA cycles for guests** (D49). |
| Q13 | Issue creation **re-checks `qaAvailable`**; same `UPGRADE_REQUIRED` path as every QA write. |
| Q14 | **Installation defaults, canvas overrides** for readability and asset thresholds. |
| Q15 | Accessibility decisions are **hybrid**: decide per rule, list every affected node, allow any single node to be un-stetted. |
| Q16 | Screenshots **per subtask, only where they add information**; never on the master. Link subtasks carry **surrounding text for every failed link** instead. |
| Q17 | Exact fingerprint by default, so a reworded block re-flags; after the same word is stetted twice, offer to **add it to the canvas ignore list** (shared, with a confirmation). |
| Q18 | The canvas shows **one QA card per canvas+page, listing the subtasks created under it**. |

**Still provisional:**

- Identity is **(canvasKey, canonicalPageUrl)**; never canvas alone.
- **Keep / Stet** triage per finding, with rule suppression and ignore lists as escape hatches.
- Findings get **stable fingerprints** before any decision storage exists.
- One shared **review queue** UI for all text/visual tools.
- **Raise as QA group** replaces per-finding raising.
- Empty tools produce no subtask; unrun tools read "Not run" on the master.
- AI is an **explainer over deterministic findings**, never the detector.
- Config lives in three tiers: site (admin), project, canvas; per-browser only for panel state
  and the local decision cache.

## 8. Build order

Ordered so the risky global edits happen once, early, and behind a kill switch.

- [ ] **Tranche 1 — contracts (invisible).** Finding model + fingerprints, decision model,
      payload builders. Pure functions, unit-tested. Plus regression pins that lock today's
      behaviour before any shared code moves.
- [x] **Tranche 2a — panel shell.** Table-driven renderer replacing the 13 branches, width,
      run states, filters, progress/cancel.
- [x] **Tranche 2b — decisions.** Keep/Stet per finding, review queue with `K`/`S`, rule
      mute with `M`, per-reviewer sync, decisions survive a re-run. Q17 promotion to the
      shared canvas ignore list after two stets of the same term, and ignored terms are
      filtered from later scans.
- [x] **Tranche 2c — raise.** Raise as QA group, master + subtasks, `qa` metadata, labels,
      project picker, partial-failure reporting, degrade when the project has no subtask type.
      The dock now uses immediate ticket membership via `qaToggleFinding` and the static
      **View Ticket** overlay (D118); the old footer raise bar was removed.
- [ ] **Tranche 3 — tools 1–15.** Keys, decisions, payload, config, inputs and own UI, one
      tool at a time. **Tools 1–3 done:** selection mode, sentence-based identity, evidence; text extraction
      shared through `qaText.js`.
- [ ] **Tranche 4 — suite + cycles.** Run-all, ordering, consent, archive comments, reopen,
      fixed-detection.
- [ ] **Tranche 5 — canvas card and AI.** Q18 card, then AI assist.

Rules for every tranche: additive until proven, one concern per commit, the regression pins
from tranche 1 stay green, and the new surfaces sit behind the QA gate plus a per-browser
`qaReview` toggle so a bad shared change can be switched off without a redeploy.

## 9. Gotchas — do not relearn these

- `normalizeMetadata` **drops unknown fields on write and read**. Any new `qa` block must be
  added there or it disappears silently.
- `metadata.pin` is **singular**; one pin per issue. The hierarchy is what makes this work.
- The canvas seed ticket's issue type can be **Epic**. Nesting is Epic → Task → Sub-task
  (Q2), and Jira caps sub-task nesting depth — keep QA to two levels below the Epic.
- Jira issue type names are project-configurable; resolve by id via `createmeta`, not by name.
- Subtask nesting depth is capped by Jira settings; keep QA at one level.
- A suite can mean **1 + 13 issue creates** plus metadata writes and comments: do it in one
  server action, not N round trips from the browser.
- The suite places real load on the customer's site (20-page crawl, asset probes). Consent
  line required.
- Guests are excluded from the pack; `claims.sub` for a guest is the sponsor, so the check
  must exclude `scope === 'guest_create'` explicitly.
- Every QA write re-checks `qaAvailable` and returns `UPGRADE_REQUIRED`, never a silent fail.
- MV3 forbids remote **code**, WASM included — engines ship in the package and instantiate
  lazily. Dictionary data is not code: a missing language is fetched from the pinned free
  catalogue (D94), verified by size/SHA-256 and parsed in the offscreen document.
- `spelling.js` is its own bundle; the bundled dictionaries are vendored because their packages
  read files with `node:fs` and do not export the paths.
- Page-world CSP blocks fetch and `wasm-eval`; axe/offscreen/WASM run outside it, link and
  asset probes run in the service worker.
- Never render "no issues" for a tool that has not run — on screen **or** in the ticket.
- **Scans must exclude JiraTack's own chrome.** The overlay, sidebar and QA panel live in
  the host document; without `isOwnNode` the link checker reports JiraTack's own links and
  the text tools spell-check the panel. Every extractor filters through `qaDom.js`.
- Reviewer decisions are **per reviewer account and server-synced** — a shared canvas-level
  store would be wrong, and so would a browser-only store. The ticket is the shared record.
- The ignore list is **shared config** (canvas record) while decisions are private — two stores,
  and promoting a stet to the ignore list is a shared write that asks first.
- The query-string toggle changes page identity, which **splits QA history**; it is picked on
  the first QA run and recorded in the master metadata, not flipped mid-cycle.
- Screenshots go on **subtasks, never the master**; a QA issue must never become the canvas
  card preview.
- The panel is alphabetical; the docs' tool numbers are a reference, not a UI order.
- **The QA panel floats** and does not shift the page. D51's push-margin/fit-scale clause was
  written for the sidebar; whether widening the panel should reflow the page is still open.
- Instrument before fixing: a regression gets an observable field or assertion before logic.
- **Clicking into the QA panel clears the page selection on `mousedown`**, before any click
  handler runs. Anything that needs "the text the reviewer selected" must capture it on
  `selectionchange` (cloned Range + anchor) — reading `getSelection()` at run time always loses.
- `Range.toString()` concatenates text nodes with **no separator**, so a selection spanning two
  paragraphs reads as `"First.Second."` and never splits. `textAnchor.textMap()` inserts a
  newline per block and keeps the offsets; `subRange()` turns a sentence back into a Range.
- A preview needs the **raw page text**, not the whitespace-normalised text: `textPreview.show()`
  refuses unless `range.toString().trim()` matches exactly, and a normalised sentence with a
  newline in it silently previews nothing.
- Comparisons are **page-session state**. Do not persist them to `localStorage`: the SDK runs in
  the page's world, so that is the host site's storage and its own scripts can read the reviewer's
  pasted client copy.
- **An inline `display` outranks the `hidden` attribute.** The QA results area carried
  `display:none` in its `cssText` and toggled `hidden`, so rows, filters, the decision line and
  the on-page toggle were present in the DOM and invisible on screen for a whole tranche. Toggle
  `hidden` only, and assert **computed visibility and a non-zero box** in the harness — a
  `querySelectorAll` count proves nothing about what the reviewer can see.
- **A copy diff comparison may have no target** (whole page). Anything reading `comparison.target`
  must handle null; a throw inside `applyResult` silently leaves the decision line and footer
  unrendered while the rows still appear, which reads as a styling bug.
- **The QA gate is the JWT claim, not the exchange response.** `exchangeToken` returns
  `qaAvailable` in the body (which only decides whether the panel renders) *and* mints it into the
  session JWT (which every QA write re-checks). For a while only the body carried it, so the panel
  appeared and every decision save, ignore-list write and group raise returned
  `UPGRADE_REQUIRED`. Unit tests now decode the session JWT; the harness cannot, because its stub
  API does not verify claims.
- **A block cap picks the wrong paragraph on a long page.** Copy diff scans page paragraphs for
  the one a reference section matches. Capping that scan at sixty made a long marketing page
  compare the reference against the paragraphs at the top and report the real match as "not in
  the reference". Scan the whole page (800 is generous), and say so when it is truncated. The
  harness fixture now puts the matching paragraph at block 76 for exactly this reason.
- **Epic Link is not `parent` everywhere.** Company-managed projects link a Task to its Epic
  through an *Epic Link* custom field; team-managed projects use `parent`. Resolve it from the
  issue type's create metadata (`schema.custom` ending `gh-epic-link`) rather than guessing —
  guessing rejects every create. When there is no Epic type at all, the container becomes a Task
  and the work items its sub-tasks, which is the one shape that works without the field.
- **The project picker reads Jira with the user's own session.** `permittedProjects` in the JWT is
  a snapshot from connection time and a webtrigger cannot re-read the user's access
  (`asUser()` is unavailable). So the extension asks Jira directly —
  `/project/search?action=create` through the isolated-world bridge, with the user's cookies — and
  the server checks create access live (`/permissions/check` with the account id), treating the
  snapshot as a fast path. A `view` token is still held to its snapshot. A space created after the
  browser connected therefore appears without any user action, which is the point: projects are
  created all the time in a normal Jira.

## 9a. UI observations — capture, do not fix yet

Items noticed while building, deliberately parked until the outlined work is done. Add to the
bottom; do not reorder or act on them mid-tranche.

| # | Observation | Noticed | Affects |
| --- | --- | --- | --- |
| U1 | _empty — add as they are seen_ | | |

## 10. Parked / explicitly out of scope

- DOCX import (`mammoth`), PDF import.
- Folders (parked by you).
- True HTML syntax validation (the browser normalised the DOM).
- Harper (19.9 MB WASM), Sa11y (GPL), Sapling (cloud egress).
- Squoosh re-encode tier (approved codec, unbuilt).
- On-page install directions and the install-card stepper (parked).
- Charter/`editionsEnabled` pricing rollout (irreversible; Atlassian billing is EAP).
