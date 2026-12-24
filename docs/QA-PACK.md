# QA pack — tool list and build notes

Working reference for the QA pack while it is being built. The **decisions** live in
`DECISIONS.md` (D49 pack, D50 pricing) and `docs/ALIGNMENT-DECISIONS.md` (PR-21 edition).
This file owns the **tool list, the rules each tool applies, and the build notes**.

**Status:** design settled and shipped. Built: the gated QA shell (D51/D144) and tools 1 (spelling),
2 (grammar v2 — 24 high-confidence rules with POS-aware homophone checks and suggestions, D134), 3
(readability), 4 (copy diff — absorbed tool 5 copy doc into comparison labels), 6 (links, depth 2),
7 (missing assets), 8 (accessibility), 11 (capture-context line in the ticket description), 12
(network failures), 13 (large assets), 14 (style guide), 15 (page hygiene). Unbuilt and not shown in
the QA tool panel: 9–10 (status automation, D142). Common grammar's curated style rules and
per-rule toggles remain future work.

---

## Scope and gating

- **Extension only.** Every tool needs the service worker, the offscreen document, or a
  content script. The bookmarklet cannot host them.
- **Edition-gated and admin-assigned (D51, D144).** Availability comes from the
  installation's edition (`qaPackEnabled`); the server puts `qaAvailable` in the session at
  exchange only when that is on **and** the caller's account id is on
  `installationConfig.qaAllowedUsers`. Jira admins maintain that explicit list on the admin
  page (Jira user search + Add/Remove; default empty, admins add themselves too). Every QA
  action re-checks the claim and the current allowlist, returning `UPGRADE_REQUIRED` rather
  than a silent failure, so removing a user blocks their next call.
- **Per-browser preference only.** Allocated users see the flyout by default in the extension;
  the options checkbox hides it for that browser when unchecked. It does not grant entitlement.
- **Guests never receive it.** A guest session's `sub` is the sponsor; the check must
  exclude `scope === 'guest_create'`.
- Findings are staged into the per-tool scan-wizard draft (D118/D125) and become one Jira ticket per tool — copy-diff groups by comparison label — when the reviewer sends the reviewed definition. Every finding is triaged Keep or Stet or Left as is; `Add to ticket / Remove from ticket / Leave as is` writes nothing to Jira until Send. No second data model.

- **Triage (built):** every finding is Keep or Stet, per reviewer, synced through
  `qaGetDecisions`/`qaSaveDecisions` and keyed by canvas+page+tool. The review queue walks
  open findings with `K`/`S`; `M` mutes a rule for that reviewer. Decisions survive a re-run
  because findings carry stable keys.
- **Ignore list (built, Q17):** shared canvas config (`qaIgnore`, `qaGetIgnore`/
  `qaSetIgnore`). Two stets of the same term offer promotion, with a confirmation because it
  affects every reviewer. Ignored terms are filtered from later scans and counted, not
  silently dropped.

---

## Architecture principles

**Share engines, never results.**

| Shared (built once) | Used by |
| --- | --- |
| Offscreen document (WASM host) | Squoosh codecs only |
| Analysis content script (DOM + pure-JS engines) | axe-core, nspell, style rules |
| SW fetch layer — HEAD, ranged GET, 5 s abort, concurrency, body cancel | Link checker, large assets |
| DOM extractors (text blocks, images, links, computed styles) | Every scan tool |
| Findings model `{ tool, rule, severity, target, message, fix, evidence }` | All tools |
| Per-canvas config and ignore lists | Spelling/style, thresholds, palette |

**Independent runs.** Results are keyed by `tool + canonical URL + run id`, never a shared
blob. Three states are always distinct in the UI:

| State | UI |
| --- | --- |
| Not run | quiet row + Scan |
| Running | progress, cancellable |
| Done | findings + timestamp + the URL they belong to |

**Never render "no issues" for a tool that has not run.** Empty and not-run are different
facts, and conflating them is how a QA team stops trusting the panel.

**Piggybacking is an optimisation with provenance.** A tool may reuse another's data only
when it exists for this URL and run, and the UI says so ("sizes from the network capture
taken 2 min ago") with a re-run option. If the source never ran, the consumer falls back to
its own probing.

**One scheduler, per-tool quotas.** Link check and image audit share the SW fetch layer.
Without a shared budget, running both starves the UI and hammers the site.

**Failure isolation.** A codec OOM must not silently kill the spelling engine for the
session. If an engine restarts, dependent tools report "engine restarted — re-run" rather
than showing stale findings.

**One results surface.** Everything renders in the injected overlay — no browser side panel,
because Chrome's `sidePanel` and Firefox's `sidebar_action` are different APIs and would mean
a second UI to build and maintain. Width is user-selectable: open at 480 px, drag between
320 and 720, remembered per browser, with presets. The panel width follows the drag live; the
page layout (push margin, fixed-element shift, fit scale) is applied on release, because
reflowing the host page on every pixel janks on heavy sites. The page content area is never
allowed below ~480 px.

**Built (tranche 2a):** the QA panel implements the width half — 480 default, pointer drag
320–720, arrow keys on the grip, persisted in `localStorage` (`jiratack:qaWidth`). It
**floats**: unlike the sidebar it does not reflow the host page, so the push-margin/fit-scale
half of the sentence does not apply to it. If the page must shift when the panel widens, that
is a separate decision.

---

## Approved dependencies

| Dependency | For | Status |
| --- | --- | --- |
| `nspell` + `dictionary-en` | Spelling, with suggestions (~600 KB) | **approved** |
| `write-good` rule set, hand-curated | Style rules — passive voice, weasel words, clichés, wordiness (~90 KB) | **approved** |
| `compromise` (`compromise/two`) | Part-of-speech tagging for the grammar rules — noun/verb context instead of hand-maintained word lists (~95 KB gzipped) | **approved, required** |
| Squoosh codec WASM (mozjpeg for JPEG, WebP for the rest) | Large-asset re-encode tier | **approved** |
| `wasm-unsafe-eval` in `content_security_policy.extension_pages` | Instantiating the Squoosh codecs in the offscreen document | **approved** |
| `axe-core` 4.14.0 (MPL-2.0) | Accessibility scan — WCAG 2.2 A/AA. File-level copyleft: bundle it, keep the notice, do not modify its files | **approved** |
| `mammoth` | DOCX import for copy-doc review | not needed for v1 |

All of the above are MIT or BSD except axe-core (MPL-2.0). No package is added without
approval (AGENTS.md).

**Rejected:** `harper.js` — 19.9 MB of WASM (8.2 MB gzipped) for the whole package, which every
user would carry for a capability now available in ~1 MB. Also rejected: `sa11y`
(GPL-2.0-or-later — bundling it would oblige the extension to be GPL; it is also a
content-author UI rather than an engine).

**Borrowed, not vendored:** `opengrammer` (MIT) supplies the *rule taxonomy* and the curated
word lists, with attribution in a third-party notices file. Its rule code is **not** used: it
spawns a `Worker` on every match and discards the result, which is unusable in a content
script. `grammarify` and `@saplingai/sapling-js` are rejected (native Node dependency; cloud
egress).

### Package size

| Component | Installed | Download (gzip) |
| --- | --- | --- |
| Current extension | 464 KB | ~120 KB |
| Spelling + grammar + style (nspell, dictionary, rules, compromise) | ~800 KB | ~250 KB |
| axe-core (minified) | 636 KB | 177 KB |
| Squoosh encoders (WebP + mozjpeg) | 595 KB | 188 KB |
| QA UI and tool logic | ~200 KB | ~60 KB |
| **Total** | **~2.7 MB** | **~800 KB** |

This is the reason Harper was dropped: 2.7 MB is unremarkable for a browser extension,
22 MB is not. Engines still ship in the package — MV3 forbids remotely hosted code,
WASM included — but they are instantiated lazily.

---

## The tool list

| # | Tool | Verdict | Runs in | Effort |
| --- | --- | --- | --- | --- |
| 1 | Spelling — selection + full page | Yes — nspell + dictionary | content script | 1.5–2 d |
| 2 | Common grammar mistakes + style — selection + full page | Yes — own rules + `compromise`; no agreement/tense | content script | 1.5–2 d |
| 3 | Readability — selection + full page | Yes | page | 0.5–1 d |
| 4 | Copy diff — reference document vs page | Yes (merged from diff check + copy doc review) | page | 2–4 d |
| 5 | ~~Copy doc review~~ | merged into #4 | — | — |
| 6 | Active recursive link checker | Yes, depth-capped | SW + offscreen | 1.5–2 d |
| 7 | Missing assets | Yes | page (+SW) | 0.5–1 d |
| 8 | Accessibility (WCAG 2.2) | Yes, dependency | content script | 1–2 d |
| 9 | Screenshot/comment on status change | Partial | overlay only | 1.5–2 d |
| 10 | Status automation → subtask | Yes | server | 2–3 d |
| 11 | Capture context | **Already built** | page | — |
| 12 | Passive network capture | Yes | page | 0.5–1 d |
| 13 | Large asset identifier | Yes, tiered | page + SW + offscreen | 2–3 d (+2–3 for re-encode) |
| 14 | Style guide checker | Yes — colours, fonts, type scale; config from `:root` or a list | page | 2.5–3.5 d |
| 15 | Page syntax / hygiene linter | Partial | page | ~1 d |

---

## Tool details

### 1. Spelling

- **Engine:** `nspell` with suggestions. English (US), English (UK) and Spanish are bundled.
  Other free dictionaries are fetched on demand from the pinned catalogue (D94): a page can
  download one temporarily, an admin can install it permanently. A fetched pair is verified by
  size, SHA-256 and twelve everyday words before it is parsed for a scan.
- **Ignore list per canvas** for brands and product names, or the false-positive rate makes it
  untrustworthy. **Built:** shared `qaIgnore` on the canvas, applied to results and counted.
- **Selection mode** lints only the selected text. **Built:** the panel reports "Selection: N".
- **Identity (built):** each finding keys on the **sentence** plus the word, so an edit in the
  same sentence re-flags while an edit elsewhere in the block leaves a stet intact. Findings
  carry `evidence { word, suggestions, sentence }`, which is what makes the subtask body read
  as a sentence rather than a word list.
- **Findings UI (D140):** one **Misspelling** rule box with wrapped cards showing the word and
  suggestion, placement and full sentence; the number badge, **Not a problem** menu, marks and
  review cursor are unchanged.

### 2. Common grammar mistakes and style

- **Grammar rules:** our own engine, ~20 rules in the shape
  `{ id, category, severity, message, suggestions, test(tokens, index) }`. Categories are the
  toggles: homophones, apostrophes/contractions, capitalisation after a period, repeated
  words, double spaces, punctuation spacing, `a`/`an`.
- **Taxonomy borrowed from `opengrammer`** (MIT) and its curated word lists, with attribution.
  Its code is not vendored — it spawns a Worker per match.
- **Part-of-speech tagging via `compromise`**, so `their` + noun versus `they're` + verb is
  decided properly rather than by a hand-maintained noun list. This is the difference between
  a useful rule set and a noisy one.
- **Style rules:** a curated `write-good` set — passive voice, weasel words, clichés,
  wordiness, adverbs. Each rule individually toggleable; the controversial ones (passive
  voice especially) are **off by default**.
- **No deep grammar.** Subject–verb agreement and tense are out of scope at this size. The UI
  says **common grammar mistakes**, not "grammar", and never promises proofreading.
- **False-positive fixtures are the test suite:** "Their car is red" passes,
  "Their going home" flags, "they're booking process" flags `their`.
- **Runs in the extension's analysis content script**, not the page world: it needs the live
  DOM, and the isolated world is not governed by the page's CSP.
- **Built (tranche 3):** selection mode through the shared `qaText` extractor; identity on
  (sentence, matched phrase); evidence `{ matched, sentence, suggestions? }`. Rule muting is
  per reviewer (`M`) until per-rule config exists.
- **Built v2 (D134):** 24 high-confidence rules in `src/shared/qaGrammarRules.js` metadata
  (categories: spacing/punctuation, repeated words, capitalisation, contractions, homophones,
  articles, word choice) with suggested corrections. `compromise` supplies part-of-speech
  context only for the homophone rules (`their` before a verb, `they're` before a noun phrase,
  `there` + -ing, `its`/`it's`, `your`/`you're`), keeping fixtures like “Their car is red”
  clean and flagging “Their going home” / “They're booking process”. Domain/URL/abbreviation
  guards prevent false flags in `example.com`, `e.g.` and `Dr. smith`; a/an agreement covers
  silent-h and consonant-sound vowel exceptions. `lintText(text, { rules })` already accepts
  per-rule boolean overrides, ready for the toggles UI.
- **Dotted abbreviation guard (D136):** punctuation and capitalisation rules reconstruct the
  whole dotted token before judging a full stop, so credentials and initialisms (`M.D.`,
  `Ph.D.`, `B.A.`, `U.S.News`, `J.K. Rowling`, `e.g.`, `p.m.`) do not produce missing-space or
  sentence-start findings; ordinary glued words (`One.Two`) and `!`/`?` cases (`Done!Next`)
  still flag.
- **Findings UI (D135):** grammar findings use the same grouped card layout as
  Accessibility — one severity-tinted rule box with sticky header (label, count, severity,
  category and description) and wrapped outlined issue cards carrying the full sentence with
  actions on their own row — not flat rows.
- **Still to build:** curated style rules (`write-good` set: passive voice, weasel words,
  clichés, wordiness, adverbs; passive off by default) and per-rule toggles persisted per
  canvas.
- **Text extraction** covers visible text blocks, excluding editable fields, code blocks and
  the overlay. Findings highlight in place using the same path+offset approach as
  `textChange.anchor`.
- **Effort:** ~2–3 days, shared with #3.

### 3. Readability

- Pure math, no engine: Flesch reading ease, Flesch–Kincaid grade, Gunning fog.
- Per block and page average; selection mode for a single paragraph.
- Findings are advisory, not errors — severity is always "suggestion".
- Sentence splitting is the only fiddly part (abbreviations, decimals).
- **Built (tranche 3):** selection mode via `qaText`; identity is (block, opening sentence),
  because the reviewer is stetting the block, not a score; evidence carries the grade, the ease
  and **the worst sentence**, so the ticket quotes prose instead of a number.
- **Findings UI (D140):** one **Hard-to-read block** rule box; each wrapped card shows the grade
  and ease message, the worst sentence and grade, and the block selector.

### 4. Copy diff — reference document vs page

- One input: a reference document (paste or `.txt`/`.md`), optionally narrowed by a page
  selection. The surgical case — select one paragraph, paste one paragraph — is the small case
  of the same tool.
- Normalise whitespace and line breaks before comparing, or every diff is noise.
- **Sections align by word overlap, unordered**: a briefing document's section order is not the
  rendered order, so an order-preserving alignment would mispair everything after the first
  reorder. The score is how much of the section appears in the candidate block (not a
  max()-denominator similarity, which penalises a long paragraph that contains the whole
  section). **Every paragraph on the page is a candidate**, up to 800; past that the result says
  it was truncated rather than silently comparing the top of the page. Sentences inside a pair
  align with a fuzzy LCS (token overlap ≥ 0.4), then each pair is word-diffed. A per-sentence row
  is what the reviewer triages and what a developer can act on; a flat word list is neither.
- **Case-sensitive**, with a casing-only difference given its own muteable rule; whitespace
  always normalised. Warn when a section does not match the page closely or is much longer —
  a diff of the wrong passage is worse than no diff.
- A reference section with no page counterpart becomes a **not on this page** row. Extra page
  blocks are counted in a note, never raised: navigation and footer copy legitimately omit
  themselves from a briefing document.
- **Built (tranche 3):** the panel is the workspace — the diff runs side by side at up to 90% of
  the viewport. Findings use the Accessibility layout (D137): rule boxes with sticky headers
  (`Wording differs`, `Capitalisation only`) and wrapped outlined cards whose Current / Proposed
  lines wrap in full, with actions on their own row. **"+" accumulates comparisons and Run diffs
  all of them**, which is what puts several documents in one subtask. Identity is (sentence,
  expected sentence), so decisions survive a re-run and two references that disagree produce two
  rows. "View on page" previews the row under the review cursor and collapses the panel;
  comparisons are page-session state, nothing is written to the host site's storage.
- **Not built:** manual section mapping for reordered documents (unmatched sections are reported
  rather than guessed), DOCX import (`mammoth`), PDF import.
- **Effort:** ~2–4 days.

### 5. Copy doc review — merged into #4

Its block alignment is the section alignment in #4, and its diff view is the same one. Keeping
them apart would have meant two front ends over one engine.

### 6. Active recursive link checker

- **Extension only.** The service worker reads cross-origin responses without CORS; a
  page-world `no-cors` fetch returns an opaque response with no status.
- **Probe:** `HEAD` with a 5 s `AbortController` timeout, concurrency 5, total cap ~500 URLs.
  On 405/501 retry once with `GET`, read the status and **cancel the body**.
- **Recursion:** **depth 2 by default** (configurable 1–2), page cap **20**, hard bail-out. Every link found
  is checked regardless of origin; only pages on the site under review are followed.
- **Dedupe** by normalised URL using `src/shared/urlNormalize.js`.
- **HTML parsing** happens in the offscreen document (`DOM_PARSER`) on Chrome and in the
  background page on Firefox.
- **Classification:**

  | Result | Shown as |
  | --- | --- |
  | 2xx | OK |
  | 3xx (followed) | OK, with redirect target |
  | 401 / 403 | **Unverified — needs sign-in**, surfaced, not counted broken |
  | 404 / 410 | Broken |
  | 5xx / 429 | Server error / rate-limited |
  | DNS or network failure | Unreachable |
  | Timeout | Timed out |

- Cancellable, with live progress. Results are findings, not a separate report.
- No cookies are required or sent; an authenticated link is reported as unverified and
  assessed manually.
- **Findings UI (D140):** grouped by classification (Broken link, Server error, Rate-limited
  link, Unreachable link, Timed-out link, Unverified link), each in a severity-tinted box with
  wrapped cards leading with the URL and the HTTP status/failure note.

### 7. Missing assets

- Iterate `img`, `source`, `video`, `audio`, `link[rel=stylesheet]`, `script`.
- Signals: `complete === true && naturalWidth === 0` (images), resource-timing
  `responseStatus` 404/410 where available, `src` empty or whitespace.
- Skip `loading="lazy"` images that have not loaded (`naturalWidth === 0 && complete === false`)
  — they are not missing, they are not fetched yet.
- **CSS background images behind a toggle.** `getComputedStyle` per element is O(n) and slow
  on large DOMs; the toggle makes the cost explicit. Probe with `new Image()` only for
  elements that report a `background-image`.
- **Findings UI (D140):** grouped by asset type (**Missing image**, **Missing media**,
  **Missing stylesheet**); wrapped cards lead with the filename, show the failure reason and
  keep the URL as the selector.

### 8. Accessibility (WCAG 2.2)

- **Engine:** `axe-core` 4.14.0 (MPL-2.0), approved.
- axe-core is plain JS, not WASM, so the CSP entry is irrelevant to it; unlike Harper it
  needs a live DOM with computed styles, so it runs in the extension's content script
  (isolated world), not the offscreen document and not the page world.
- Configure for WCAG 2.2 A/AA (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`);
  do not dump raw axe JSON. The worker sends the rule facts, element markup, failure
  summaries, trimmed check data (contrast ratio, colours, text size), WCAG tags, help URLs
  and `incomplete` counts; CONTRACTS owns the `axe-result` wire shape (D115).
- **Findings:** each rule is one severity-tinted group box — light wash header strip on top,
  fainter tinted interior, darker severity-coloured outer border — with one outlined white
  issue card per affected element below it (D119/D120). The header states the plain-language
  title with element count, impact marker, aggregated shared evidence (e.g. contrast ratios
  and required ratio), WCAG reference and *Learn more* link; it carries no action. Each issue card leads with a human element label, then the reason (with colour
  swatches beside contrast hex codes) and a single muted truncated monospaced selector, with
  *Locate on Page*, *Add to ticket* (or *Remove from ticket*) and *Leave as is* actions. The
  full selector stays in the detail bar, accessible name and ticket. Per-node decisions remain
  (Q15), keyed by rule + selector + occurrence; clicking a row outlines and scrolls to the
  element on the page and keeps the dock open. There is no per-node *Create ticket*; each tool's **Scan** opens its scan wizard (D125/D141): a helper paragraph at the top states the steps (fill in Ticket and Continue to scan, run Scan and use Add to ticket for findings to include, then Review ticket and Send to Jira), the Ticket accordion defines the ticket, Scan stages findings, **Review ticket** opens the editable form and **Send to Jira** creates it. The workspace's static **View Ticket** control opens the read-only actual-ticket overlay.
- **Summary and honesty:** the headline counts elements across rules (`5 elements across 2
  rules`); clean is `No automated accessibility issues found` with the manual-review
  caveat. `incomplete` results are reported as elements needing manual review, never as
  violations. Details states axe-core version, rules run, WCAG tags, manual-review count
  and a truncation note when the 20-nodes-per-rule / 150-findings caps bite.
- **Borrow Sa11y's register for the fix copy** — plain words, who is affected, what to
  change — rather than axe's developer-facing phrasing. `qaAccessibility.js` owns the
  rule-title/fix map, with axe `help` and failure summary as fallback.
- **Evidence stays readable (D117/D119/D120).** Reasons wrap in full and colour values carry
  swatches; no native `title` tooltips on accessibility rows or rule headers. Error and
  warning groups use distinct red/amber wash, tint and border tokens so the header, cards and
  box separate visually while the severity text states the exact level. The selector is
  one truncated muted line in the issue card, with the full selector in the detail bar,
  accessible name and ticket. Name-required rules with no usable name say so in plain words
  rather than using the selector as the label, and `label-content-name-mismatch` shows
  `Visible text “…” · Accessible name “…”`.
- **Locate on Page and Hide Sidebar (D117/D118/D143).** Every element row has a visible
  *Locate on Page* control alongside row-click. Locating is a pressed toggle: the outline is
  drawn just outside the element with no fill and the label sits clear of the text; a second
  click clears it and clicking another row moves it. Esc clears the highlight first and closes
  the detail bar second. The dock is never hidden for an ordinary in-flow element — the
  covered check runs only after scrolling settles — and auto-hides only when the element
  genuinely cannot sit beside the dock (a too-wide or unshiftable widget), showing a top-centre
  status toast plus the bottom-right *Show Sidebar* control without losing the workspace or
  run. The workspace bar also offers **Hide Sidebar** directly; hiding releases the reserved
  page width and fixed-widget shift so the page uses the full width, and *Show Sidebar*
  restores the same workspace and layout.
- **Hierarchy and density (D117).** Severity appears once per rule (text-only marker, not a
  button look-alike); the rule meta carries only WCAG + *Learn more ↗*; counts are not
  repeated in the header meta. The manual-review line is a single muted coverage sentence,
  with the rule list no longer dumped into the warning note. A `More below ↓` cue appears
  when the findings list overflows; row buttons are 28 px tall (minimum target 24 px).
- **The ticket body** groups kept findings by rule title with rule id, WCAG criterion,
  impact, help and fix, then lists each element's label, selector and reason.
- **The QA dock is scanned too.** The harness runs the tool with the dock open and asserts
  no finding targets the dock itself.

### 9. Additional screenshot/comment when status = additional rework

- On transition to a configured status: re-capture the page, attach the screenshot, add a
  comment naming the reviewer and the transition.
- **Capture timing is the constraint.** The transition can be observed by a Forge product
  event, but a screenshot can only be taken in a browser at the moment the reviewer is on the
  page. Therefore:
  - transition made **in the overlay** → capture is immediate and labelled "captured at the
    time of the change";
  - transition made **in Jira's UI** → comment and status automation can happen, but the
    screenshot is deferred until the reviewer next opens the page and is labelled "captured
    when the page was next opened".
- Configured per canvas (the status that means "additional rework").

### 10. Status automation — subtask with screenshot

- On the same trigger, create a sub-task in the project's sub-task issue type, with the
  screenshot and a link back to the parent.
- Requires the project to define a sub-task issue type; if it does not, degrade to a comment
  and say so.
- Configuration lives on the existing project settings page (Jira app settings).
- Same screenshot-timing constraint as #9.

### 11. Capture context — already built

- `src/bookmarklet/captureContext.js`, normalised in `src/lib/metadataModel.js`, stored in
  the issue property.
- Records element `tag`/`htmlSnippet`/`styles`, `viewport {width, height, devicePixelRatio}`
  and `environment {browser, os, userAgent}`, on create and on pin move.
- **The viewport is the one at the moment the pin was dropped**, not the viewport at the
  time someone opens the ticket.
- **Display:** one compact line in the ticket description, alongside the page link —
  `Viewport 1440 × 900 @ 2× · Chrome on macOS`. **No separate issue-panel section:** the
  property already holds it machine-readably, and repeating it in the panel is duplication.
- Nothing else to build; the description line is an addition to `buildIssueDescription`.

### 12. Passive network capture

- `PerformanceObserver` on `resource` entries with `buffered: true`, so entries recorded
  before the overlay opened are still visible.
- Status from `PerformanceResourceTiming.responseStatus` (Chrome/Edge 109+, Firefox 129+,
  Safari 16.4+). Cross-origin responses report `0` unless the server sends
  `Timing-Allow-Origin` — `0` renders as **unknown**, never "fine" and never "broken".
- No monkey-patching of `fetch`/`XMLHttpRequest`, so nothing on the host page can break.
- Also feeds the size tier of #13.

- **Findings UI (D140):** grouped into **Client error (4xx)** and **Server error (5xx)** boxes;
  wrapped cards lead with the request URL and show the HTTP status and initiator type.

### 13. Large asset identifier

Tiered, cheapest first:

| Tier | Source | Cost |
| --- | --- | --- |
| 1 | `PerformanceResourceTiming` (`transferSize`, `decodedBodySize`) for the URL | none |
| 2 | `HEAD` → `Content-Length`, `Content-Type` | 1 request |
| 3 | Ranged `GET bytes=0-0` → `Content-Range: bytes 0-0/12345` | ~1 byte |
| 4 | Full fetch + trial re-encode | flagged candidates only |

- If a probe returns 200 despite `Range`, **cancel the body after headers**. "Size unknown"
  is a displayed state, not a zero.
- `fastimage` is not needed: dimensions come from `naturalWidth`/`naturalHeight`, which is
  the decoded size and more reliable than sniffing bytes.
- **Heuristics:**
  - *Oversized:* `naturalWidth > clientWidth × DPR × 2` (tunable). 1.25 flags every responsive
    image at its smallest breakpoint and produces noise.
  - *Suspiciously heavy:* bytes-per-pixel **format-aware** — JPEG photos run ~0.1–0.3 B/px;
    PNG graphics legitimately run much higher. A single 0.5 threshold flags every screenshot.
  - *Wrong format:* large photographic image served as PNG.
  - *Under-compressed:* trial re-encode at **quality 75**, report "~N% smaller at q75", never
    a bare percentage.
- **Skip:** `naturalWidth === 0` (not loaded), `clientWidth === 0` (hidden), SVG (B/px is
  meaningless), animated GIF (re-encode is misleading).
- **`srcset`/`<picture>`:** report the source the browser chose, and say so — the author may
  have supplied a smaller candidate the browser declined.
- **`object-fit: cover`:** deliberately cropped; note it rather than calling it oversized.
- **Re-encode guards:** cap ~25 MP and ~10 MB (decoding a huge image can OOM the offscreen
  document); one codec (mozjpeg for JPEG, WebP for the rest).
- **Every finding names the fix:** "serve WebP", "render at 640 px", "compress at q75".
- **Findings UI (D138):** each `(image, rule)` pair is one finding (`oversized` / `heavy`),
  grouped in severity-tinted rule boxes with sticky headers (label, asset count, Warning chip,
  category and explanation) and wrapped outlined cards leading with the filename, then the
  reason and named fix, with the URL as selector and actions on their own row. Summary reads
  `N issues across R rules`.
- **Locate on Page (D139/D143):** each finding records the scanned `<img>` (unique id or
  nth-of-type path in `evidence.selector`, plus the asset URL). The card's **Locate on Page**
  toggle and a card click outline and scroll to that image, label it with the filename, hide
  the dock only on a genuine post-scroll covered verdict with the toast and **Show Sidebar**
  restore, and fall back to matching the image by asset URL if the path went stale. The
  visible selector remains the asset URL.

### 14. Style guide checker

Renamed from "colour checker": it checks **brand consistency**, not accessibility. Contrast
stays with tool #8.

- **Findings UI (D140):** grouped by token kind (**Colour outside the style guide**, **Font
  outside the style guide**, **Font size outside the style guide**); wrapped cards lead with
  the token label and value, show the count of elements and the first target selector.

- **Checks:** colours (text, background, border), font families, and the type scale
  (size / weight / line-height) against a configured style guide.
- **Config, per canvas** — brands are per client, not per installation. Two input forms:
  1. **Paste the `:root` block.** Design tokens as CSS custom properties; colours and font
     stacks are parsed out. Lowest friction, and most teams already have tokens.
  2. **Paste a plain list.** Hexes one per line, font families one per line.

  **Built so far (v1): the page's own `:root` tokens.** The scan reads the custom properties
  the page declares and compares computed colours, font families and type sizes against them.
  No configuration is needed, and a page that declares nothing is reported as "No tokens
  declared" rather than silently passing. The explicit per-canvas guide (1 and 2 above) is the
  next step, because a page can declare only a subset of the brand.
- **Fonts:** computed `font-family` is the declared stack, not the rendered font. Match the
  first family, allow the guide's family anywhere in the stack, and use
  `document.fonts.check()` to report a brand font that failed to load and is rendering a
  fallback — that finding is often worth more than the colour drift.
- **Report the element that sets a value, not its descendants.** Compare against the parent's
  computed value and flag only where it changes, or one off-brand colour becomes two hundred
  findings.
- **Skip:** transparent and `currentColor` values, UA-styled form controls, and colours inside
  raster images or external SVGs (canvas taint — only inline SVG `fill`/`stroke` is readable).
- **Alpha:** v1 compares raw values and allows alpha entries in the guide. Dark mode changes
  the rendering, so state which scheme was checked.
- **Deep scan (toggle, off by default):** pseudo-elements, gradients, spacing and radii.
  Pseudo-elements double the style-read cost; spacing is context-dependent noise.
- **Cost:** one `getComputedStyle` pass over the DOM — fine for a few thousand elements, so
  cap and skip invisible nodes.
- **Effort:** 2.5–3.5 days.

### 15. Page syntax / hygiene linter

- **Findings UI (D140):** one severity-tinted box per hygiene rule (Missing page language,
  Duplicate id, Skipped heading level, Deprecated element, Inline event handler, javascript:
  link, Unlabelled form field, Broken in-page anchor); wrapped cards show the rule message
  with the target as selector.

- The live DOM has already been repaired by the browser, so **true HTML validation is not
  possible** from it. What can be checked is hygiene:
  - duplicate `id`s;
  - invalid nesting (`div` inside `p`, block inside inline);
  - missing `lang` on `<html>`;
  - heading order (skipped levels);
  - deprecated tags/attributes (`<center>`, `<font>`, `<marquee>`, `align`, `bgcolor`);
  - inline event handlers (`onclick=`);
  - `javascript:` hrefs;
  - forms without labels;
  - broken in-page anchors (`href="#x"` with no matching id).
- Fetching the raw HTML through the service worker would allow real validation, but that is a
  **different document** (server HTML, not the live DOM) and should be labelled as such if
  added later.

---

## Shared components to build

| Component | Notes |
| --- | --- |
| Offscreen WASM host | Lazy instantiation per engine, memory budget, restart on crash, reports restarts to dependent tools |
| SW fetch layer | HEAD / ranged GET / body cancel / timeout / concurrency; one global queue with per-tool quotas |
| DOM extractors | Text blocks, images, links, computed styles; each run extracts its own, caches within the run |
| Findings store | Keyed by `tool + canonical URL + run id`; states not-run / running / done / error |
| Findings UI | Filters (broken / unverified / ok), "raise as pin", per-tool Run and Cancel |
| Config | Per-canvas ignore lists, thresholds, rework status, optional palette |

## Decisions settled (2026-11-06)

| Question | Decision |
| --- | --- |
| Accessibility engine | `axe-core` 4.14.0 (MPL-2.0). Sa11y rejected on licence |
| Spelling engine | `nspell` + `dictionary-en` (~600 KB). **Harper rejected**: 19.9 MB WASM for a capability now available in ~1 MB |
| Style rules | Curated `write-good` set, individually toggleable, passive voice off by default. No deep grammar — the UI says "style" |
| Grammar rules | Our own ~20-rule engine with stable ids and toggles; taxonomy and word lists borrowed from `opengrammer` (MIT, attributed), code not vendored; `compromise` for POS tagging |
| Colour checker | Renamed **Style guide checker**; v1 checks colours, font families and type scale, configured from a `:root` paste or a plain list |
| Default crawl depth | **2**, configurable 1–2 |
| Capture-context display | One line in the ticket **description** (viewport at pin-drop time); **no** issue-panel section |
| Results surface | Injected overlay only; **user-selectable width** (default 480, clamp 320–720, applied on release) |
| DOCX import | Not in v1 |

Nothing is waiting on a decision now; what remains is build order.

## Explicitly not planned

- **Grammar/validation as a service** — text would leave the browser, against the no-egress rule.
- **Server-side link checking** — requests from Atlassian IPs read as an attack and break the
  no-third-party-service rule.
- **True HTML syntax validation** — the browser has already normalised the DOM.
