# DECISIONS.md

Single decision log for JiraTack. Every open and resolved decision appears exactly once, with an ID, status, resolution, and where it applies.

**Precedence:** Where SPEC.md, CONTRACTS.md, or BUILD_PLAN.md mention a decision, this document is authoritative. Amend this file first when a decision changes, then update downstream references in a follow-up commit.

---

## Resolved

### D8 — Canvas-token-in-bookmarklet auth model

**Status:** Resolved (2026-10-22)
**Resolution:** Two-token model. Canvas token (30-day TTL, embedded in bookmarklet URL, carries scope). Session JWT (8-hour TTL, HS256, stored in `sessionStorage`). Two scopes: `create` and `view`.

**Amended 2026-12-26 — vestigial `universal` scope removed.** `create`, `view` and `guest_create` are the only session scopes; every web-trigger allowlist and SDK write check now names exactly those values. `canvasId: "universal"` remains the launcher-mode marker only (D43/D97). The obsolete `config.webtriggerUrls` fallback was also removed; URLs come from `webTrigger.getUrl`.
**Rejected alternatives:** Popup-based re-auth every session; opaque session tokens requiring KVS lookup per call.
**Applies to:** SPEC §5, ARCHITECTURE §3–§4, CONTRACTS §2, CONTRACTS §3.

### D9 — Pin visibility and canvas permission model

**Status:** Resolved (2026-10-23)
**Superseded in part by D18:** the custom-field index and the description-marker recovery described below no longer exist. Pin data now lives in `com.jiratack.metadata` and the `jiratack` label, and there is no recovery path. The permission model in this decision — `permittedProjects` in the JWT and the `viewPermissionMode` setting — remains current.
**Resolution:** Three-part solution.

1. **Permission list embedded in JWT.** At token issuance, the resolver queries the viewer's browse-accessible projects via `asUser().requestJira('/rest/api/3/project/search?action=browse&maxResults=100')`. The list (or `"*"` if the viewer has 100+ projects) is embedded in the JWT as `permittedProjects`. At request time, `getPinsForCanvasAndUrl` filters pins by comparing each pin's project against `permittedProjects`. No permission check at webtrigger time — the check happened once at issuance.

**Amended 2026-12-23 — S3-03:** `computePermittedProjects` now pages the browse search to completion (100 per page, up to 50 pages) and never collapses a full page to `"*"`. If the installation somehow exceeds the pagination cap it fails closed (`INTERNAL`). Only `viewPermissionMode: "open"` yields `"*"`.

**Amended 2026-12-23 — S2-03:** `createIssue` no longer treats the `permittedProjects` snapshot as the authority for a `create`-scope token. Project authorisation goes through `projectIsAllowed(projectKey, claims, { requireLive: true })`: `"*"` remains allow-all and a missing/non-array claim fails closed, but otherwise the action asks Jira live for `CREATE_ISSUES` (`userCanCreateIn`) even when the project is in the snapshot, refusing access revoked after issuance. If the permission service is unavailable, snapshot membership is the fallback; `view` tokens remain claim-held within the 90-day token bound (D29).

**Amended 2026-12-24 — S1-04:** an absent, corrupt or wrong-shaped `permittedProjectsJson` / `permittedCanvasKeysJson` on a user or guest token record now mints empty arrays (`[]`), never `"*"` or `"all"`, matching the canvas branch. Only an explicit `"*"` grants all projects and only an explicit `"all"` grants all canvases.

2. **Global admin setting `viewPermissionMode`** controls behavior: `per_user_projects` (default) uses the permission-list mechanism above; `open` sets `permittedProjects: "*"` for all viewers, so anyone with a bookmarklet sees all pins in the canvas regardless of project access. `open` is for the rare case where a canvas must be reviewable by someone without Jira project access (external stakeholder, agency, etc.).

3. **Hybrid pin storage with recovery.** The four custom fields (`JiraTack Canvas`, `Page URL`, `Pin Position`, `Pinned Selector`) remain the primary query index — the overlay, dashboard, and all JQL queries read from them. Additionally, every ticket's description receives an ADF marker paragraph containing a JSON blob with the same four values. If a project move drops the custom fields (team-managed targets, or company-managed targets with unmapped screens), the description marker survives. The admin can run `recoverPinsFromDescriptions` on demand to repopulate the fields from the marker.

**Moved-ticket behavior (restricted mode, `per_user_projects`):** A ticket moved from Project A to Project B stays in the canvas. Viewers with BROWSE on B (regardless of A) continue to see the pin. Viewers without BROWSE on B stop seeing it. No phantom canvases, no re-pinning, no orphaned pins — unless the fields were dropped by Jira on move, in which case the description marker preserves the data until recovery runs.

**Documented limitations:**

- Issue-level security (specific issues hidden within an accessible project) is not filterable at webtrigger time. Pins for such issues are visible to viewers with project access. Rare; documented.
- If the viewer gains project access mid-session (JWT ≤ 8h), their `permittedProjects` claim is stale until JWT refresh.
- If a user edits or deletes the description marker, recovery cannot repopulate that ticket's fields.

**Rejected alternatives:** Per-request KVS permission lookup (contradicts D11, adds latency); single-project canvas binding with moved pins leaving the canvas (breaks continuity); auto-creating canvases on move (produces phantom clutter, no clear audience for the new canvas's permissions).

**Applies to:** SPEC §5.2, §9, §11, §18, CONTRACTS §1.2, §2.2, §3.2, §3.3, §4.1, §4.6, §8.4, §10.1, BUILD_PLAN §4, §5, §6, §9.

### D11 — Revocation lag on `createIssue`

**Status:** Resolved (2026-10-23)
**Resolution:** Accept 8-hour lag. `createIssue` and other write actions validate the JWT scope and signature but do not re-check the canvas-token record. Revocation is effective within one JWT lifetime (≤8h). "Regenerate bookmarklet" revokes the old token for new exchanges but does not invalidate live JWTs.
**Mitigation:** Admin UI documents the lag. v1.1 can add per-call KVS check on write actions if customer demand requires.
**Rejected alternative:** Per-call KVS read. Requires KVS schema change to expose token ID in JWT, adds cost and latency.
**Correction (2026-10-31):** the `must_be_missing` compare-and-set named above was **not** in force. The current `@forge/kvs` API exposes `keyPolicy: 'FAIL_IF_EXISTS'`, not the older `{ version: { type: 'must_be_missing' } }` shape, so the call silently degraded to a plain overwrite. The signing secret now uses `keyPolicy` (`src/lib/kvs.js`), and the audit found no other call site relying on the wrong option.
**Applies to:** SPEC §5.5, §18, CONTRACTS §3.3.

### D15 — Inline editing scope and guest edit rights

**Status:** Resolved (2026-10-27)
**Amended by D18:** the description marker no longer exists; description edits preserve the `[JiraTack…]` header, the console block, and the page footer instead of a marker paragraph. Everything else below stands.
**Resolution:** Card inline editing covers status, priority, assignee, summary, and description. Summary edits keep the `[JiraTack]` prefix (idempotent re-add). Description edits replace only the user-authored body; the server preserves the `[JiraTack…]` header, console block, and page footer verbatim. Guest links (`guest_create`) may edit existing pins on their permitted canvases with the same field set; guest assignee targets must be licensed JiraTack users. All `updateIssue`/`getTransitions` calls first verify the issue carries the `jiratack` label and passes `canAccessProject` + `canAccessCanvas` for every scope. Post-create, the SDK silently refetches the canvas once (single retry) and merges the new key's full pin record in place, with no list rebuild; a pending hydration is cancelled if the user edits that card first.
**Amended 2026-12-09 — write order and partial states (H-6).** `updateIssue` applies the field PUT before the status transition, so a field the server rejects cannot leave a status change behind with nothing to report it. When a combined request's transition then fails, the error says "The other changes were already applied." and carries `details.partialUpdate = { appliedFields, failed: "statusId" }`. The inline editor sends one field per call, so this governs combined API requests only; authorisation and field semantics are unchanged (CONTRACTS §3.5).

**Rejected alternatives:** Full-ADF replacement from the client (a bug could wipe the pin marker); summary/description read-only with "Edit in Jira" (weaker loop); guests create-only (rejected per user request).
**Applies to:** SPEC §15, CONTRACTS §3.4, §3.5, §3.6.

### D16 — Runs on Atlassian eligibility

**Status:** Resolved (2026-10-27)
**Resolution:** The app is intentionally not Runs-on-Atlassian eligible. The unused `external.fetch.backend` egress declaration (`*.atlassian.net`) was removed from the manifest since the backend makes no external fetch calls. The three webtrigger modules stay `type: dynamic` because the product requires per-request dynamic responses (pin JSON, session JWTs, SDK bundle, installer page); static webtriggers only return manifest-declared fixed bodies and cannot serve these. No further action; the badge only matters for a future Marketplace listing.
**Rejected alternatives:** Migrating to static webtriggers (breaks the bookmarklet API/SDK/installer architecture and all existing bookmark URLs).
**Applies to:** CONTRACTS §10.1.

### D17 — Dual layout modes (push vs fit)

**Status:** Resolved (2026-10-27, rewritten 2026-11-22 after the third-party-widget fixes)

**Resolution:** The right-hand panel offers two layout modes, switched in its own row, remembered in `sessionStorage` (default Actual size). **Actual size (push)** reserves the panel's width with an `html` margin-right plus a `!important` style element (some sites set `html { margin: 0 !important }` and would win over an inline margin alone), narrowing a fixed-width body to match; fixed page elements that would sit under the panel are moved aside by the fixed-element shifter. **Fit page** sets `zoom` on `body` — never `transform: scale()`, which makes the transformed body the containing block for `position: fixed` descendants and puts a site's chat widget at the bottom of the document, off-screen — with a floor of 0.5, falling back to push below it; engines without `zoom` keep the transform and accept that fixed widgets move with the page. The panel width used by both is the width of whichever panel is actually open (the QA dock at its dragged width, else the ticket sidebar); opening, closing or resizing the dock re-applies the layout. The shifter moves only the outermost fixed element (chat tools nest container/bubble/badge layers and the offsets compound), with a class rule rather than an inline `!important` (the site's inline styles must keep their priority), measures the *unshifted* geometry so the decision cannot oscillate, never unshifts on a layout change, and its decision is one pure function (`nextShiftState`) with unit tests; full-viewport fixed layers are never shifted (D121). `zoom` over `transform` was measured, not guessed: `transform: scale(0.8)` moved a fixed element from viewport top 709 to top 2336; `zoom: 0.8` kept it at 725.

**Rejected alternatives:** a single mode (push covers rigid pages; fit alone forces small text on everyone); `transform: scale()` for fit (breaks `position: fixed` widgets — measured); per-site CSS overrides (fragile); shifting every fixed element (compounds on nested layers — measured); an inline `!important` translate (overrides the site's own positioning); unshifting on resize (our own layout nudges made every toggle move widgets twice — caught in the wild).

**Applies to:** SPEC §6.4, TEST_PLAN §7.17; `src/bookmarklet/{layout,fitScale,fixedShift}.js`.

### D18 — Issue-property metadata, ADF descriptions, additive labels

**Status:** Resolved (2026-10-28)
**Amended by D27:** the property gained an optional `bindingId` field linking a guest ticket to its reviewer binding. D27 also authorises a one-off deterministic backfill, which is narrower than this decision's "no backfill" rule.
**Resolution:** Machine-readable pin data lives in the Jira issue property `com.jiratack.metadata` (`{ guest?, pin: { canvas, url, position, selector }, version: 1 }`). Descriptions are human-readable ADF only: a bold `[JiraTack Guest: Name]`/`[JiraTack]` header, the user body, an optional console-output code block, and a footer link to the page. Every ticket gets the `jiratack` label; guest tickets also get `jiratack-guest`, so all existing `labels = "jiratack"` queries keep working. Reads use the enhanced search `properties` request parameter and filter canvas/url in memory. Custom-field provisioning, the description marker, recovery, and all migration/regex logic are removed (dev-only; no backfill, so pre-existing dev tickets without the property no longer appear). The issue panel reads the property and renders guest identity, pin data, and the screenshot (resolver returns a base64 data URL).
**Rejected alternatives:** Keeping the marker as a recovery backup (unnecessary once the property is authoritative); custom fields for JQL (dropped in favour of in-memory filtering); lazy regex migration (removed per the dev-only decision); exclusive `jiratack-guest` label (would break every read query).
**Amended 2026-12-24 — S9-05:** `serializeInline` flattens any unknown inline node (mention, emoji, inline card) to a text node using its `text` (or omits it when empty) instead of recursing into the block serialiser, so a paragraph can never be nested inside a paragraph.

**Applies to:** SPEC §4, ARCHITECTURE §2, CONTRACTS §3.2, §3.3, §3.5, §4.6, §7.6, §8.4; AGENTS.md; TEST_PLAN §7.19. Canvas-exact JQL (dashboard "Review All Tickets") is enabled by a `jira:entityProperty` module indexing `com.jiratack.metadata.pin.canvas` as the `jiratackCanvas` search alias.

### D19 — Per-operation authorisation (security review remediation)

**Status:** Resolved (2026-10-28)
**Amended by D21:** `createCanvas` is **admin-only**, not seat-licensed. D21 closed the gap where it appeared in the seat-licensed list below; the resolver uses `requireAdmin` and the web trigger uses `requireAdminClaims`.
**Amended by D26:** newly minted guest tokens now live 72 hours, not 365 days. Existing records keep their original expiry; see D26 for the grandfathering rule.
**Resolution:** Because `jira:globalPage` and the project-settings page are open to every logged-in site user, hiding a control is not authorisation — every privileged resolver now enforces `requireAdmin(context)` server-side (`src/lib/access.js`, which prefers `context.userAccess.isAdmin` and falls back to an `ADMINISTER` permission lookup). Admin-only: `get/setInstallationConfig`, `get/setProjectConfig`, `list/revokeCanvasToken`, `delete/archiveCanvas`, `createCanvas`. **Seat-licensed** (any user holding a JiraTack seat): `generateCanvasToken`, `generateUserToken`, `generateGuestToken`, `dashboardAggregate`, panel reads. Guest-link minting is deliberately seat-gated, not admin-gated: it is the product's core sharing flow, and the seat is the authorisation boundary. Accepted trade-off: a guest link carries the **issuer's** browse access for the selected canvases, so a seat holder can hand an external reviewer visibility into projects that holder can see — mitigated by canvas scoping and a 365-day expiry, and recorded here rather than left implicit. Token listings return a non-reversible `tokenRef` (SHA-256 prefix) instead of the raw token. `installationConfig` reads now distinguish "not provisioned yet" (defaults) from "unreadable" (throws), so a KVS blip can no longer be persisted back as a default config; writes go through `mutateInstallationConfig` (read and write in one narrow window, with retries) rather than a client round-trip. The signing secret is created with a `must_be_missing` compare-and-set so concurrent cold starts cannot orphan each other's JWTs.
**Amended 2026-12-09 — helper reads are project-scoped too (H-7).** `searchUsers`, `getIssueTypes` and `qaContainer` `op: "list"` now call `canAccessProject(claims.permittedProjects, projectKey)` before touching Jira; a key outside the snapshot (or a missing claim) → `INSUFFICIENT_SCOPE`. Previously a guest link or a seat could enumerate assignable users, issue types and epic titles for any project key, because the checks lived only on writes. This is a read-side extension of per-operation authorisation, not a new claim: `'*'` still allows any key, and `qaContainer` binds keep their existing `projectIsAllowed` gate.

**Amended 2026-12-24 — S3-05:** `dashboardAggregate` now requires a JiraTack seat (`userAccess.hasAccess === false` → `LICENSE_INACTIVE` before any read or write) and returns the installation-wide activity meter only to admins; the dashboard carries global folder names, config flags and usage data, not only the viewer's Jira-visible tickets. Panel reads remain Jira-permission scoped.

**Rejected alternatives:** Page-level Forge `access` scopes as the only control (the dashboard is legitimately a licensed-user surface, not an admin surface — scopes alone would break it); keeping canvas creation admin-only (it is additive and Jira already enforces project create permission); making guest-link minting admin-only (rejected by the app owner — it would block the everyday stakeholder-sharing flow); per-project admin checks for project settings (deferred: project settings stay site-admin-gated for now).
**Known limitation:** revocation is still eventual — a deleted token record blocks new exchanges but a live session JWT remains valid until `exp` (8 h). Mitigated by the SDK auto re-exchanging on `TOKEN_EXPIRED`/`TOKEN_INVALID`; true instant revocation needs a per-request session allowlist (KVS read per call), deferred with D11.
**Applies to:** SPEC §11, CONTRACTS §4.0, §4.5b, §4.5c, §3.2, §3.3; TEST_PLAN §2.20.

### D20 — Screenshot transport and URL-scheme allowlist

**Status:** Resolved (2026-10-29)
**Resolution:** Screenshots no longer transit the web trigger as one base64 field. The client keeps the existing 800px webp capture, then uploads base64 chunks (≤200 KiB each) via `beginScreenshotUpload` + `uploadScreenshotChunk`; the app stores them in KVS under a random `uploadId` bound to the JWT subject with a 15-minute TTL. `createIssue` receives only `screenshotUploadId`, assembles the chunks, attaches to Jira, and deletes them. Rationale: the web-trigger body ceiling is community-measured at ~5 MiB and undocumented, while a KVS value is capped at 240 KiB — a single payload is therefore both risky and unstoreable. Separately, every stored or user-supplied URL that reaches an `href` or `location.href` is validated to `http(s)` by `src/shared/safeUrl.js`, and `createIssue` rejects non-http(s) URLs; this closes a stored-XSS vector where a crafted pin URL could execute via a `javascript:` scheme in the Jira dashboard or the host page.
**Rejected alternatives:** Pre-signed upload URLs (Forge exposes none to third-party browser clients); writing directly to Forge Storage from the page (backend-only); client-side size capping alone (still one oversized request; no identifier seam for the extension).
**Known limitations:** bytes still transit Forge, in small pieces; chunk upload is sequential; the ~5 MiB ceiling is community-measured rather than documented; uploads abandoned by the client rely on TTL cleanup.
**Applies to:** SPEC §7.6, §12.1, CONTRACTS §3.3, §3.3b; TEST_PLAN §2.21.

### D21 — Admin enforcement in web triggers via an issuance-bound claim

**Status:** Resolved (2026-10-29)
**Resolution:** A web trigger has no user identity, so `api.asUser()` cannot be used there (an explicit AGENTS.md constraint) and a live `ADMINISTER` lookup is impossible. Admin-dependent web-trigger actions therefore enforce an `isAdmin` claim that is resolved at token issuance in resolver context (`userAccess.isAdmin`, falling back to `mypermissions?permissions=ADMINISTER`), persisted in the token record, and copied into every session JWT for canvas/user tokens; guest tokens are always `false`. `createCanvas` is admin-only in both the web trigger (`requireAdminClaims`, before business logic) and the dashboard resolver (`requireAdmin`), closing the gap where a `create` scope was mistaken for admin rights. Missing claim ⇒ treated as non-admin (fail closed).
**Rejected alternatives:** Calling `asUser()` from the web trigger (impossible — no user identity, and forbidden); a per-request KVS admin allowlist keyed by `sub` (still cannot distinguish a legitimate admin from a token holder, and adds a read per call); leaving the resolver path open (would make the web-trigger check bypassable).
**Known limitations:** Admin status is a point-in-time claim, so a demotion takes effect only on the next token issuance or session expiry (≤8 h, consistent with D9/D11). Tokens issued before this decision carry no claim and cannot create canvases until re-issued.
**Applies to:** SPEC §7.2, §11, CONTRACTS §2.2, §3.9, §4.0; TEST_PLAN §2.20.

### D22 — Delivery channel under host-page CSP

**Status:** Resolved (2026-10-30)
**Resolution:** Measured on 2026-10-29/30 in Chromium against live sites by injecting the real deployed SDK web trigger as a `<script src>`. The bookmarklet remains the shipped, no-install client. Strict-CSP sites block the external SDK: `github.com`, `developer.mozilla.org`, `en.wikipedia.org` and `accounts.google.com` (the last also blocks earlier, on Trusted Types, because its policy requires `TrustedScriptURL`). Permissive sites load normally: `example.com`, `www.shopify.com`, `login.salesforce.com`, `www.theguardian.com`, `www.w3.org`. At the time of measurement the failure was silent; the bootstrap now detects `onerror`, a synchronous Trusted Types throw, a loaded-but-uninitialised script, and a 15-second timeout, and shows the user a reason instead of a vanishing spinner.

A content-script browser extension is adopted as the CSP-resilient channel. Programmatic extension injection is not subject to the page's `script-src`; overlay DOM and `fetch` to the web trigger are governed by the extension's own policy and `host_permissions`. (Amended in D32: the injection targets the page's world, not an isolated one, because shipped behaviour depends on it.) The bookmarklet is retained for the licensed-user flow and for sites that permit it.

**Amended 2026-11-02 — the two CSP stages were conflated.** Re-measured in Chromium by navigating to a `javascript:` URL and by clicking such a link under a controlled policy. CSP decides **two** questions, and D22 recorded only the second:

1. **Can the bookmarklet run at all?** A `javascript:` URL is adjudicated as inline script. Where `script-src` carries a nonce or hash and no effective `'unsafe-inline'`, the browser refuses to run it, so none of our code exists on the page. Verified live: `github.com` and `developer.mozilla.org` log *"Running the JavaScript URL violates the following Content Security Policy directive 'script-src …'"* and nothing executes. The same shape appears on `mail.google.com`, `outlook.office.com`, `app.asana.com`, `linkedin.com`, `x.com`, `stripe.com`, `paypal.com`, `wellsfargo.com`, `discord.com`, `linear.app`, `linear`, `airbnb.com`. For these the extension remains the only channel; that part of D22 stands.
2. **Can the SDK be delivered?** Only asked where (1) passed. `montefioreeinstein.org` runs the bookmarklet but refuses the external `<script src>`; with no `default-src`/`connect-src`, the fallback fetches and inlines the real 290 KB bundle there (verified live 2026-11-02: `__jiratackInit` is a function). `en.wikipedia.org` also runs the bookmarklet, but its `default-src` allowlist governs `fetch` and excludes our origin, so the bundle cannot be obtained at all — inline, `eval` or otherwise.

The original matrix attributed group 2 to "external SDK blocked" without testing group 1, which made GitHub and Wikipedia look like one class. They are two, and only group 2 is fixable by the loader (D31). The sentence below that an injected inline `<script>` "was itself blocked on github.com and developer.mozilla.org" remains true and is the same fact as group 1: those sites block inline script, so neither the fallback nor the bookmarklet itself can run.

**Rejected alternatives:** Inlining the whole SDK in the bookmarklet (the bundle is 284 KB, far beyond practical `javascript:` URL length; and an injected inline `<script>` was itself blocked on github.com and developer.mozilla.org, so it would not fix the target sites); an iframe popover served from the web trigger (measured blocked twice — `X-Frame-Options: deny` on the web trigger, and `frame-src` on strict sites); a hybrid of the two (inherits both limitations, adds only sites that allow inline but not external scripts); asking customers to add the web trigger origin to `script-src` (requires per-site admin action, unusable for a demo). Note: the "hybrid" was dismissed on the assumption that it added few sites; measurement shows it covers Wikipedia, Montefiore and the enterprise-CMS class, which is why it is adopted in D31.

**Known limitations:** ~~The extension is not built~~ — superseded 2026-11-02: the extension shell now exists and is verified in Chrome (D32). The direction recorded here was correct; the earlier framing of the bookmarklet as the primary channel was not. MV3 forbids remotely hosted code, so the SDK is bundled into the extension rather than fetched. Enterprise extension allowlists can block installation. Firefox content scripts have different injection semantics. Strict-CSP sites are now covered by the extension (D32); the bookmarklet alone still cannot reach them, and its bootstrap explains the failure rather than leaving it silent.

**Amended 2026-10-31 — both channels persist.** The bookmarklet is not a migration bridge to be retired. Both channels ship and persist: the extension is preferred where it can be installed and covers multi-origin and strict-CSP sites; the bookmarklet is the channel for users who cannot install anything — non-Chromium browsers, IT-locked machines, reluctant users. Neither depends on the other for coverage.

**Applies to:** ARCHITECTURE.md §11 (delivery constraints of the shipped client), §12 (known constraints); SPEC.md §6.1 (failure behaviour of the shipped bootstrap). SPEC.md and ARCHITECTURE.md otherwise describe shipped code only; the extension plan itself lives in the business alignment document.

### D23 — Page identity: URL normalisation and reviewer-side match modes

**Status:** Resolved (2026-10-30)
**Resolution:** Three parts, because page identity is inferred and inference is sometimes wrong.

1. **Normalisation is three steps, in order.** (a) Canonicalise: lowercase scheme and host, drop the fragment, drop `jiratack_ticket`/`jiratack_canvas`, strip a trailing slash on a non-root path, sort query parameters. (b) Drop noise: `utm_*` and named trackers (`fbclid`, `gclid`, `msclkid`, `ttclid`, `twclid`, `li_fat_id`, `igshid`, `mc_cid`, `mc_eid`, `_hsenc`, `_hsmi`, `ref`, …); cache-busters (`t`, `ts`, `timestamp`, `cb`, `cachebust`, `nocache`, `rnd`, `random`) when their value is numeric or random-looking; version stamps (`v`, `ver`, `version`) when the value is semver or hash-shaped; and any otherwise-unnamed parameter whose value is a UUID, a 32/40/64-char hex digest, a 10–13 digit epoch, or ≥16 chars of mixed alphanumerics. (c) A **keep-list** overrides (b) by name: `id`, `page`, `q`, `query`, `search`, `filter`, `sort`, `view`, `tab`, `lang`, `locale`, `sku`, `product`, `slug`, `path`, `file`, `doc`, `issue`, `key`, `project`. Without it, `?sku=ABC123456789012345` would be dropped and two products would merge.

   This replaces the previous behaviour of clearing the whole query string, which collapsed every query-addressed page onto one pin set.

2. **Pins store the canonical URL as captured**, query intact, not a lossy normalised form. Identity is derived at read time, so a wrong inference can be corrected without the information having been destroyed. Pins created before this decision lost their query and cannot be recovered; Smart and Whole page still work on them, Exact under-matches. Accepted: pre-launch, no backfill.

3. **The reviewer chooses the match mode; the filer is not asked.** The sidebar's Current Page filter gains `Smart` (heuristic), `Exact` (same query parameters), and `Whole page` (path only), each labelled with the number of pins it would show. The row appears only when the three counts differ — which is never on a URL without a query string — and a rescue button appears in the empty state when a wider mode would reveal pins.

**Rejected alternatives:** A page-match selector in the new-ticket form (puts a query-string decision on the person filing, who cannot know how reviewers will browse, and leaks an implementation concern into the capture flow); per-site or per-origin normalisation rules (invisible inherited state, and the rule belongs to the page, not the installation); a read-time toggle without storing the query (cannot fix a merge after capture, because both pins would share the same stripped URL); keeping the old path-only identity (silently merges every query-addressed page); storing both raw and normalised URLs (redundant once canonical storage is the source and identity is derived).

**Known limitations:** The heuristic can still merge an unnamed parameter with a short meaningful value, and can still split on a random-looking value under a keep-listed name. `Exact` cannot recover a query that was never stored (pre-D23 pins). Counts are computed from the fetched pin set, so a canvas past the 2,000-ticket scan cap may report low counts along with `truncated`.

**Amended 2026-12-24 — S9-04:** parameter sorting uses UTF-16 code-unit order (`<`/`>`), never `localeCompare`, so the shared normaliser is byte-identical across runtimes and host locales.

**Applies to:** SPEC.md §12.1, §10.2, §19; CONTRACTS.md §1.1, §3.2, §6; TEST_PLAN §2.1, §3.13.

### D24 — External reviewer binding model

**Status:** Resolved (2026-10-31).
**Resolution:** An external reviewer is identified by email, claimed at the first pin and accepted **unverified** (`AD A-05`, `PR-03`). A binding is one record per unique reviewer per installation, keyed **globally**:

```text
bindings:<HMAC-SHA256(bindingSecret, normalise(email))>
```

`bindingSecret` is a dedicated, **non-rotating** secret (see D28/S9) — not `sessionSigningSecret`. KVS is already per-installation, so `installationId` is deliberately absent from the key. `normalise(email)` = trim + lowercase; `+tags` are **not** stripped, because two addresses that differ are two reviewers under `PR-03`.

Record: `bindingId` (the HMAC hex), `email` (plaintext, for the admin slot screen per `A-14`), `state` (`issued` | `active` | `revoked`, per `A-08`), `issuedBy` (delegator accountId), `canvasAccess[]`, `firstPinAt`, `lastPinAt`, `pinCount`, `monthKey`, `monthPinCount`, `createdAt`, `revokedAt`, `revokedBy`.

**Identity timing.** A binding is created **lazily at the first pin**, not at link open, because email does not exist before then (`PR-09`). The record is written as `issued` and flips to `active` when the ticket creation succeeds; a failed write leaves it `issued` for reconciliation. Capacity is enforced at first pin.

**Two independent meters, stated once so they cannot be conflated:**

1. **Reviewer slot** — a distinct binding that submitted ≥1 pin in the current billing month (`PR-03`). Governs how many external reviewers an installation may onboard. Consumed at first pin, stays consumed for the month even if the credential is revoked (`PR-11`); inactive bindings drop off at the month boundary (`PR-12`).
2. **Pairing** — a distinct `(inviteToken, installId)` pair, recorded once per browser profile (`A-20`, `A-21`). Capped at **10 per invite token**, channel-agnostic, reset only when the delegator regenerates the link. Not the same counter as reviewer slots, and revoking a pairing does **not** restore pairing capacity.

**Pairing identity and lifecycle (2026-10-31).**

- `pairingId = SHA-256(inviteToken ‖ installId)`; record key `pairings:<pairingId>`.
- `installId` is **32 lowercase hex characters** (16 random bytes, hex-encoded), generated by the installer and cached at `localStorage['jiratack:installId:<appId>']`. It is not a UUID, and no second format is accepted anywhere.
- The bookmarklet carries `inviteToken.installId` in the existing `canvasToken` field; `buildCompositeToken` never emits a trailing dot, and the bare form is valid only for personal/canvas tokens (amended by D113).
- **Legacy = empty string.** A bare invite token (old bookmark, no-JS fallback) uses `installId: ""`, so all legacy bookmarks on one invite share a single `(invite, "")` pairing and consume one cap slot. Phase 2 accepts a 32-hex installId or empty; any other value falls back to empty rather than to an error page.

**Amended 2026-12-14 (D113):** the null pairing is gone. A guest invite is composite-only: `exchangeToken` refuses a bare token that resolves to a `guest_create` record, `exchangeGuestCode` answers `BAD_REQUEST` without a valid installId, `recordPairing` requires one, and phase 2 rejects anything but 32 hex. A bare `canvasToken` remains valid for personal and canvas tokens, which are not guest invites.
- **Cap enforced from the index**, not a counter: `pairingIndex:<inviteTokenRef>:<pairingId>` rows are append-only, the count includes revoked rows (monotonic per `A-20`/`PR-11`), and the count is read at pairing time. The small race between count and insert is accepted and recorded: the cap may overrun by the number of concurrent pairings at the boundary. `pairingCount` on the invite record, if present, is advisory only.
- **TTL:** none. Amended 2026-12-15: the earlier bullet here and in CONTRACTS §12.3 said pairing and index rows carry `remaining(invite.expiresAt)` seconds; the code writes no TTL and no `expiresAt` on a pairing, and D29 records that a pairing lives until revoked. The docs now match the code (RD-9).
- `pairingId` is a **JWT claim** (the server's authorization for writing it) and is written into `com.jiratack.metadata` per ticket (the audit join for `A-22`). `bindingId` is per ticket and is **not** carried on the pairing or the JWT.

**Honest framing (also stated in the installer code).** The cap is farmable — clearing localStorage yields a new pairing. A shared bookmarklet is one pairing, so copying it gives unlimited people the same pairing. installId is fragile where reviewers actually work: Safari caps script-writable storage at ~7 days, incognito produces a new one per session, and IT-cleared storage a new one per visit; with a cap of 10 that is an exhaustion path. The no-JS/storage-blocked case cannot install: phase 1 needs script to mint a device id, and phase 2 refuses an empty one (D113). Pairing creation is unauthenticated and adds a write-amplification path (up to 10 transactions per invite) — `A-18` rate limiting is the mitigation, out of scope here and recorded as exposure.

**Rejected alternatives:** a client-held credential secret per pairing (superseded — it added rotation and storage cost without changing the trust boundary, since the invite itself is the bearer); deriving the cap from non-revoked rows so revocation frees a slot (contradicts `A-20`/`PR-11`); cookie-based device identity (rejected — cross-origin, and the extension provides real identity when it ships).

**Rejected alternatives:** magic-link or OTP verification before first pin (breaks `A-05` and the `A-13` one-sentence test); admin-promoted bindings (same break, plus manual load); per-canvas binding records (a reviewer across three canvases would fragment into three identities and three slots).

**Applies to:** S1, S2, S5, A (binding record), admin slot screen; `AD P-03`, `PR-03`, `PR-09`, `PR-11`, `PR-12`, `A-05`, `A-08`, `A-13`, `A-20`, `A-21`, `A-23`.

### D25 — Capacity and metering model

**Status:** Resolved (2026-10-31).
**Resolution:** Two meters, only one of which is new.

- **Forge seat** (existing, D19): gates who may mint a token. Unchanged.
- **Reviewer slot** (new, app-level): gates how many external reviewers an installation may onboard. Tier limits are locked (`AD PR-05`): Starter 5 reviewers / 50 pins per month; Team 25 / 500; Business 100 / 2,000.

**Metering scope is guest activity only.** Licensed users already consume a Forge seat and delegators are unlimited on all tiers (`PR-06`); counting their pins again would bill the same person twice. `pinCount` on a binding therefore counts that reviewer's tickets, and the tier's pin budget sums bindings, not all tickets.

**Billing month** is the UTC calendar month. `AD` does not define the boundary; this is an implementation choice, recorded so it is not rediscovered later.

Slot semantics: consumed at first pin (`PR-09`); stays consumed for the month even if revoked (`PR-11`); inactive reviewers drop off at the next boundary (`PR-12`); no hard wall — upgrade or top-up (`PR-08`); an active credential is never blocked mid-month (`PR-10`).

**This pass registers but does not enforce capacity.** `CAPACITY_EXCEEDED` (409) is added to the error registry and the binding carries `monthKey`/`monthPinCount`; the enforcement check itself lands with the capacity sprint. `PAIRING_LIMIT` (409) **is** enforced now.

**Rejected alternatives:** enforcing at invite redemption (`PR-09` corrects this — email does not exist yet); counting all pins rather than guest pins (double-billing); deriving slots from live credentials (would allow revoke-and-recycle, which `PR-11` exists to prevent).

**Applies to:** S1, S2, S5; admin slot screen; `CONTRACTS.md` §2; `AD PR-01`–`PR-12`.

### D26 — Guest invite TTL: 365 days → 72 hours

**Status:** Resolved (2026-10-31).
**Resolution:** Newly minted guest tokens live **72 hours** (`AD A-03` "24–72h"; `TD §8(a)`). This amends D19's recorded compensating control, which named "canvas scoping and a 365-day expiry". The decision is **absolute 72h from mint**; sliding expiry (extending on each successful exchange) was considered and rejected — it weakens the stated control and leaves an unused bookmark keeping the invite alive indefinitely. Revisit only on measured support burden.

New invite records carry `mintedAfterCutover: true`; grandfathered records carry `false` (or are absent). The installer renders the "(72h limit)" parenthetical only when the flag is true, so a legacy 365-day invite never shows a misleading expiry reason.

**Amended 2026-12-14 (D113):** the field and this branch were deleted. Every invitation is minted after the cutover with a 90-day link expiry, so the installer always says "Invites expire after 90 days.".

**Existing tokens are not rewritten.** The old guest namespace is frozen read-only (S3): records already issued keep their original `expiresAt` and expire on their original schedule; nothing is silently shortened mid-review, and no new 365-day token is minted after cutover. The policy boundary is therefore visible: tokens minted before the cutover keep their TTL, tokens minted after get 72 h.

**Justification:** the token appears in the installer URL (browser history, platform access logs, link-preview fetchers) and in the bookmarklet; both are forwardable. 72 hours bounds the forwarding window without breaking the demo or a single review session.

**Cost:** a returning reviewer needs a re-issued link after 72 hours. The self-healing path is delegator regeneration (`A-17`); the installer must say so instead of producing a dead bookmarklet.

**Signing the bootstrap token: considered and rejected for the bookmarklet era.** `TD §5` is right that the token is already 256-bit random, so signing buys hygiene rather than security: malformed-token rejection is replaced by rate limiting (`A-18`), tamper detection is already provided by the KVS lookup, and the versioning benefit can be introduced when the credential format changes anyway. Against that it would add ~80 characters to a 3,500-character bookmarklet, an indefinite dual-read, and a third secret to manage. The end state is unchanged: the extension era introduces a signed, versioned credential format from the start, where no dual-read is needed.

**Rejected alternatives:** rewriting existing TTLs to `min(remaining, 72h)` (silently kills links already in circulation mid-review); preserving 365 days (defeats the control); shortening the session JWT instead (already 8 h; does not bound forwarding); signing the bootstrap now (see above).

**Applies to:** D19 (amended), `CONTRACTS.md`, installer copy, `TEST_PLAN`; `AD A-03`, `A-17`; `TD §4`, `§8(a)`.

### D27 — `bindingId` in `com.jiratack.metadata`

**Status:** Resolved (2026-10-31).
**Resolution:** Extend D18's property with one **additive, optional** string field:

```json
{ "bindingId": "<hex>", "guest": { "name": "...", "email": "..." }, "pin": { … }, "version": 1 }
```

`bindingId = HMAC-SHA256(bindingSecret, normalise(email))` hex — the same value used as the binding key (D24), so it is deterministic and backfill is exact rather than a fuzzy match on free text. `version` stays `1`: readers must treat `bindingId` as optional, and absence means "legacy ticket, pre-binding".

**`normalizeMetadata` applies on read and write.** `src/lib/metadata.js` reconstructs the object from known keys; an unknown key is dropped on write *and* invisible on read. `bindingId` must be added to that reconstruction, with an acceptance test that writes it and reads it back through `metadataFromIssue` — inspecting only the write payload would miss the read-side drop.

**Backfill is permitted and exact:** map every ticket with `guest.email` to its `bindingId`. This amends D18's "no backfill" — that decision concerned a removed feature with no source data; this is an added field with a deterministic derivation. Backfill runs with a dry-run mode and is idempotent.

**Rejected alternatives:** a Jira custom field (forbidden by D18); storing the email hash only in the binding and joining at read time (depends on a live binding, breaks for revoked/tombstoned reviewers and for the "pins this month" screen); deriving from `sessionSigningSecret` (that secret is rotatable — rotation would orphan every binding and every backfilled ticket).

**Applies to:** S5, A; `src/lib/metadata.js`, `src/webtrigger/actions/createIssue.js`; `AD A-23`, `PR-03`.

### D28 — `window.__jiratackInit` contract

**Status:** Resolved (2026-10-31).
**Resolution:** **Accepted risk, documented, with the extension as the target date.** `window.__jiratackInit` stays as the SDK entry point. The exposure is recorded in `TD §2 #3` and in the security review's finding list.

**Why not the alternatives now:**

- **Closure-scoped init** would require the SDK to delegate *all* HTTP through the bootstrap's closure — the host would own session exchange and request attachment, inverting `auth.js`/`api.js`. That is the S7 transport extraction plus an auth rewrite, and cannot land in a seam pass without displacing the blockers.
- **One-time init token** narrows the capture window rather than closing it: the page can still intercept the hook, and the bootstrap needs a pre-SDK exchange subject to the page's `connect-src`. It is the fallback if C2 slips past the current quarter, not the default.

The real boundary is the extension: a content script holds the credential outside the page's world, which is the same argument as D22. Accepted risk is therefore time-bounded to the extension, not indefinite.

**Attack, stated precisely:** the vector is `Object.defineProperty(window, '__jiratackInit', { writable: false, value: fn })`, not a plain pre-assignment — the SDK assigning over a writable property replaces any page hook. This distinction matters because it rules out "detect a pre-existing function" as a mitigation.

**Residual risk:** a hostile page on which a reviewer clicks the bookmarklet can read the long-lived token and outlive the 8-hour session. This is why `A-15`/`SU-02` push diagnostics and trust messaging, and why the extension is the fix rather than a nicer bookmarklet.

**Applies to:** S6, S7; `shared/bookmarklet.js`; `TD §2 #3`, `§6(b)`.

### D29 — Guest invitation lifecycle: named reviewers, sponsorship, reversible controls

**Status:** Resolved (2026-11-02).
**Resolution:** A guest invitation is a **named reviewer**, created by a licensed sponsor, not an anonymous bearer that collects identity later.

**Identity at issuance.** `guestName` and `guestEmail` are required when the sponsor issues the link. The binding (`bindings:<HMAC(email)>`) is created then, in state `issued`; the first successful pin flips it to `active` (the billable event). `createIssue` no longer accepts identity from the client — it resolves it from the signed `pairingId` claim → pairing → invitation, so a guest cannot file under another address.

**Sponsorship.** The invitation records `issuer` (accountId) and `issuedByName` (resolved once at issuance, so lists do not need N user lookups). Guest tickets keep `reporter = issuer` (`P-03`), so sponsor and reviewer are both visible: sponsor on the ticket's reporter, reviewer in the metadata and description header.

**Lifetime.** A pairing lives **until revoked** (`A-20` amended). The 72h `linkExpiresAt` gates only **new devices**; an existing pairing exchanges regardless of link expiry. So the invitation record and its pairings carry **no KVS TTL** — the old TTL deleted the parent at 72h and would have killed every pairing even if policy allowed them to live.

**Four controls, deliberately distinct:**

| Control | Effect | Reversible |
| --- | --- | --- |
| Deactivate | Blocks new exchanges **and guest writes** immediately; pairings and history kept | Yes |
| Activate | Restores both | — |
| New link (regenerate) | Same reviewer/binding, fresh 72h link, pairing cap reset; old invitation tombstoned | — |
| Revoke | Terminal; all pairings invalid; record kept as tombstone | No |

Deactivation is enforced in `createIssue`/`updateIssue` (a state read per guest write), not only at exchange — otherwise a paused reviewer could keep filing for up to the 8h session lifetime.

**Capacity unchanged by these controls.** A deactivated reviewer does not free a slot mid-month (`PR-11`); the list therefore reports `active` (current access) and `consumed` (billable this month) separately. Capacity enforcement itself remains the next decision (see D30 note below).

**Listing.** `listGuestInvites` returns invitations for admins (all) and seat-holding sponsors (their own), with guest, email, sponsor, canvases, status, pairings, pin count, and link expiry. The same union backs the admin page and (later) the delegator view.

**Sponsor contact and identity in the UI.** Jira privacy frequently hides `emailAddress` at issuance, so the sponsor's email and display name are resolved on read for responses that show them; the invitation record is never rewritten from an exchange/list read path (S1-02). The installer and sidebar show the bound guest address so a wrong address is visible before pinning. The invitation stores `issuerEmail` when known at issuance (null when Jira privacy hides it); guest exchange/list responses fall back to the resolved profile. The installer shows "Invited by <name> (<email>)"; the guest form shows the invited name and email read-only, prefilled from the session; and guest tickets default the assignee to the sponsor. ~~The success screen offers **Email link**, which opens the sponsor's mail client via `mailto:`~~ — **amended 2026-12-21 (D126):** the `mailto:` Email link was removed; the modal shows the link and guest code with Copy to Clipboard / Copy code and guidance to share them directly. Forge still has no outbound email surface.

**Amended 2026-12-23 — S1-02:** `exchangeToken` resolves missing sponsor contact from the Jira profile for the response only and re-reads/re-validates the invitation after that slow lookup (so a concurrent revoke/pause stops the exchange); `listInvites` resolves for display without writing the invitation. Invitations are written only by creation/lifecycle resolvers.

**Amended 2026-12-09 — regeneration order (H-4).** `regenerateInvite` now creates the replacement invitation before revoking the old one, so a failed create cannot tombstone a working link with nothing to replace it. If the revoke fails, the new link is returned with a non-fatal warning rather than an error. Order was the defect; the four controls and their meanings are unchanged.

**Rejected alternatives:** guest-entered identity in the sidebar (client-supplied identity, spoofable, and it duplicated the sponsor's knowledge); revoke-only with no pause (loses history and re-issues links for temporary situations); pairing expiry tied to the link (makes `A-13`'s "install once" false after 72h); regenerating with a new binding (would double-charge a reviewer slot for the same person).

**Known limitations:** sponsor loss of Jira access does not yet invalidate their invitations (`A-12`, unimplemented); the delegator-facing list is admin-only in this slice; pairing revocation per device is still deferred; and capacity enforcement remains registered-not-enforced until D30.

**Applies to:** `src/lib/invites.js`, `inviteModel.js`, `bindings.js`, `credentialModel.js`/`pairingService.js`, `exchangeToken`, `createIssue`, installer, admin UI; `AD A-03`, `A-17`, `A-20`, `A-22`, `A-23`, `P-03`, `PR-09`, `PR-11`.

### D30 — Capacity enforcement (open)

**Status:** Open — the next decision, not implemented.
**Question:** where tier limits come from (app-level entitlement per `AD B-04`, not the Forge license payload), what counts (`active` vs `consumed` bindings), where it is enforced (pre-create in `createIssue`), and what happens at cap (`PR-08`: no hard wall). `CAPACITY_EXCEEDED` is registered in the error registry and nothing throws it.

### D31 — SDK delivery chain for pages the bookmarklet *can* run on

**Status:** Resolved (2026-11-02)
**Resolution:** Delivering the same result in two ways, chosen at runtime, with no popup, no iframe and no `eval`:

1. **External script** — `{sdkUrl}?v={version}`, revalidated by ETag (5.14). Fastest and cached.
2. **On error, fetch and inline** — `fetch(sdkUrl, { cache: 'no-store', credentials: 'omit' })`, then inject the text as an inline `<script>`. This needs `'unsafe-inline'`, which the bookmarklet **already** needed in order to run at all, and it does **not** need `'unsafe-eval'`. It therefore adds no new requirement and covers strictly more sites than `eval` would, while keeping `eval` out of the product.
3. **Failure names the step** — refused download, blocked inline script, or loaded-but-not-started. The bootstrap no longer infers "CSP" from `onerror`.

**Why this is sufficient for the class it targets.** Measured 2026-11-02 in Chromium against a controlled page shaped like `montefioreeinstein.org` (`script-src 'self' 'unsafe-inline'`, our origin absent): the external script is blocked and logged as a violation, the cross-origin `fetch` succeeds, the inline injection executes, and `__jiratackInit` runs. Executed end-to-end against the real bootstrap: `INIT:canvas-1`, no error card. The web trigger now returns `Access-Control-Allow-Origin: *` and `Access-Control-Expose-Headers: ETag`; without CORS the fallback fails on exactly the sites it exists for.

**Screenshots, in-page UI, and no popup.** The fallback runs in the page's own context, so html2canvas and the overlay are unaffected. Nothing moves to a second window, and no `window.open` is attempted.

**Rejected alternatives:**
- `fetch` + `eval` — needs `'unsafe-eval'`, which the inline path does not, and puts `eval` in the shipped product. Strictly worse for the same coverage.
- Inlining the whole bundle in the `javascript:` URL — the bundle is 290 KB. Firefox caps bookmark URLs at roughly 64 KB and Firefox blocks `javascript:` URLs under CSP outright (Bugzilla 866522, still open), so this is not portable and cannot be the primary path.
- Companion window on our origin — rejected by product: no screenshots, and a second window the reviewer cannot see in play. Popup blockers make it unreliable.
- iframe popover from the web trigger — `X-Frame-Options` on the trigger and `frame-src` on strict sites; also inherits the parent's CSP for `srcdoc`.
- Asking each customer to allowlist the web trigger origin — per-site admin work, impossible for a hospital or an enterprise demo.

**Known limitations:**
- **Nonce/hash `script-src` sites remain unreachable.** The bookmarklet is itself inline script; verified live that `github.com` and `developer.mozilla.org` refuse it with *"Running the JavaScript URL violates … script-src"* before any of our code exists. Only the extension (D22) covers them.
- **`connect-src` locked to third-party hosts** defeats the fetch while allowing inline: the code has nowhere to come from except the URL (e.g. `epic.com`).
- **Trusted Types** requiring `TrustedScript` defeats `script.textContent`; the bootstrap catches the throw and reports it.
- The bootstrap lives in the bookmark URL, so **this change requires one re-drag**. Once dragged, SDK changes continue to arrive by revalidation.
- Coverage numbers are a sample of 68 public sites, not a guarantee per customer.

**Applies to:** SPEC.md §6.1; CONTRACTS.md §5.1a, §5.1b; ARCHITECTURE.md §11; `src/shared/bookmarklet.js`, `src/webtrigger/sdk.js`.

### D32 — Browser extension as the coverage channel

**Status:** Resolved (2026-11-02). Chrome verified end-to-end; Firefox installs cleanly. Safari not built by decision.

**Decision:** Ship a browser extension that injects the existing SDK into the tab on a toolbar click. One shared codebase, two manifests: Chrome/Edge MV3 (`background.service_worker`) and Firefox MV3 (`background.scripts`). Safari is deliberately out of scope: no package is built, and the installer detects Safari and recommends Chrome, Edge or Firefox. It is not a second product; it is the same `__jiratackInit` config, the same overlay and the same web trigger.

**Why it is required.** A bookmarklet is inline script. Where `script-src` carries a nonce or hash and no effective `'unsafe-inline'`, the `javascript:` URL is refused before our code exists. Measured live on `github.com` and `developer.mozilla.org`; `instagram.com` sets `script-src … 'nonce-…'` with no `'unsafe-inline'` plus a closed `connect-src`, so it is unreachable by any bookmark, not just ours. Chromium closed *"CSP: Bookmarklets should bypass pages' policies"* as **Won't Fix (Infeasible)** in May 2026; Firefox Bugzilla 866522 has been open since 2013; WebKit applies the same inline check. The requirement "a bookmark that works on every site in Chrome, Firefox and Safari" therefore cannot be met by any bookmarklet implementation, and the extension is the only channel with full coverage.

**Injection model.** The SDK is injected on demand (`chrome.scripting.executeScript`) rather than declared as a content script: the bundle is ~290 KB and every open tab would otherwise pay for it while idle. The injected code runs in the **page's world** (`world: 'MAIN'`), not an isolated one, so the page's CSP does not apply while `consoleProxy`, `__jiratackInit`/`__jiratackClose` and the layout debug hook keep working exactly as in the bookmarklet. An isolated world would have looked safer and quietly broken console capture. `activeTab` is used rather than `<all_urls>`: access is granted by the click, per tab, so there is no "read all your data" install warning.

**Verification.** Chrome 156, 2026-11-02. Extension loaded from `dist/extension-chrome`, real pages: `instagram.com`, `github.com` and `linkedin.com` — all three refuse the bookmarklet — each injected the SDK (`typeof __jiratackInit === 'function'`) and rendered `#jiratack-overlay`, `#jiratack-sidebar` and the sidebar header in the page DOM. The run granted `<all_urls>` because a headless browser cannot click a toolbar icon to earn `activeTab`; the shipped manifest does not. Ticket creation was not exercised (needs a live token).

Firefox 159 accepts the package as a temporary add-on (`installTemporaryAddon` over the remote debugging protocol returns `{"addon":{"id":"jiratack@local"}}` and the add-on appears in `listAddons`), which proves the MV3 manifest, the `background.scripts` form and the icon set are valid; the click path is not exercised because the remote protocol cannot click a toolbar icon. Edge needs no separate build: it loads the Chrome package unchanged. Safari is out of scope (no package, no Xcode project); the installer detects it and recommends another browser.

**Rejected alternatives:** a declared content script on `<all_urls>` (290 KB parsed in every tab, and a broad install warning); the companion-window/popup design (no screenshots, second window, popup blockers); inlining the bundle in the bookmark URL (the URL is refused on exactly the sites it would help, Firefox caps bookmark URLs near 64 KB); userscript managers (third-party dependency, `GM_xmlhttpRequest` replaces `fetch`, unacceptable for enterprise).

**Known limitations:** Firefox is install-verified, not click-verified. Safari is unsupported. The extension still needs the canvas token, pasted from the bookmarklet link; tokens are stored in extension storage, protected by the browser profile, not by an OS keychain. Enterprise extension allowlists can block installation. MV3 forbids remotely hosted code, so SDK updates ship with the package — for a side-loaded build that means re-copying the folder, unlike the bookmarklet's ETag revalidation. Safari requires `xcodebuild -runFirstLaunch` and an Xcode run to install; store distribution needs an Apple developer account.

**Applies to:** `docs/EXTENSION.md`, `src/extension/`, `scripts/build-extension.js`, `src/shared/extensionConfig.js`; CONTRACTS §5.1 (config shape reused); D22.

### D33 — Moving a pin: supersede the screenshot, attribute the move

**Status:** Resolved (2026-11-02)

**Question:** a reviewer drags an existing pin. The ticket already has a screenshot and the web trigger has no user identity. What changes, what stays, and who does the comment say moved it?

**Resolution:**

1. **Capture is the same capture.** A long-press (~400 ms) arms the drag; a ghost follows the cursor; the drop resolves the element under it through `computePinPosition` in `pinMode.js`, so a moved pin obeys §12.2 exactly as a new one — never `body`/`html`, never a box over 80% of the viewport, never a `jiratack-*` class. Releasing over JiraTack's own UI abandons the move rather than anchoring to the overlay.

2. **One new action, not a field in `updateIssue`.** `updatePinPosition` patches `com.jiratack.metadata` in place: `pin.position`, `pin.selector`, the capture context, and `screenshotVersion`. `updateIssue` is about Jira fields and has no screenshot or comment semantics; folding the move in would make both harder to reason about. Authorisation reuses `loadJiraTackIssue`, so label, project and canvas checks are identical.

3. **Supersede, never replace.** The new screenshot is a new attachment named `jiratack-<key>-<epoch-ms>.png`, uploaded through the existing chunked pipeline. Old screenshots are not deleted: they are evidence, and Forge gives no reliable way to undo a deletion. `screenshotVersion` counts supersessions so the fact is machine-readable without parsing filenames; the issue panel nevertheless orders by filename timestamp because that survives attachment-list ordering changes.

4. **Comment attribution is textual.** A web trigger cannot call `asUser()`, so the comment is authored by the app and names the mover: `Pin moved and screenshot updated by <displayName> on <2 Nov 2026, 17:42 GMT>`. The name and zone come from `/rest/api/3/user?accountId=<sub>` for licensed reviewers. A missing or invalid zone formats as UTC and says so. Guest sessions use the invited guest's name and UTC, because `sub` is the sponsor there and the guest's zone is unknowable.

5. **Comment only on a real move.** Nothing is posted when the pointer travelled ≤4 px. The comment also requires the screenshot to have actually attached, because its text claims both. Metadata and screenshot failures are reported as warnings, not as a failed move; a metadata write failure is the one failure that makes the client revert the pin.

**Confirmation (amended 2026-11-02).** A drop is a proposal, not a write. The pin renders at the drop point, the screenshot is captured and held in memory, and a bar beside the pin asks `Move <KEY> here?` with Confirm and Cancel. Only Confirm uploads the screenshot and calls `updatePinPosition`. Cancel, `Esc`, closing the overlay, switching canvas, or starting a new ticket restores the previous selector and position, discards the image, and sends nothing. There is no timer and no auto-commit: a move that is ignored stays pending, and while it is pending no pin can be dragged. This is deliberately stricter than an undo-after-commit window — an app-authored comment cannot be unpublished, so the cheap moment to stop a mistake is before the first request.

**Arm amendment (2026-11-03).** The original arm rule cancelled the whole press when the pointer moved more than the slop (~6 px) before the 400 ms hold completed, reasoning that the gesture was "a click (or a scroll gesture), not a move". In practice that made virtually every real long-press dead: hands slide more than 6 px while pressing onto a 14 px target, the cancel was permanent for that press (even holding perfectly still afterwards never armed), and the reviewer got zero feedback — no ghost, no dimming, no color change — so dragging appeared broken on every page. The rule is now: **moving the pointer past the slop while the button is down arms the drag immediately**, with the ghost snapping to the cursor; a click remains the no-motion press and still selects the pin. Scroll gestures are unaffected (a wheel or trackpad scroll does not move the mouse pointer), and releasing with no significant movement is unchanged (own-pin release abandons, no write). A fast grab-and-release now proposes a move instead of doing nothing — still nothing written without Confirm.

**Visibility amendment (2026-11-03).** The drag feedback itself was broken in two ways, both reported as "dragging shows no pin, no location and no color change until the drop" while the move still landed correctly:

1. **The ghost was parented to `document.body`.** The push-mode fixed-shift pass moves *page* `position: fixed` elements that overlap the sidebar, and it identified page elements by "not inside `#jiratack-overlay`" — so JiraTack's own ghost was shifted by `translate: -320px` the moment it entered the right-hand 320 px, landing 320 px away from the cursor. The ghost is now created inside the overlay (fixed positioning still resolves against the viewport; `pointer-events: none` keeps hit-testing on the page), and the fixed-shift pass now skips anything carrying a `jiratack-` class, so no JiraTack element can be shifted by page-layout compensation again.

2. **The dragged pin faded to `opacity: 0.35`.** An 18 px dot at 35% opacity reads as "the pin disappeared" — the reviewer saw the pin vanish, with no location marker and no colour change to replace it. The dragged pin now keeps full presence and changes colour (the move yellow, with a ring and a slight scale): it is picked up, not erased.

**Rejected alternatives:** renaming or replacing the original attachment (destroys the before state, and Jira attachment names are not a version history); deleting superseded screenshots (irreversible, and a bad screenshot then cannot be compared); delete-and-recreate the ticket (loses the key, comments and status); storing the reviewer's name in metadata on every move (duplicates PII, goes stale, and does not help the comment that is already written); `asUser()` for the comment (impossible in a web trigger and forbidden by AGENTS.md); trusting a timezone from the client (the browser's zone is not the Jira profile's, and the profile is the reviewer's configured zone); reusing `updateIssue` (described above); commenting on every drop, including a jitter (noise on the ticket); an auto-committing undo window (a wrong drop the reviewer does not notice in time still writes a comment and an attachment); a modal dialog (same protection, more friction on every move).

**Known limitations:** A blocked screenshot means no comment even though the pin moved (`screenshot-not-attached` warns the client). Guest moves always print UTC. Comment authorship is the app, not the reviewer — the text is the only attribution. Tickets created before D33 have a single untimestamped screenshot, which still renders via the newest-image fallback. Touch drag is not implemented (mouse long-press only). A drop over the sidebar or viewport bar is discarded. A pending move blocks every drag until it is confirmed or cancelled, and the bar appears only once the capture finishes (about a second), so there is a short window where the pin has moved but cannot yet be confirmed. Jira privacy settings can hide `timeZone`, which degrades to UTC; if the profile cannot be read at all (or the issue was moved by a guest on a non-guest ticket), the name degrades to "a reviewer" — the move and screenshot still apply.

**Applies to:** SPEC §8.3, §10.3, §13.1, §14.3, §16.4; CONTRACTS §1.1, §3.5b, §4.4; `src/shared/pinMove.js`, `src/webtrigger/actions/updatePinPosition.js`, `src/bookmarklet/pinDrag.js`, `src/bookmarklet/moveConfirm.js`, `src/bookmarklet/confirmGeometry.js`, `src/resolvers/actions/issue.js`; TEST_PLAN §2.16b, §3.14.

### D34 — New-ticket form hierarchy and compose mode

**Status:** Resolved (2026-11-03)

**Question:** after a pin is dropped, the sidebar opens a form whose job is to write a Jira summary and description. What should the form make obvious first, and what should get out of the way?

**Resolution:**

1. **Metadata stays visible, compact, at the top.** Project and issue type share a row; assignee follows; the reporter becomes a muted "Reporting as …" line rather than a disabled input. Collapsing metadata behind a disclosure was rejected: those fields are required, and hiding required choices trades one confusion for another.

2. **Summary and description follow immediately and dominate.** Summary is full-width, larger type, required, with a `0/215` counter; description is full-width, five rows, optional. Neither is below the optional content.

3. **Autofocus Summary, with one guard.** The cursor lands in Summary when the form opens *and* a project is resolved. If no project is resolved, focus moves to the project control: otherwise the reviewer writes a summary and is then told the ticket cannot be created. Focus happens once, when the form is created; polling and re-renders never steal it.

4. **Optional content collapses.** The screenshot stays visible as a thumbnail with Remove. Additional fields (priority, parent, console) and `Add evidence` (text change, recording, attachments) are collapsed. The screenshot is evidence, but not the writing task.

5. **Actions stay reachable; validation is inline.** Create/Cancel are sticky; `Cmd/Ctrl+Enter` submits. A short summary shows an error under the field and returns focus; other errors sit above the actions and focus the offending control. The old single error box at the bottom of a long scroll was invisible at the point of failure.

6. **Compose mode lite.** While a form is open the sidebar hides the filter/match row, replaces the page URL with a compact line, collapses the ticket list to `N other tickets on this page`, removes Pin mode, disables pin dragging and blocks Switch Canvas / guest canvas switching. The draft cannot be replaced or lost by an adjacent control. The list remains one click away for duplicate checking — a full focus mode that hides it was rejected for that reason.

7. **The seed ticket is not a pin.** The ticket whose key is the canvas key (summary `Canvas created`, position `0,0`) is canvas bookkeeping: it is hidden from the overlay list and pin layer, but still counted by the dashboard/epic panel. Identity is the key, never the summary label (S9-01): a renamed seed ticket stays hidden, and a reviewer pin titled `Canvas created` remains visible (D42, D93).

**Rejected alternatives:** metadata collapsed below the writing fields (hides required decisions); always autofocusing Summary even without a project (guaranteed validation failure after typing); a multi-step wizard (more clicks, and the whole form fits one panel); a full-screen compose mode that hides the ticket list (loses at-a-glance duplicate checking); keeping the disabled reporter input (takes a row for immutable information); a sticky submit with no inline validation (the error stays off-screen); auto-submitting on `Enter` (breaks description line breaks).

**Amended 2026-11-03 — details-first order, content captured in a popover.** The sidebar now completes a draft rather than doing the writing. Order: Assignee → reporter line → Project / Issue type → carried Summary → conditional text-change pair → Description → Attach files / Record screen (captured evidence below them) → advanced → actions. Assignee is the first key field and receives focus; project receives focus only when unresolved. The popover at the capture point owns Summary/Description (or the suggested text); "Add to ticket" moves that content into the sidebar, and Create there is the only creation path. See D36 for the flow and D35 for the preview.

**Known limitations:** Compose mode is desktop-pointer shaped; it inherits the overlay's lack of touch support. The form still validates Summary at submit time rather than disabling Create. A draft is not persisted: closing the overlay discards it. The sidebar rebuild must preserve the live form DOM; a future re-render that clears `.jiratack-new-ticket-form` would destroy the draft. A text change exists only for the selection-pill flow; without a captured selection there is no way to add one from the sidebar.

**Applies to:** SPEC §10.2, §10.5; CONTRACTS §5.2; `src/bookmarklet/form.js`, `src/bookmarklet/sidebar.js`, `src/bookmarklet/index.js`, `src/shared/seedPin.js`; TEST_PLAN §3.14, §4.2b, §4.3; `scripts/extension-harness/run.mjs`.

### D35 — Text-change preview on the page

**Status:** Resolved (2026-11-03)

**Question:** when a pin is placed on a text selection, how should the suggested replacement be shown before the ticket is created, without pretending JiraTack can edit the page?

**Resolution:**

1. **A selection pill, not a mode.** Pin mode is the only capture control. A non-collapsed DOM selection outside JiraTack and form controls shows a small **Suggest edit** pill at the selection; clicking it opens the suggestion popover. The pill never auto-opens and never captures ambient selections on its own, so a stray selection cannot mark a pin as a text change and there is no second mode to explain.

2. **The pair is conditional and compact.** No text change → no text-change UI. A text change → the popover owns the suggested text, and the sidebar shows a standalone `TEXT CHANGE` card with a large **View on page** toggle, **Edit**, and a wrapping `Original → Suggested` pair between the Ticket card and Description. Edit reopens the composer with Save; the original is never editable, because editing it would break the range.

3. **Inline preview where it is provable.** If the range is inside a single text node, split it: original in red with `line-through`, suggested text in green, before/after text preserved. The original Text node is kept detached and re-inserted on hide, so the page is restored exactly. This is the common "highlight a phrase" case.

4. **Bubble fallback otherwise.** A range spanning elements, an input selection, or a page that re-rendered under us uses a non-destructive overlay: red rectangles over the range and a bubble with old → new in red/green. No DOM mutation.

5. **Preview only.** Nothing is persisted to the page. Hide, Cancel, Create, and overlay close all restore; the ticket description records `Text change / Original / Suggested` as before. Summary is prefilled with `Text change: <original>` so the reviewer sees what will be sent, and is editable.

6. **Red/green plus strikethrough**, not colour alone, so the meaning survives colour-blindness.

7. **The pin steps aside.** While a preview is on, the pin at the capture point (the pending pin in the composer/form, or the ticket's pin on a card switch) is hidden; it returns when the preview is off or the page is restored. A pin sitting on the replaced words obscures the change it is meant to show.

8. **Available after creation.** The pair is also stored in `com.jiratack.metadata.textChange`. A ticket created with a text change shows a switch on its card labelled with the actual `Original → Suggested`; toggling it re-previews the stored pair, including after the overlay is reopened. The post-creation anchor is search-only: scope to the pin's selector, fall back to the document only when the phrase is unique, and refuse rather than highlight the wrong occurrence. The issue panel shows the pair on one line. New tickets only; legacy tickets have the text in the description but no metadata, so no card switch.

**Rejected alternatives:** always showing two textareas (inert after the drop and the main source of clutter); editing the live page permanently (impossible generically, destructive, and not what a ticket does); highlight-only without the replacement (does not show the proposal); storing text only (cannot locate duplicates, so the preview would be a guess); auto-detecting "the text under the pin" as the original (usually a whole element, not the intended phrase); a modal preview (hides the page context that makes the preview useful).

**Amended 2026-11-03 — anchored re-resolution and a switch.** The preview control is a switch (`role="switch"`), not a button. Every show re-resolves a fresh Range from a serialized anchor (node path + offsets + the selected text, with a unique-text fallback scoped to the nearest id ancestor), because a framework can replace the text node between previews; a stored live Range alone made the second toggle fail. If the anchor no longer resolves, the switch turns off and a hint asks the reviewer to select the text again.

**Known limitations:** the anchor can fail if the page removes the phrase entirely (the switch then refuses rather than guess); inline is limited to single-text-node ranges, otherwise the marker bubble is used; selections inside `<input>`/`<textarea>` have no DOM Range and cannot be previewed; the inline preview temporarily mutates the host DOM (restored on hide); nothing is written back to the page; a text fallback only works when the phrase is unique in its scope, which is deliberate. Post-creation previews need the phrase to still exist on the page; legacy tickets have no `textChange` metadata.

**Applies to:** SPEC §10.2, §10.4, §10.5, §8.3; CONTRACTS §1.1, §3.3, §4.4, §5.2; `src/bookmarklet/pinMode.js`, `src/bookmarklet/textAnchor.js`, `src/bookmarklet/textPreview.js`, `src/bookmarklet/form.js`, `src/bookmarklet/sidebar.js`, `src/bookmarklet/index.js`, `src/lib/metadataModel.js`, `src/webtrigger/actions/createIssue.js`, `src/webtrigger/actions/getPins.js`, `src/resolvers/actions/issue.js`; TEST_PLAN §4.2b; harness `/form` and `/text` fixtures.

### D36 — Popover capture, selection pill, and a details-only sidebar

**Status:** Resolved (2026-11-03)

**Question:** the sidebar form was doing two jobs — writing the ticket and choosing its Jira fields. Where should capture happen, and where should the ticket be completed?

**Resolution:**

1. **The popover owns the new content.** Clicking an element in Pin mode opens an anchored composer with **Summary** and **Description**. It does not create a ticket and does not open the full form. The pending pin marks the location while the composer is open; Cancel removes it.

2. **Text changes start from a pill, not a mode.** A selection outside JiraTack and form controls shows a small **Suggest edit** pill. Clicking it opens a composer with the selected quote, the **Suggested text**, and **View on page**. There is no Text change mode and no ambient selection capture.

3. **"Add to ticket" hands the content to the sidebar.** The sidebar is the details step and the only creation path. Its Create button saves. Quick create from the popover was rejected: the Jira fields, attachments and validation live in one place, and a one-step create would either skip them or grow the popover into the form.

4. **The sidebar is details-first.** Order: **Assignee** (first key field, focused on open), reporter line, Project / Issue type, carried **Summary**, the conditional text-change pair, **Description**, Attach files / Record screen with evidence, advanced fields, actions. When no project resolves, focus moves to Project instead.

5. **Text changes stay compact.** The sidebar shows `Original → Suggested`, **View on page**, and **Edit** — not a second editor. Edit reopens the same composer with **Save**, so there is one suggested-text field in the product. View on page exists in both the composer and the sidebar.

6. **Defaults come from the previous ticket.** For each field, take the newest non-empty value across the canvas's non-seed pins: project, issue type, assignee, priority, parent. Assignee fallback: previous assignee → current licensed user → sponsor for a guest. Project fallback: the only permitted project. Issue type fallback: last used → Task → first non-Epic. Priority fallback: last used → Medium → first. Parent carries over and stays editable in advanced fields.

7. **Composer placement is bounded.** The popover flips above the anchor when it would overflow the viewport and clamps to an 8px edge margin; the same helper places the selection pill. For a selection the composer anchors to its full bounding rectangle, not its last line, so a multi-line selection is not covered by the card. This is pure geometry and unit-tested.

**Amended 2026-11-03 — perceived response and grouping.** The control is labelled **New Pin** with a prominent helper ("Click an element to pin it, or select text to suggest an edit") and a filled pressed state. Both channels open the composer immediately and capture only when **Add to ticket** is pressed, after the composer is gone: the extension uses visible-tab capture with an in-page fallback, and the bookmarklet uses html2canvas. The selection pill appears on mouse release, not during the drag, and keeps the cloned range if the page collapses the native selection. The sidebar groups fields into **Assigned to / Ticket / Evidence** cards (no CONTENT wrapper), with Assignee as a tinted, accented first card containing the reporter line. The text change is its own card: `TEXT CHANGE`, a large centered **View on page** toggle, **Edit**, and a wrapping red/green pair.

**Amended 2026-12-21 — the composer action reads Create ticket (D131).** The popover's primary button now says **Create ticket** for both pin and text captures (the sidebar's own primary button still creates the Jira ticket; the composer button still only hands the draft to the sidebar). Edit-from-sidebar remains **Save**.

**Amended 2026-12-07 — Priority is a first-class field.** Priority sits beside Assignee in the tinted first card when the row fits, and wraps below it when the sidebar is narrow. It is no longer inside the collapsed `Additional fields`, so its inherited default is always visible. Parent and console output stay collapsed.

**Rejected alternatives:** quick create from the popover (no undo, skips Jira fields, or duplicates the form); keeping the Text change mode (a second mode to learn for an action the selection itself states); the full form inside the popover (too much for a 320px anchored surface); not carrying parent or assignee (repeats the most common edits on every ticket); a disabled Assignee field that only mirrors the previous value (the reviewer must be able to change it); leaving Priority in Additional fields (an inherited priority the reviewer cannot see).

**Known limitations:** the pill needs a non-collapsed DOM Range and does not appear for selections inside `input`/`textarea`; popover placement can still land over page content; defaults can mis-file when the previous ticket was exceptional, so every default remains visible and editable; no touch capture. The sidebar's sticky action bar can cover the lower content on a very short viewport; the form scrolls.

**Applies to:** SPEC §10.1, §10.2, §10.4, §10.5; CONTRACTS §1.1, §3.1, §3.2, §5.2; `src/bookmarklet/capturePopover.js`, `src/bookmarklet/popoverGeometry.js`, `src/bookmarklet/textSuggest.js`, `src/bookmarklet/form.js`, `src/bookmarklet/index.js`, `src/webtrigger/actions/getPins.js`, `src/webtrigger/actions/exchangeToken.js`; TEST_PLAN §4.2b, §4.3; harness `/form` and `/text` fixtures.

### D37 — Current-tab recording without a display picker

**Status:** Resolved (2026-11-03)

**Question:** `Record screen` used `getDisplayMedia`, which always opens a picker and, in the reported case, did not list the current tab. How should the tool capture the page as evidence?

**Resolution:**

1. **The extension records the active tab directly.** The background calls `chrome.tabCapture.getMediaStreamId({ targetTabId })`; an offscreen document consumes that id with `getUserMedia` (`chromeMediaSource: 'tab'`), records WebM with `MediaRecorder`, and returns a data URL through the bridge. No picker is shown.

2. **Tab only.** The extension stream is the tab the reviewer invoked; there is no screen/window option and no way to record another tab. This matches the evidence the ticket is about.

3. **The bookmarklet keeps the display picker.** A page cannot suppress `getDisplayMedia` for security reasons. It requests `displaySurface: 'browser'`, `preferCurrentTab: true`, `selfBrowserSurface: 'include'` and `surfaceSwitching: 'include'` so the current tab is the offered source, but the picker remains.

4. **Fallback rather than failure.** If tab capture is unavailable (restricted page, older browser, Firefox), the form falls back to the display picker and says nothing extra. The recording is still capped at 60 seconds.

5. **One recording at a time.** The button becomes **Stop recording** while armed and the form owns the stop. The offscreen recorder auto-stops at 60 seconds; the result is a WebM data URL uploaded as `jiratack-recording-<epoch>.webm`.

**Rejected alternatives:** `getDisplayMedia` alone (picker, and the reported tab omission); `chrome.desktopCapture` (still a picker); screen/window capture (not scoped to the ticket page); `chrome.tabCapture.capture` in the MV3 worker (not available there); no fallback (recording would disappear on Firefox and restricted pages).

**Known limitations:** the recording includes the JiraTack overlay, exactly as the display-picker path did; the 60-second cap is unchanged; the data URL crosses an extension message boundary, so very long recordings are rejected by the size limit; tab capture needs the extension to have been invoked on that tab (`activeTab`) and was verified manually, not in the headless harness.

**Applies to:** SPEC §10.5; CONTRACTS §5.2; `src/extension/manifest.chrome.json`, `src/extension/background.js`, `src/extension/bridge.js`, `src/extension/offscreen.*`, `src/bookmarklet/recording.js`, `src/bookmarklet/form.js`; `scripts/build-extension.js`; TEST_PLAN §4.2b.

### D38 — Status filter as the single visibility rule

**Status:** Resolved (2026-11-03)

**Question:** Done tickets stayed on the canvas after being marked done (retirement never fired by default), and the reviewer had no control over visibility. What governs which tickets show on a canvas?

**Resolution:**

1. **The project's status rule is the only show/hide rule.** Project settings gain `filteredStatusIds`: an explicit array of Jira status IDs to hide. When it is not set (`null`), the default rule hides the **Done** status category. `[]` hides nothing.

2. **One overlay toggle.** The sidebar offers **View All** / **Filter By Status**. Filtering is on by default; **View All** reveals what the rule hides (they keep their muted Done styling), and **Filter By Status** re-applies it. The toggle is display-only; it never changes the rule. When the filtered-out tickets leave the list empty, the empty state offers "Show N filtered tickets".

3. **The server marks, the client hides.** `getPins` stamps each pin with `filtered: true/false` using that pin's own project's rule (canvases can span projects), so the toggle works without a refetch. The pin layer and the ticket list always agree.

4. **"Removed" is never returned.** A status literally named `Removed` (case-insensitive) is a permanent exclusion enforced server-side in `getPins`; no toggle reveals it.

5. **Retirement is removed entirely (supersedes D14).** Aging out no longer deletes or hides anything. `retirementDays` is gone from project settings, `getEffectiveRetirementDays` is deleted, and `getPins` no longer computes a retirement cutoff. A done/aged ticket is filtered by status exactly like any other; it is permanently removed only when its status is Moved/Removed/Deleted inside Jira.

**Rejected alternatives:** a separate "retired" concept (the status rule and only the status rule was requested); hiding Done client-side with no admin control (the rule must live with the product in Jira); per-user *server-side* filter memory (the choice is a convenience, not shared state — localStorage is enough and needs no migration); returning "Removed" tickets for future un-reveals (Removed means removed).

**Amendment (2026-11-03): the reviewer owns the filter.** The original resolution made the admin rule the only visibility control and reset the toggle on reload. That was wrong in use: "Done" means different things on different canvases, and re-hiding after every reload is friction. The rule is now the **default seed** only:

1. The client derives the default hidden set from the per-pin `filtered` flags (status **names** present on the canvas) and stores a per-canvas override in `localStorage['jiratack:statusFilter:<canvas name>']` — absent = default, `[]` = nothing hidden, list = exactly those hidden.
2. The row is `View All | Filter By Status ▾`. The caret opens an Excel-style checklist: `All` / `None` / `Reset` plus one row per status on the canvas with its ticket count (including currently hidden tickets, so a hidden status can be re-enabled). A tick means *show*; edits apply immediately and persist.
3. **View All** is a temporary peek that changes neither the rule nor storage. The filter button reads `(N hidden)` where N is what the rule holds back.
4. The project setting is renamed **Default filter setting** and its copy says it seeds the list rather than locking it.

**Known limitations (updating the above):** the override is keyed by canvas **name** and by status **name** (the pin record carries `status.name`, not an ID), so renaming either starts the canvas from the default; clearing site data clears the overrides; the rule still matches status IDs server-side, so recreating a status needs the admin setting re-saved.

**Applies to:** SPEC §7.2, §10.2; CONTRACTS §1.1 (PinRecord), §3.1 (project settings), §7.2 (getPins); `src/lib/statusFilter.js`, `src/webtrigger/actions/getPins.js`, `src/resolvers/actions/config.js` (`getProjectStatuses`), `src/ui-kit/project-config/index.jsx`, `src/bookmarklet/index.js`, `src/bookmarklet/sidebar.js`; TEST_PLAN §4.2b, harness `/plain` fixture.

### D39 — Extension self-enrollment without the bookmark

**Status:** Resolved (2026-11-03)

**Question:** the extension's config was created by pasting a bookmarklet `javascript:` link into its options page (CONTRACTS §5.1, "one config shape, one place it comes from"). That made the extension carry a frozen copy of `apiUrl`/`token` that went stale when the app moved — with a bare "Token exchange returned an invalid response" and no recovery cue. How should the extension get and keep its config?

**Resolution:**

1. **The bookmarklet exposes the config it already uses.** While the SDK runs, `window.__jiratackConfig` holds `{ token, apiUrl, sdkUrl, canvasId, canvasName, sdkVersion }`. This exposes nothing new: the same token crossed the page world inside the bootstrap, and page scripts could already observe every fetch the overlay makes.

2. **Toolbar click = enroll and repair.** Clicking the extension's toolbar button on a page with a live overlay reads that view. If it differs from what is stored (`apiUrl` or token), the background validates it with a real `exchangeToken` against the submitted `apiUrl` and, only on success, replaces the stored config and opens the overlay. If the stored config still differs but the page's copy fails validation, the stored config keeps running.

3. **Page-supplied configs cannot invent an installation.** An attacker page can spoof `__jiratackConfig`, but the stored config must be one the real JiraTack API accepted in an exchange, and when a config is already stored, a different-origin candidate cannot silently replace it. Residual risk (a malicious page enrolling its own canvas while nothing is stored, only after a user click) is documented in SECURITY-REVIEW.

4. **The options page demotes to repair path.** Paste remains for the case where nothing is stored and the page has no live overlay. Copy on the page now says "Canvas link (repair path)" and explains the toolbar-click flow.

5. **Errors name the cause.** A token exchange that receives non-JSON reports the reached URL and the answer's content type (D14-grade diagnosability), instead of "invalid response".

**Rejected alternatives:** piece-of-`postMessage` enrollment pushed from any overlay without a click (no user gesture, easier to spoof); `externally_connectable` web messaging (needs manifest host list per site — unknown at install time); asking the reviewer to re-paste after every app move (this is what failed); syncing config from Jira at runtime (no place to learn the webtrigger URLs without a working apiUrl — chicken-and-egg).

**Known limitations:** a bookmarklet-driven enrollment session must be opened at least once in the browser; extension-only users (never running the bookmarklet) still use the paste path once; the toolbar-click repair only heals configs whose difference is the apiUrl/token, not other fields.

**Amended 2026-12-23 — web enrollment is dashboard-verified (S1-01/S5-01).** A web page or frame can no longer establish or replace the extension's connection silently. `connect.js` verifies that a connect or open-canvas message came from the JiraTack Forge dashboard iframe (its Atlassian-hosted src path carries the JiraTack app id), and the background still requires the exchange response's `jiraBaseUrl` to match the sending tab's site. A verified dashboard connect stores/replaces the config in one click, staying on the Jira page; open-canvas is site-pinned. Unverified child frames get an in-page confirmation modal drawn by the isolated-world content script (never the options page) and must be explicitly confirmed; external `jiratack-enroll` keeps its page-origin binding and always stages `jiratackPendingConfig` for options confirmation, so `EXTENSION_ID = ''` stays until publication. A toolbar click on a live overlay remains a user gesture and may store a verified fresh config directly; the options paste box is an explicit local action. See CONTRACTS §5.1b; SPEC §6.4b, §8.1.

**Applies to:** SPEC §6.4b, §1 (scope); CONTRACTS §5.1; `src/bookmarklet/index.js` (`window.__jiratackConfig`), `src/extension/background.js` (`pickEnrollConfig`, `validateEnrollConfig`, action click), `src/bookmarklet/auth.js` (exchange error), `src/extension/options.html`, `src/extension/options.js`, `src/webtrigger/install.js`; TEST_PLAN §4.2c; harness enrollment-exposure assertion.

### D40 — Keeping the overlay open across a URL change (extension)

**Status:** Resolved (2026-11-03)

**Question:** a reviewer clicks a ticket card whose pin lives on another URL. Today the tab navigates, the document is replaced, and the overlay disappears with it — the reviewer has to re-open the toolbar (or the bookmark) and find their canvas again. Can the overlay survive the navigation?

**Resolution:**

1. **The bookmarklet cannot, structurally.** The SDK is injected into the document; a document change destroys it. Bookmarklet users keep the existing notice and re-open the bookmark.

2. **The extension can, with `host_permissions: ["<all_urls>"]`.** `activeTab` is revoked by *any* navigation, so re-injection needs a host grant. The permission is scoped to injection only: the overlay still starts from an explicit toolbar click, and the automatic re-injection happens only for a navigation the reviewer initiated from the overlay.

3. **One-shot carry, not follow-me.** Before navigating, the SDK posts `carry-overlay` through the bridge. The background records it for that tab and re-injects bridge + SDK with the stored config when the tab finishes loading. The flag is cleared when used, when the toolbar closes the overlay, and when the tab closes — so ordinary browsing never carries the overlay along. **Amended 2026-12-23 — S5-02:** both `carry-overlay` and `resize` are probe-gated like the other overlay channels: the bridge attaches the per-tab `window.__jiratackProbeToken` the worker writes only into the isolated world, and the worker refuses them unless the token matches the per-tab session value and the overlay is open. Closing the overlay clears the token and drops any pending carry, so a page script cannot carry the overlay or resize the reviewer's window after a close.

4. **The destination page keeps the context.** `navigateToPin` already appends `jiratack_ticket` and `jiratack_canvas`; the reopened overlay consumes them (§12.3), so it lands on the ticket that was clicked.

**Rejected alternatives:** reopening on every navigation in a tab that once had the overlay (surprising — the toolbar would follow the reviewer around the web); a permanent content script on every page (pays for the 290 KB bundle on every tab while idle); opening the target in a second tab (the current overlay survives, but the destination has no overlay and the reviewer ends up looking at a bare page); relying on `tabs.onUpdated` without a carry flag (indistinguishable from ordinary browsing).

**Known limitations:** requires the host-permission bump (users must approve it when re-loading the extension); restricted URLs (`chrome://`, the Web Store, PDF viewer) are skipped; an in-page router that keeps the overlay alive is detected with `isActive` and not re-injected twice; Firefox's behaviour is untested.

**Applies to:** SPEC §6.4b, §6.7; CONTRACTS §5.1b (bridge shapes, manifest); `src/extension/manifest.chrome.json`, `src/extension/manifest.firefox.json`, `src/extension/background.js` (`carryOverlay`, `tabs.onUpdated`), `src/extension/bridge.js`, `src/bookmarklet/index.js` (`handleBeforeNavigate`); TEST_PLAN §4.2d; harness "cross-URL" assertions.

### D41 — Canvas field pre-fills

**Status:** Resolved (2026-11-04)

**Question:** canvases need extra text on their tickets — a UAT URL, a Figma link every URL on the canvas references — and Jira sites differ in which fields exist and which are on a screen. How do admins make fields available, how do canvas creators set values, and what happens when a ticket type cannot hold the field?

**Resolution:**

1. **Admins curate the catalogue, per project.** Project settings gain **Available text fields** (`projects[key].textFields = [{ id, name }]`), chosen from `GET /rest/api/3/field` filtered to `schema.type === "string"` without `items` (single-line text, multi-line text, URL). Managed fields the app writes itself (`summary`, `description`, `labels`, `issuetype`, `project`, `reporter`, `assignee`, `priority`, `parent`, `status`, …) are never offered. This is the only place a field enters JiraTack.

2. **Canvas creators pick values from that catalogue.** The create-canvas modal has a **Project** selector and an **Additional fields (optional)** accordion: rows of `field` + `value`, limited to the selected project's catalogue. Rows live inside a closed `<details>` so the form stays compact and the modal does not scroll unless the creator opens it.

3. **Values are editable afterwards.** Each active canvas row has a **Fields** action that opens the same editor for the canvas's project; saving replaces the pre-fills. No "clear all" switch — removing a row is the way to stop a pre-fill.

4. **Storage is per canvas, hashed.** `canvasAux:<sha256(canvasName).slice(0,32)>` holds `{ version: 2, projectKey, prefillFields: [{ fieldId, fieldName, value }] }`. `createCanvas` always writes or clears it, `deleteCanvas` deletes it, `archiveCanvas` keeps it so unarchive restores the values. The web trigger reads it by canvas name, so no Jira search runs per pin.

5. **The screen check is per ticket.** Canvases can create any mix of issue types, so a canvas-wide verdict would be wrong. `createIssue` reads the canvas pre-fills and, immediately before creating, calls `GET /rest/api/3/issue/createmeta/{project}/issuetypes/{type}`. A field on that Create screen is written as `fields[fieldId] = value`; everything else is appended to the human-readable description as `Field: value` (bare URLs get a link mark). If the createmeta call fails, nothing is written and every value falls back to the description. Nothing is ever dropped silently and no ticket is blocked by a pre-fill.

6. **Legacy shape still reads.** Canvases created under the first D41 iteration stored `{ label, value, mode }` rows; a mapped row becomes a pre-fill for its target field, a description row becomes a label-only note that always lands in the description. The web trigger normalises both.

**Rejected alternatives:** a generic mapping table for every Jira field (user/option/cascade values are not strings and cannot be written blindly); letting creators type any field ID (the catalogue is the admin's control point); pre-validating screens per canvas at creation (a canvas spans issue types, so it would show the intersection or lie); a per-canvas "description vs field" mode toggle (the fallback already covers it and doubles the UI); storing config on the seed ticket's property (a Jira search per ticket); refusing to create the ticket when a field is unavailable (a UAT URL must never cost the ticket); a "None" row for clearing (removing the row is simpler).

**Known limitations:** a pre-filled value can be written but invisible on the issue view if the field is not also on the View screen — no REST API exposes view-screen fields, so the UI says so and the creator checks in Jira; the screen check costs one Jira API call per ticket when the canvas has pre-fills; config is keyed by canvas name, so renaming a canvas starts it without values; the overlay launcher can create a canvas but does not offer fields (dashboard only).

**Follow-up (2026-11-04):** the catalogue is edited **only** on the admin page — the per-project "Available text fields" control was removed from project settings, and the canvas pre-fill record dropped its vestigial `projectKey`. A canvas never shows a project picker; the seed ticket uses the installation's default project.

**Applies to:** SPEC §8.1, §14.1, §14.1b; CONTRACTS §3.3 (steps 6/6b), §3.9, §4.8, §4.8b, §4.8c, §4.9; `src/lib/fieldPrefill.js`, `src/lib/canvas.js`, `src/lib/issueDescription.js`, `src/webtrigger/actions/createIssue.js`, `src/resolvers/actions/config.js`, `src/resolvers/actions/admin.js`, `src/resolvers/index.js`, `src/ui-kit/project-config/index.jsx`, `src/custom-ui/dashboard/components/CreateCanvasModal.jsx`, `src/custom-ui/dashboard/components/EditCanvasFieldsModal.jsx`, `src/custom-ui/dashboard/components/FieldPrefillEditor.jsx`; TEST_PLAN §5.3b.

### D42 — Stable canvas keys and the dashboard information architecture

**Status:** Resolved (2026-11-04)

**Question:** canvases were identified by their display name. Renames were impossible, two teams could collide on a name, and the dashboard mixed "install" and "manage canvases" into one undifferentiated page that will not survive hundreds of canvases.

**Resolution:**

1. **The seed ticket's key is the canvas key.** `KAN-123` is stable, unique and already visible in Jira. A canvas created without a seed ticket (a pin with a new canvas name) gets a generated `c-xxxxxxxx` key. The name is a label.

2. **A registry, not a name.** KVS `canvas:<key>` holds `{ key, name, names, folder, createdAt, createdBy, archived }`; `canvasName:<normalised>` maps every name the canvas has ever had to its key. Rename updates the record and adds the new name to the index — old names keep resolving, so tickets written before a rename still belong to the canvas. `deleteCanvas` removes the record; archive/delete lists stay in `installationConfig` and are rewritten on rename.

3. **New tickets carry the key.** `createIssue` writes `pin.canvasId` alongside `pin.canvas`. Tickets without it resolve through the name index. Legacy tickets are not rewritten; the user explicitly does not care about them.

4. **Pre-fills and catalogue move to key/installation scope.** The installation-level **Available text fields** catalogue (admin page) replaces the per-project list; a canvas stores `{ prefillFields }` keyed by `canvasKey` (`canvasAux:<sha256(key)>`). Both are keyed by the stable key.

5. **Dashboard IA.** The page is split into **Install JiraTack** (`#install`: bookmarklet card + extension/guest card) and **Canvases** (`#canvases`: search, cards/list toggle, inline create panel). Canvas creation is an inline panel with name, URL and the field↔value map — no modal, no project picker (the seed ticket uses the default project). A dedicated canvas page (`#/canvas/<key>`) has tabs **Pages / Fields / Access**; rename lives in Fields, sharing lives in Access. Cards and list rows both show the name and the key. Destructive confirmations stay modal.

**Amended 2026-12-04 — the key is the only identity.** The name-index branches, `registryHealth`/`repairCanvasIndex`/`deleteStrayCanvasRecord` and the lazy create from a label were removed; see D93 for the session and guest switch. `resolveCanvas` now reads `canvas:<key>` only, and a display name does not resolve. `looksLikeRecordKey` and the legacy index shapes are gone.

**Amended 2026-11-05 — one resolver.** Identity is resolved in exactly one place, `resolveCanvas`, used by the dashboard actions, `getPins`, the aggregate, the launcher and `createIssue`. Order: record key → `canvasName:` index → the deterministic key derived from the name → optionally a record scan. A request id may be a key or a label; a ticket always stores the **label** in `pin.canvas` and the **key** in `pin.canvasId`. A generated key that resolves to nothing answers `NOT_FOUND` rather than creating a record named after the key. `registryHealth` (admin-only, read-only) reports the legacy data that keeps the name-based fallbacks alive — orphaned index rows, unindexed records, tickets without a key — so they can be retired on evidence. A resolution that had to bypass the name index repairs that row, so a lost index costs one scan instead of one per call. Name-index keys are KVS-safe (`canvasName:<slug>-<sha1[0:8]>` holding `{ name, canvasKey }`), because canvas names are free text and characters such as `+` are rejected by the store — writing the raw name as a key failed silently and left canvases unindexed; legacy rows are still read. Card previews are cached separately from the dashboard summary under a stamp (`canvasPreviewCache`), because data URLs would exceed the KVS document limit; a write or clear bumps the stamp and the next read rebuilds once. The reason is the 3–4 November bug set: a duplicate launcher entry, a preview written where the card never read, and five admin actions failing on a deleted helper, all from identity being answered differently in different places.

**Amended 2026-12-09 — an unreadable registry is not an empty registry (H-5).** `loadCanvasRecords` now throws when its KVS query fails instead of returning an empty map. `dashboardAggregate` and `listCanvasesForUser` catch that failure and return the distinct `REGISTRY_UNAVAILABLE` (503) error with a "try again in a moment" message; the launcher does not save a snapshot built from a failed read. Other consumers already catch read failures (name checks) or fail closed through their resolver wrapper. A degraded registry must never be presented as "no canvases" or as tickets with no attributable canvas.

**Rejected alternatives:** keeping the name as identity (renames and collisions stay broken); a random UUID (unreadable, and the seed key already exists); rewriting every ticket property on rename (an expensive background job for no user-visible gain, and legacy tickets are out of scope); a modal per action (the original clutter); a project selector in creation (the canvas is the product, the seed project is an implementation detail).

**Known limitations:** the dashboard still derives counts by scanning `labels = "jiratack"` (2,000-issue cap) rather than a maintained index; the guest picker remains a modal; folders exist in the record shape but have no UI yet; thumbnails are not implemented (they need a capture-time product, not a dashboard-time fetch).

**Applies to:** SPEC §8.1, §8.1b, §14.1b; CONTRACTS §1.1 (`pin.canvasId`), §3.3, §3.9, §4.2 (`dashboardAggregate`), §4.8/§4.8b/§4.8c (canvas resolvers), §4.9 (`textFields` at installation level); `src/lib/canvasRegistry.js`, `src/lib/canvas.js`, `src/lib/metadataModel.js`, `src/webtrigger/actions/createIssue.js`, `src/resolvers/actions/{admin,dashboard,config}.js`, `src/resolvers/index.js`, `src/ui-kit/admin/index.jsx`, `src/custom-ui/dashboard/**`; TEST_PLAN §5.3b, §5.5.

### D43 — Install paths, guest continuity, folders and bookmark scope

**Status:** Resolved (2026-11-04)

**Question:** the install section mixed the bookmarklet and extension into one action, guests could not use the extension at all, canvases had no grouping, a bookmarklet could only ever be "all canvases", and guest links expired after 72 hours. What is the install and organisation model?

**Resolution:**

1. **Two install paths, four actions.** The Bookmarklet card offers **Get bookmark** and **Create a guest bookmark**; the Browser extension card offers **Chrome extension**, **Firefox add-on** and **Create a guest extension link**. Chrome links to the Web Store; Firefox links to the signed `.xpi` (one click, no store page). Publication URLs are constants; until they exist the button says the extension is not published and points at the bookmarklet. The misplaced "Invite a guest reviewer" button is gone from the extension card.

2. **The guest invite page is the identity handoff.** The guest link (`?token=…`) stays the credential. The page shows the extension card first when `mode=extension`, with: install → click the bookmarklet once (starts JiraTack with the invite) → click the toolbar icon → the page turns **🟢 Connected** by observing `window.__jiratackActiveCanvas`. It never polls the extension, needs no `externally_connectable`, no reload and no paste. The bookmarklet card remains below as the zero-install fallback.

3. **Guest links last 90 days.** `LINK_TTL_MS` is 90 days (was 72 h); sessions still renew through `exchangeToken`, and revocation/pause/deactivation still take effect immediately. Copy in the invite email, the installer page and the guest drawer says 90 days. The longer bearer lifetime is recorded in SECURITY-REVIEW.

4. **Folders are a label on the canvas record.** The dashboard shows a folder rail (All, Unfiled, each folder with counts); the canvas page has a **Folder** field with suggestions from existing folders. No separate folder entity: a folder exists while a canvas carries its name.

5. **Bookmark scope is explicit.** **Get bookmark** opens a drawer: **Selected canvases** (the default) or **All canvases (always current)**. A selection is frozen — new canvases need a regenerated bookmark, and the drawer says so. The token record carries `permittedCanvasKeysJson` (an array of canvas keys or `"all"`); `exchangeToken` puts it in the session JWT as `permittedCanvasKeys` and `listCanvasesForUser` filters by it.

6. **Canvas discovery at scale.** The overlay's launcher lists every accessible canvas with **name and key**, and shows a filter box once there are more than six.

7. **The card preview is captured locally and stored on the record (amended 2026-11-04).** The image is a screenshot of the **top of the page at the full viewport width**, taken by the reviewer's browser at the first ticket, excluding JiraTack's own pins and overlay; no external image service. The capture always scrolls to the top-left and renders at the exact viewport width so nothing is offset, and the card fills its width and clips the bottom of a tall shot rather than cropping the sides. It is stored on the canvas record (`thumbnail`, `thumbnailAt`, `thumbnailVersion: 2`) so **Clear preview** deletes exactly what the card displays. If the page capture yields nothing, the ticket's own screenshot is downscaled and used; encoding steps down in size and quality until the data URL fits the record, so a valid image is never silently dropped by the storage cap. A canvas id that already is a record key resolves to that record instead of creating a duplicate named after the key. When no image is produced, the client's reason is stored as `thumbnailNote` and shown on the canvas page, so "not captured" is diagnosable rather than a blind end state. Previews written by builds before 5.72 (under `canvasThumb:<key>`) are adopted onto the record on first read and the old key deleted, so only one generation is read, written or cleared. Previews written by builds before 5.72 (under `canvasThumb:<key>`) are adopted onto the record on first read and the old key deleted, so only one generation is read, written or cleared.

**Amended 2026-12-09 — launcher claims fail closed (H-8).** `listCanvasesForUser` no longer defaults a missing `permittedProjects` to `"*"` or a missing `permittedCanvasKeys` to `"all"`. It requires the minted claim shapes (`sub`/`scope` strings, `"*"` or array, `"all"` or array) and returns `INSUFFICIENT_SCOPE` before any registry or Jira read otherwise; the now-impossible non-array fallbacks were removed. Bookmark scope stays as decided in resolution 5 — only a session minted by `exchangeToken` can open the launcher.

**Rejected alternatives:** a store link in the invite email (the store cannot carry a token, so the guest would dead-end); auto-detect-after-install (needs a reload, so an explicit instruction is more honest); a separate firefox/xpi installer build (the manifest already differs; only the link does); folders as KVS entities (a label is enough and cannot orphan); a global "all canvases" bookmark only (guests need a narrow link).

**Amendment (2026-11-05):** the launcher's registry comes from a stamped snapshot (`canvasRegistryCache`) rather than a rebuild on every open, which cost up to 140 KVS queries at the caps. Any record write bumps `canvasRegistryStamp`, so a new or renamed canvas appears on the next open; a snapshot too large to cache falls back to reading the records.

**Known limitations:** the extension cannot be installed from the page (store or Developer mode only); the guest must click the bookmarklet once on the invite page before the toolbar icon has something to enroll; zero-click enrollment waits for `externally_connectable` and still requires options-page confirmation (D39 amendment 2026-12-23); a frozen selection does not pick up new canvases; folders have no nesting or rename; the fallback preview is the ticket's cropped screenshot, so it can show the pin's area rather than the top of the page when the primary capture fails.

**Applies to:** SPEC §6.5, §8.1, §8.6; CONTRACTS §4.7 (`generateUserToken`), §3.1 (`permittedCanvasKeys` claims), §3.11 (`listCanvasesForUser`), §4.8d (`assignCanvasFolder`), §2.1 (link TTL); `src/lib/inviteModel.js`, `src/webtrigger/install.js`, `src/webtrigger/actions/{exchangeToken,listCanvasesForUser}.js`, `src/resolvers/actions/admin.js`, `src/resolvers/index.js`, `src/bookmarklet/sidebar.js`, `src/custom-ui/dashboard/**`; TEST_PLAN §5.3b, §5.6, §5.7.

### D13 — SDK version source

**Status:** Resolved (2026-10-23)
**Resolution:** Content hash. `scripts/embed-sdk.js` computes SHA-256 of the minified SDK bundle and truncates to 12 hex characters. Exported from `src/lib/version.js` as `SDK_VERSION`. Embedded in every bookmarklet URL as `?v=<SDK_VERSION>` for cache-busting.
**Implementation:** `npm run build` must regenerate `src/lib/version.js`. Verify in Sprint 1 whether Forge CLI supports pre-deploy build hooks; if not, commit `src/lib/version.js` and `src/lib/sdk-bundle.js`.
**Rejected alternatives:** Git commit hash (imprecise); manual version bumps (discipline-dependent); timestamp (non-deterministic).
**Applies to:** BUILD_PLAN §8.3, CONTRACTS §4.1 and §10.2.

### D14 — Retirement config source in multi-project canvases

**Status:** Resolved (2026-10-23); **superseded by D38** — retirement (`retirementDays`) was removed; the per-project status rule is the only visibility control. The canvas→project mapping note below is then moot.
**Resolution:** Use the project of the canvas's **first (oldest) ticket** to determine `retirementDays`. Cache the canvas→project mapping in KVS (`canvasProjectCache:<canvasName>` → `{ projectKey, cachedAt }`) with TTL 300s. If the canvas has no tickets, treat as `retirementDays: 0` (default).
**Documented limitation:** If a canvas spans two projects and the oldest ticket is deleted, retirement behavior may change. Rare; acceptable for v1.
**Rejected alternatives:** Per-page first-ticket (inconsistent); max across projects (expensive); installation-level config (schema change; defer).
**Applies to:** CONTRACTS §7.2, BUILD_PLAN §10.2.

### D12 — Runtime version

**Status:** Resolved (2026-10-23)
**Resolution:** `nodejs24.x`. Node 24 is the active LTS (EOL October 2027), is the Forge-recommended runtime for new apps, and was proven working on the prior JiraTack3 build. Node 22 is maintenance LTS (EOL April 2027) — unsuitable for a greenfield product.
**Caveat:** Local Node 24.17.0 and Node 22.23.0 had a transient `forge build`/`lint` undici bug (ECO-1586). Pin local Node to a version before 24.17.0 if it appears; the Forge runtime itself is unaffected.
**Rejected alternative:** `nodejs22.x` — no compatibility advantage, six months shorter support.
**Applies to:** CONTRACTS §10.1, BUILD_PLAN §4.2.

### D10 — Webtrigger URL discovery

**Status:** Resolved (2026-10-25)
**Resolution:** `webTrigger.getUrl('moduleKey')` works from resolvers, so no admin-side discovery or KVS caching is needed. `generateCanvasToken` resolves and returns both `apiUrl` (`jiratack-api`) and `sdkUrl` (`jiratack-sdk`) explicitly; the bookmarklet must not derive one from the other.
**Rejected alternative:** Admin page performs one-time discovery and caches `webtriggerUrls` in KVS.
**Applies to:** CONTRACTS §3.1, §4.1, BUILD_PLAN §8.3.

---

### D44 — Optimistic save: close first, save behind a pending card

**Status:** Resolved (2026-11-05)

**Question:** saving a ticket disabled the form for the whole upload plus the Jira round trip. On a slow Jira or a large screenshot the reviewer waited with nothing to do, even though their part was finished.

**Resolution:**

1. **Create closes the form.** The payload is snapshotted, the form is dismissed, and the pin appears at once as a pending card labelled **Saving…**. Uploads and the create run in the background.
2. **Uploads are concurrent.** Screenshot, files and recording upload together; the save waits for the slowest, not the sum. Size validation still happens before anything is sent.
3. **The card preview is captured inside the background save**, in-page only (no tab capture, no scroll, nothing hidden), with the ticket screenshot as the bounded fallback. It no longer delays the reviewer or moves the page under the form.
4. **Failure never loses the draft.** Before reopening, the overlay looks for a ticket that actually landed (same summary, created within two minutes) so a lost reply cannot become a duplicate. Otherwise the form reopens with every value: summary, description, text change, screenshot, files, recording, assignee, parent. The create action also refuses an identical capture within 30 minutes (canvas, URL, summary, text change, element) and returns the existing key, so a retry after a lost reply cannot reach Jira twice.
5. **Canvas switching waits** while a save is in flight; closing the overlay is allowed, and the ticket appears when the page is opened again.

**Rejected alternatives:** a progress indicator on the disabled form (does not free the reviewer); an optimistic card without recovery (loses work on failure); splitting `createIssue` server-side so attachments attach after the response (a wire-contract change for marginal gain once the client stops waiting); cancelling the save on close (the reviewer loses a ticket they already wrote).

**Known limitations:** an identical capture filed deliberately within 30 minutes returns the first ticket; change the summary to file another. Pending cards are local to the browser that made them; closing the overlay mid-save gives no warning, though the save continues.

**Applies to:** SPEC §10.5, §8.1; `src/bookmarklet/{form,index,sidebar,screenshot}.js`; `scripts/extension-harness/run.mjs`, `server.mjs`.

### D45 — Sidebar order: newest ticket first

**Status:** Resolved (2026-11-05)

**Question:** the ticket scan is `ORDER BY created ASC`, so the sidebar listed the oldest ticket at the top and a ticket the reviewer had just created landed at the bottom — often out of sight.

**Resolution:** the sidebar sorts tickets by `createdAt` descending before rendering. The sort is client-side (`src/shared/pinOrder.js`), so it does not depend on the server's scan order; ties keep their incoming order, and a ticket with no usable date sorts last rather than jumping to the top. URL groups keep their existing order; cards within a group are newest-first like the flat list.

**Rejected alternatives:** flipping the JQL to `DESC` (only one consumer wants it, and it would also reorder pagination inputs); sorting in the sidebar component alone (the pin layer, counts and defaults share the list).

**Applies to:** SPEC §10.2; `src/shared/pinOrder.js`, `src/bookmarklet/index.js`; `scripts/extension-harness/run.mjs`.

### D46 — Login and install flows: four principals, two surfaces

**Status:** Resolved (2026-11-05)

**Question:** the extension connects by pasting a canvas link, and every credential is a long-lived bearer token carried in a URL. What do the four ways a person starts using JiraTack look like, and what identifies them?

**Resolution:** four flows, signed off as a set.

1. **User / extension — log in, do not paste.** `chrome.runtime.onInstalled` opens a first-run page (no `onInstalled` handler exists today). *Log in with Atlassian* opens the JiraTack dashboard in a Jira tab; the resolver runs with a real `context.accountId` and mints a single-use 120-second login code bound to that account. The extension reads the code from the tab with `chrome.scripting.executeScript` — the pattern already used for `__jiratackActiveCanvas` — and exchanges it for a 90-day user token plus `apiUrl`/`sdkUrl`. No password is ever collected, and no separate Atlassian OAuth app or external review is involved. The paste box survives only as *Repair connection*.
2. **Guest / extension — a short qualifying code.** The sponsor issues the invitation per named person, exactly as today (name and email captured at issue time). The guest receives a short code (`JT-4F9K-2XQ7`); only `sha256(code)` is stored. The invitation link carries the code (`?code=…`), the installer page exchanges it and publishes the config the extension already consumes. The click-the-bookmarklet-first step disappears.
3. **User / bookmarklet — the personal credential stays in the link.** `sessionStorage` and `localStorage` are per-origin, so a bookmark cannot carry a session between sites; a credential-free link would mean a login on every new site. The link keeps a 90-day per-user token, minted from the signed-in dashboard and dragged rather than pasted. The cached session key moves from per-canvas to per-account.
4. **Guest / bookmarklet — the code is exchanged, never embedded.** The guest opens the invitation link and enters the short code once; the page hands back a bookmarklet carrying a strong guest credential, not the eight-character code, because that code would be visible in a bookmarks bar. Same scoping, revocation and 10-device cap as today.

Guests never receive QA-pack entitlements. Because a guest session's `sub` is the sponsor, any entitlement check must exclude `scope === 'guest_create'` explicitly; otherwise every guest inherits the sponsor's seat.

**Rejected alternatives:** a credential-free bookmarklet (a login popup on every new origin, because browser storage is per-origin); embedding the short guest code in the bookmarklet (a guessable eight-character credential in a bookmarks-bar URL); a separate Atlassian OAuth app for the extension (registration and external review for a flow a Jira tab already satisfies); collecting Jira credentials inside the extension (a phishing surface and a Web Store rejection).

**Amended 2026-12-08 — one connection at a time, documented where people switch.** The extension stores one `jiratackConfig`; `Connect this browser` on a different Jira site replaces it. There is no separate password to enter. Get started and the extension options say this in end-user language, and the options paste box is labelled as the fallback for when the button does not work. No in-extension connection manager is added.

**Amended 2026-12-09 — seat gate and stamped scope (H-2).** `createExtensionLogin` now returns `LICENSE_INACTIVE` when `userAccess.hasAccess === false`; the login-code record carries its intended `scope`, and `exchangeLoginCode` mints that scope, failing closed to `view` when it is absent. This closes the bypass where an unlicensed user obtained a 90-day `create` token through the extension login path.

**Amended 2026-12-21 — guest code can be entered again later (D126).** The guest installer bare URL opens the code form and a code link is prefilled without auto-submitting. An existing guest keeps a permanent **Guest code** field in the sidebar; redeeming a newer code updates the session/config/canvas list and is remembered per device so older bookmarks follow the newest invitation. The sponsor re-invites the same name/email with the new canvases and sends the new code; no reinstall is needed.

**Amended 2026-12-23 — first connection and site switch stay in Jira (S1-01/S5-01).** A verified JiraTack dashboard frame connects or replaces the connection in one click on the Jira page; an unverified frame gets the in-page extension confirmation modal instead of an options-page detour. The exchange response is still bound to the sending Jira tab's site under D39's amendment, and guest extension login follows the same rule.

**Known limitations:** the extension needs a Jira tab for its first login; it cannot sign in while no Jira session exists. **Amended 2026-12-24 — S1-07:** the login code is read, checked and deleted under a per-code `withLock` before minting, so only one concurrent exchange can mint; the loser sees `TOKEN_INVALID` (or `RATE_LIMITED` if the lock cannot be taken in time). The bookmarklet link remains a bearer credential for 90 days and must not be shared. Guest codes are only as strong as their length and the rate limit on exchange.

**Applies to:** SPEC §6.5, §6.6, §8.1, §8.6; CONTRACTS §3.1, §4.7, Part 12; `src/extension/background.js`, `src/extension/options.*`, `src/resolvers/actions/admin.js`, `src/webtrigger/actions/exchangeToken.js`, `src/webtrigger/api.js`, `docs/EXTENSION-DISTRIBUTION.md`.

**Amended 2026-12-24 — S1-05:** invitation listing and person-level revoke page the whole `canvasTokens:` prefix rather than stopping at the default 1,000-row query cap, so an invitation sharing the prefix with many canvas tokens cannot be hidden or left live by truncation.

### D47 — Usage is measured by distinct active identities

**Status:** Resolved (2026-11-05)

**Question:** if the QA pack is sold by concurrency rather than by seat, what exactly is counted, and where does the number come from?

**Resolution:** measurement only, for now.

1. **Unit: a distinct identity.** `user:<accountId>` for a Jira user, `guest:<bindingId>` for a guest (D48). One person with three windows is one identity. A guest counts as themselves rather than as the sponsor they report through — counting `sub` would merge every guest into their sponsor.
2. **Window: 20 minutes.** "Currently open" is defined by a heartbeat inside the window, because an extension tab has no socket that closes.
3. **Source: the credential exchange.** `exchangeToken` writes `meterActive:<kind>:<id>` (`{ kind, id, lastSeenAt }`, one-hour TTL) on every success, and `exchangeLoginCode` does the same. This is the one moment the server knows both the identity and that the client is running, so it costs no extra round trip and the client cannot spoof it.
4. **Read: `dashboardAggregate`** returns `meter: { users, guests, total, windowMinutes, unavailable }`; the dashboard shows it to admins.
5. **No enforcement.** No ceiling is applied anywhere. A cap needs a priced decision, and the number should exist before that decision is made.

**Rejected alternatives:** counting sessions or tabs (one person with three windows would be three); counting tokens (a token is a credential, not a person, and renewal would inflate the count); a client-reported heartbeat endpoint (an extra round trip, and the client can lie); counting per action (a KVS write per ticket view).

**Known limitations:** an idle-but-open extension stops counting after 20 minutes — the intended reading of "currently open", but it under-counts someone who leaves it open and walks away; a user in two browsers counts once; the scan is bounded at 5,000 rows and reports `unavailable` rather than a wrong zero when it fails.

**Applies to:** SPEC §8.1; CONTRACTS §3.1, §4.2; `src/lib/metering.js`, `src/webtrigger/actions/exchangeToken.js`, `src/resolvers/actions/dashboard.js`, `src/custom-ui/dashboard/App.jsx`.

### D48 — The person, not the invitation, is the unit

**Status:** Resolved (2026-11-05)

**Question:** guest identity already has three layers — device pairing, invitation credential, and `bindingId` (HMAC of the guest's email). Which one should the meter count, and which one should revocation act on?

**Resolution:** the binding.

1. **Metering** counts `guest:<bindingId>` rather than the per-invitation `guestId`, so a guest invited to three canvases counts once. Legacy invitations without a binding fall back to `guestId`.
2. **Revocation** gains a person-level action: **Revoke guest** on any invitation ends every invitation for the same binding, each through the normal single-revoke path so typed codes are deleted too. Single-invitation revoke stays.
3. **No fourth concept.** A "guest account" would be a new name for `bindingId`, which is already written to every guest ticket. Nothing new is stored.

**Rejected alternatives:** minting a guest account record (a fourth identity layer with no new capability); keying the meter by invitation (one person, several counts); eagerly deleting pairings on revoke (the invitation check already refuses the next write, so it adds work without changing the outcome).

**Known limitations:** invitations issued before D27 have no binding; they remain single-invitation revokes and meter by `guestId` until reissued. Revocation acts on the invitation record, so an already-issued session keeps read access until it expires (8 h) while every write is refused immediately — the D29 behaviour, unchanged here.

**Applies to:** SPEC §8.1; CONTRACTS §3.1, §4.2, §4.5d; `src/lib/invites.js`, `src/resolvers/actions/invites.js`, `src/ui-kit/admin/index.jsx`, `src/webtrigger/actions/exchangeToken.js`.

### D49 — The QA pack: what it is, who gets it, where it runs

**Status:** Resolved (2026-11-05)

**Question:** the QA pack is a set of extension-only tools. What is in it, how is it enabled, and where does the enablement live?

**Resolution:**

1. **Contents, staged by risk.** Stage 1 is observation only and cannot break a customer's site: capture context (viewport, DPR, browser, OS on every pin), passive network capture (`PerformanceObserver` over resource entries; `responseStatus`; a cross-origin `0` renders **unknown**, never "fine"), and static link lint (empty/`#`/`javascript:` hrefs, empty anchor text, `target=_blank` without `rel`, mixed content). Stage 2 is fail-a-pin (transition to a configured status, re-capture, attach, comment). Stage 3 is a page-versus-expected-document diff. **The active recursive link checker is not planned**: cross-origin truth needs the extension service worker, which then lacks the site's cookies, so it produces false 404s and reads as an attack. None of this is built.
2. **Findings become pins.** A tool produces findings that the reviewer raises as a ticket through the existing pin flow, so there is no second data model and no parallel notification path.
3. **Enablement is an edition; the preference is per browser.** Availability comes from the installation's edition (PR-21); the extension's toggle is a stored preference, because the pack is clutter for someone who only files the occasional pin. There is **no per-user admin grant** — the site has already paid, and an approval round trip to use what you bought is the friction that kills adoption.
4. **The client toggle is not the gate.** `qaAvailable` is resolved server-side at exchange and re-checked on every QA action, returning `UPGRADE_REQUIRED` rather than a generic failure. A tampered toggle gets a clear upgrade message; a downgrade takes effect at the next session.
5. **Guests never receive it.** A guest session's `sub` is the sponsor, so the check must exclude `scope === 'guest_create'` explicitly or every guest inherits the sponsor's licence.
6. **Tools run in the extension because they must.** They inspect the page under test; the Jira app can only see Jira. The Jira side owns availability and the upgrade surface.

**Rejected alternatives:** a per-user admin grant (friction, and the extension cannot authorise itself anyway); a concurrency paywall (the tools are almost entirely client-side, so there is no marginal cost to gate); hiding the pack entirely on a non-QA edition (it removes the upgrade surface, which is the point of showing it).

**Amended 2026-12-23 — QA access is admin-assigned per user (D144).** The per-browser toggle is only a display preference; `qaAvailable` now requires the site switch plus an explicit entry in `qaAllowedUsers` (not per-user billing), guests remain excluded, and QA settings/shared-term edits are limited to Jira admins or allocated users.

**Known limitations:** none of the tools exist yet; the pack cannot reach a customer before the extension is published; `editionsEnabled` is irreversible once set, so it must not be flipped until the tools ship.

The tool list, per-tool rules and build notes are kept in `docs/QA-PACK.md`.

**Applies to:** DECISIONS D46 (flows), D47/D48 (identity); ALIGNMENT PR-21; `docs/EXTENSION.md`, `docs/EXTENSION-DISTRIBUTION.md`; `src/extension/*`, `src/bookmarklet/*`.

### D50 — Pricing: per Jira user, guests free, QA as an edition

**Status:** Resolved (2026-11-05)

**Question:** the plan priced a flat platform fee plus a monthly meter of external reviewers. Atlassian cannot bill a flat fee, and the meter caps the one thing every competitor gives away. What replaces it?

**Resolution:** the numbers live in `docs/ALIGNMENT-DECISIONS.md` PR-19…PR-23; this entry records the decision and the reasoning.

1. **Price per Jira user, in bands.** Cloud billing is per user, so revenue scales with the instance automatically; a large site cannot buy an entry-level package. The "flat platform fee" claim (B-05) is withdrawn (B-06).
2. **Guests are free and unlimited.** Reviewer caps, first-pin enforcement, consumed slots and month-boundary drop-off are retired. Measuring them survives as telemetry and abuse control only.
3. **QA is an edition** at +30–33% per band (PR-21), not a seat and not a concurrency meter.
4. **Undercut at entry, not everywhere** (PR-22): just under BugHerd/Marker.io for a five-person team, and no further.

**Rejected alternatives:** a flat platform fee (unbillable); per-seat licensing (B-03: user-based billing is EAP); a concurrency paywall (no marginal cost, and it punishes tabs); capping guest reviewers (charging for what competitors give away); gating SSO (Atlassian owns it — PR-23).

**Known limitations:** exact listing prices are still unset; nothing is published; the QA edition waits on the pack and the store listing.

**Applies to:** `docs/ALIGNMENT-DECISIONS.md` PR-19…PR-23, B-06; `docs/MARKETPLACE.md`.

### D51 — QA pack architecture: one package, gated by the Jira side

**Status:** Resolved (2026-11-06)

**Question:** the QA tools are an optional licensed tier, but a store listing ships one artifact. Where does the code live, and what decides whether it runs?

**Resolution:**

1. **One extension binary.** Two extensions would mean two listings, two reviews, two installs and a migration path for customers. A companion extension adds cross-extension IPC for no security gain. Everything ships in one package; the licence decides whether it is usable.
2. **Three gates, three owners.** The **edition** (Atlassian licence) decides whether the pack is available at all, and is read server-side into a `qaAvailable` session claim. The **user** decides whether it is on in this browser (a stored preference). The **server** re-checks every QA write and returns `UPGRADE_REQUIRED`.
3. **Engines ship in the package.** MV3 forbids remotely hosted code, WebAssembly included, so they cannot be fetched on first use. They are *instantiated* lazily; the package carries them either way.
4. **Placement.** DOM extraction, style rules and axe-core run in the extension's analysis content script (live DOM, isolated world, page CSP not involved). **Spelling runs in the offscreen document**: parsing a megabyte-scale Hunspell dictionary on the page's main thread freezes the tab, and the offscreen document has its own thread and persists between scans. Cross-origin probing runs in the service worker.
5. **The dictionary is owned by the extension, not carried by the page.** An uploaded pair is registered once, keyed by language, before any text is checked; a scan then names the language, in batches of 150 blocks, so megabytes are not re-serialised per request and a long page is not silently cut off. The worker keeps the pair so an evicted offscreen document can be re-primed without the page sending it again. A language with no registered dictionary **fails**; it is never checked with English, because that is indistinguishable from a broken spellchecker to the reviewer. The row states which dictionary ran and how many words it holds, so this is observable.
6. **A wrong dictionary is detected, not suffered.** After a batch, a run whose distinct words are more than 40% missing from the selected dictionary stops with a message naming the language and pointing at *Dictionaries…*. A French page checked with English loses about three quarters of its words, so this fires early instead of producing two hundred false findings and a minute of work. Below that line the row still states the share unrecognised, and above 15% it warns.
7. **The dictionary proves itself before it is used, and repeats are one row.** Registration checks the parsed pair against twelve everyday words for its code; under 75% known is a hard failure that names the missing words, because a mismatched `.aff`/`.dic` parses perfectly and then rejects `les`, `des` and `pour`. Findings are grouped by word — `"des" · 50 places` — while every occurrence is marked, so the list is workable without hiding where the word is.
8. **Name-shaped words are not findings; elisions and compounds are not one word.** A capitalised word mid-sentence is a name, as is a sentence-initial capital followed by another (`Gérard Depardieu`); they are counted as skipped. `l'une`, `n'est` and `France-Turquie` are checked part by part, because a dictionary knows words, not the tokeniser's output. **Amended 2026-12-02 — a credential makes the name.** `Lisa Y. Follett, DO` and `Hertzberg, MD` were flagged while `Jean Louka, MD` and `Megan J. Rienzi, DPM` were not: `DO` and `MD` are two letters and the tokeniser needs three, so the name-phrase lookahead saw nothing after the name and treated it as a lone capital at a sentence start — the `Teh cat` case. A capitalised unknown followed by `,` and a 2–6 letter all-caps credential is now a name. `DPM` (three letters) had been saving the colleague beside them by accident, which is how the bug hid. Lowercase typos are unaffected because the rule requires a capital.

Uploads are decoded by the `.aff`'s declared encoding and checked against a dozen everyday words, so a mislabelled or mojibake pack is refused before it can flag a page.
9. **One results surface.** The injected overlay, with user-selectable width (default 480, clamp 320–720, page layout applied on release). No browser side panel: Chrome's `sidePanel` and Firefox's `sidebar_action` are different APIs and would mean a second UI.
10. **Trust boundary, stated honestly.** Purely local analysis can be unlocked by patching the extension; that is unavoidable for any client-side feature. The gate therefore protects what has value: the UI is hidden unless `qaAvailable`, and every write is server-checked.
11. **Staleness.** The session lasts 8 h, so a downgrade hides the UI at the next exchange while writes are refused immediately. If the server cannot be reached, the gate stays closed rather than half-working on defaults.

**Amended 2026-12-09 — QA project authorisation fails closed (H-3).** `projectIsAllowed` refuses a token whose `permittedProjects` claim is missing; `"*"` remains allow-all, and an empty snapshot is routed through `userCanCreateIn` (`CREATE_ISSUES` check) rather than granting any project. This closes the gap where an anomalous token could raise QA tickets into projects its own `createIssue` path would deny.

**Amended 2026-12-23 — D144:** QA availability is now the site edition switch plus the explicit per-user admin allowlist; the user preference only controls showing/hiding the panel, and every QA action re-checks the current allowlist.

**Rejected alternatives:** two extensions (listings, review, migration); a companion add-on (IPC, same problems); remote-loaded engines (MV3 forbids it, WASM included); a browser side panel as the primary surface (split UI, two APIs); client-only gating (no protection for writes).

**Known limitations:** the pack cannot be sold before the extension is published and editions are enabled; `editionsEnabled` is irreversible; local-only tools are patchable by design.

**Applies to:** `docs/QA-PACK.md`; DECISIONS D49, D50; PR-21; `src/extension/*`, `src/bookmarklet/*`, `src/webtrigger/actions/exchangeToken.js`.

### D52 — The QA round is a container chosen before any raise

**Status:** Resolved (2026-11-12)

**Question:** the panel used to mint an epic inside the first raise and ask for a project every
time. Projects and epics are created all the time in normal Jira use, so what is the target of a
raise, and how does changing it behave?

**Resolution:**

1. **A container is chosen explicitly and stored on the canvas**: an epic, or a project when the
   reviewer wants standalone tasks. It is read back with the canvas, so the panel never asks for a
   project per raise. A project with no Epic type can still be reviewed; its tasks simply have no
   parent.
2. **The container is the round.** Its id (`epic:ET-1`, `project:ET`) scopes every work item
   record. Choosing a different epic starts a new round: no ticket is moved, re-parented,
   commented on or deleted. The old round's tickets keep their epic, their body and their index
   entry; the panel just stops matching them, and the next click files new ones.
3. **A raise never creates a container** (`NO_CONTAINER`), and a container whose epic no longer
   exists is reported (`CONTAINER_MISSING`) rather than silently replaced. A stale round is
   refused (`CONTAINER_MISMATCH`), so a tab opened before the change cannot touch the old ticket.
4. **One work item, one ticket.** Identity is (canvas, round, page, tool), keyed deterministically,
   with the finding set stored beside it. A click adds or removes one finding, so clicks commute
   and the body is rendered from stored state rather than from what the panel happened to send.
5. **Removing the last finding keeps the ticket** and rewrites it ("No spelling suggestions at
   this time"), because deleting breaks the key shown on the row, the link in the epic body and
   any notification, and needs a permission a reviewer may not hold.
6. **Custom Terms are installation-wide, with a per-canvas switch.** The word list is a fact about
   the client's language (brand names, products, proper nouns), so it is learned once and shared;
   the canvas carries only whether the list applies there. This retires the separate per-canvas
   ignore list, which had the same effect and would have been a second audit trail. A CSV import
   is a bulk add to the same list, not a second object.
7. **Per-page dictionaries are a reviewing act.** The dock's *Dictionaries…* control overrides the language and glossaries for the page being reviewed, marked `(manual)`, reset by *Canvas defaults*, and discarded on navigation. It never writes to the canvas; a page in another language is a property of the page, not something to reconfigure the canvas for.
8. **Site-level objects live in QA settings; the canvas only applies them.** Custom Terms, the
   sector-pack catalogue and custom glossaries are edited on the QA settings page in the dashboard
   (`#/qa`), visible to admins and QA-seat users. Languages are not edited at all: the build ships
   `en`, `en-GB` and `es` and the catalogue is code (D79, D88), so QA settings shows them read-only.
   The canvas Words tab holds only its own choices (language, Custom Terms switch, pack ticks) and
   links to QA settings. The dock can **add** a term (from a finding, or typed into its
   *Dictionaries…* menu) because that is the reviewing act; **remove and import are admin-only**
   (D89), and the dock never offers them.
9. **Glossaries are data, enabled per canvas.** Provided packs and customer-uploaded glossaries are
   the same object: a named word list, installation-wide, enabled per canvas, checked before the
   dictionary. The customer-uploaded form is a "custom glossary". A pack is a versioned word list served from the
   server and enabled per canvas; the engine holds each active pack as a set consulted before the
   dictionary, so disabling one needs no re-parse. Packs are additive and never replace the base
   list. The first two are labelled samples; a release pack needs a licensed source and a review
   step, because a bad entry hides a defect for every canvas using it.
10. **Language is a canvas setting, defaulting to the page.** Spelling runs one base dictionary at a
   time (a Hunspell pair). `Auto` reads the page's `lang` and falls back to English; an explicit
   language can be chosen per canvas. A page whose language has no installed pack is not checked at
   all, because checking Spanish with the English dictionary would flag every word. Language packs
   are data and load on first use; accented Latin letters are tokenised, and non-Latin scripts are a
   separate tokeniser project.
11. **Languages can be uploaded, and are installation-wide.** A customer-supplied Hunspell pair is
    added by a Jira admin, validated (structure, parse, self-recognition) and stored chunked with
    hard limits (2 MB `.aff`, 6 MB `.dic`, 6 MB pair, 20 packs). It becomes selectable on every
    canvas and cannot be deleted while a canvas selects it. Baseline packs stay bundled; uploaded
    packs are fetched on first use and cached.
12. **A dictionary entry is attributed and auditable.** The site dictionary stores who added each
   word and when; suppression is reported per run (`N skipped by the site dictionary`), can be
   inspected with a grey, non-red page mark, and undone from that audit in one click. The ticket
   records the skipped words, so a wrong entry is visible beyond the person who added it.
13. **Tool-owned bodies are replaced, not archived.** An archive comment per click turns the ticket
   into a log of the review rather than a request for work. Archive stays for human-edited bodies.
14. **Runs are not gated**; writes are. Running is read-only, and the moment a reviewer most wants
   to run is when they have not committed to a container yet. The first ticket click opens the
   container sheet, so the choice is made where it matters.

**Rejected alternatives:** creating the epic on first raise (the target was unknowable until
something was filed); per-raise project picker (same question asked repeatedly, and the snapshot
went stale); re-parenting or deleting the old round's tickets (destructive, needs permissions, and
contradicts "leave Jira alone"); gating Run as well (blocks read-only diagnosis).

**Applies to:** `CONTRACTS.md` §3.14–3.17; SPEC §10.6; `src/lib/qaTickets.js`;
`src/webtrigger/actions/qaContainer.js`, `qaToggleFinding.js`, `qaRaise.js`, `qaGetTickets.js`.

### D53 — One right-hand workspace for QA and tickets

**Status:** Resolved (2026-11-13)

**Question:** the QA panel floated bottom-left while the ticket sidebar occupied the right, so the panel covered the content it was describing, copy diff had no room for a side-by-side, and the reviewer had two overlays in opposite corners.

**Resolution:**

1. **One surface on the right.** The QA workspace takes the place of the ticket sidebar while it is open; the sidebar returns when it closes. QA and tickets are two views of the same dock, not two panels competing for width.
2. **The floating panel and its launcher are removed.** The **QA tools / Tickets** switch is rendered at the top of the dock in both views, at the same height, so the way in and out never moves. It is the only way to switch.
3. **The dock overlays the page; it never reflows it.** Reflowing a customer's site to make room for our own panel would break their layout, and the sidebar already overlays.
4. **One width, remembered per browser**, dragged from the page-facing edge (dragging left widens a right-hand dock), and the same width serves both views.
5. **Review one-at-a-time lives in the dock's footer**: the finding under review, its number, the sentence, `Add to ticket`, `Ignore word`, prev/next and `Done`, with `A`/`I`/arrows/`Esc`. Clicking a row starts there, so the dock never needs to collapse to let the page be read.
6. **No floating/docked preference.** A mode toggle would be two mental models and two geometries to test; narrow viewports simply let the dock take more of the width.
7. **The workspace is restored after a navigation, not reset.** The overlay lives in the page, so a navigation destroys it; the extension re-injects it while the reviewer has it open, and the worker keeps the dock's state (open, and the last result with the URL it describes) in session storage keyed by tab. Returning to a page restores its result; another page opens the dock with nothing from the previous one. Rows are never carried across URLs, because a finding from another page cannot be acted on here. The **canvas is kept too**: the page sends its config with the overlay signal and the worker resumes with it, because resuming with the extension's stored enrolment silently moved the reviewer to the launcher. In launcher mode the selected canvas is runtime state, so the page also sends it whenever it changes and the worker resumes directly into that canvas — a review never falls back to *Select a canvas to start*. A resume never closes the overlay it is restoring; only a toolbar click toggles it. This is not a browser side panel (D51.5): the overlay is the one surface that works in the bookmarklet and every browser, and the cost of that is a brief gap during the load.

**Rejected alternatives:** keeping the floating panel and adding a dock (two panels, two geometries); a docked/floating preference (a second mode to test and explain); reflowing the host page (breaks customer layouts); stacking QA over the sidebar (two right-hand panels eat half the page); a native side panel (D51.5 — a second UI that the bookmarklet and Safari cannot have).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `src/bookmarklet/index.js`; SPEC §10.6; D51.

### D54 — Screenshots and rendering on Trusted-Types-enforcing pages

**Status:** Resolved (2026-11-27)

**Question:** on `news.google.com` (which serves `require-trusted-types-for 'script'`) the overlay mounted but the sidebar rendered empty: every container clear in the SDK used `el.innerHTML = ''`, and under enforcement even an empty-string assignment throws, so the render died on its first clear. Screenshots failed on the same pages for a second reason: `html2canvas` probes with `innerHTML` and writes its clone iframe with `document.write`, neither of which can pass without a policy in the iframe's own document.

**Resolution:**

1. **The SDK assigns no `innerHTML`.** All 26 container clears became `textContent = ''`; markup is built with `createElement`/`textContent` throughout, so rendering is identical on enforcing and non-enforcing pages.
2. **JiraTack installs no Trusted Types policy.** A page-global `default` policy would permanently claim the host page's policy name and still would not fix the rasterizer's iframe `document.write`. The overlay therefore leaves the page's Trusted Types boundary untouched.
3. **The extension prefers tab capture everywhere it can** (create *and* pin-move): tab captures never touch the DOM, so they work where the rasterizer cannot. A failed tab capture falls back to the in-page raster on ordinary pages; the bookmarklet uses that raster directly. On enforcing pages the raster fails closed and the existing no-screenshot note remains.
4. **The harness proves it:** fixture pages serve `require-trusted-types-for 'script'`; `/plain` also sets `trusted-types 'none'` and asserts raw `innerHTML` throws before JiraTack starts. `/plain` exercises the real bridge/background capture, `/fallback` forces a failed tab capture and proves the in-page retry.

**Rejected alternatives:** any page-global default policy (namespace collision and a weaker host Trusted Types boundary, without fixing iframe `document.write`); forking `html2canvas` to `textContent` (a vendored rasterizer to maintain for one probe line, and it would not fix `document.write`); leaving fixtures without the header (the blank-panel regression would have no coverage).

**Applies to:** `src/bookmarklet/index.js`, `src/bookmarklet/screenshot.js`, `scripts/extension-harness/server.mjs`, `scripts/extension-harness/run.mjs`; SPEC §2, §10.5.

### D55 — Canvas project pre-check uses create metadata

**Status:** Resolved (2026-11-28)

**Question:** first-time setup of `KAN` failed with “Jira did not answer the project check,” although the deployed app immediately created `KAN-118` in that project and `getIssueTypes` returned its issue types. The pre-check called `GET /rest/api/3/project/KAN` before the create-metadata call; the redundant project lookup was the failing half.

**Resolution:** validate the selected project with `GET /rest/api/3/issue/createmeta/{key}/issuetypes` only. Jira returns issue types only when the app can see the project and create there, so this is the combined Browse/Create capability check and exercises the same path canvas creation uses. A 404 remains missing-or-hidden, 403 remains no-create, and other failures include the HTTP status in the settings error.

**Rejected alternatives:** keeping the separate project lookup (redundant and failed live on a project the create path could use); trusting the key without a Jira call (would defer permission failures to first canvas creation).

**Applies to:** `src/lib/canvasProject.js`, `src/lib/canvasProject.test.js`, `src/resolvers/index.js`; CONTRACTS §2.1.

### D56 — First-time canvas setup completes at Save project

**Status:** Resolved (2026-11-28)

**Question:** after selecting `KAN`, a manually created canvas produced seed ticket `KAN-121` but no `jiratack-canvas-index` master. The lazy ensure failure was swallowed, so setup looked saved while the visible Jira home for canvases did not exist.

**Resolution:** saving a non-empty canvas-ticket project now performs create-metadata validation, ensures the master, and verifies its centered pin before writing the setting. Any master or branding failure is returned to the admin with the issue key and permission guidance. Clearing the setting remains a no-Jira-write operation. Canvas creation still re-ensures the master as a repair path and now logs the result.

**Rejected alternatives:** keeping lazy-only creation (left first-time setup in an unverifiable intermediate state); saving first and warning later (configuration could point at a project with no usable index); creating the master without verifying branding (setup could report success while the visible brand was missing).

**Applies to:** `src/lib/canvasProject.js`, `src/lib/canvasProject.test.js`, `src/lib/canvas.js`, `src/resolvers/index.js`, `src/ui-kit/admin/index.jsx`; CONTRACTS §2.1.

### D57 — Inline images reference the media-service UUID

**Status:** Resolved (2026-11-28)

**Question:** every inline-image PUT failed live with `ATTACHMENT_VALIDATION_ERROR` even though the attachment existed: ADF media nodes were given the numeric attachment id, but Jira expects the media-service UUID.

**Resolution:** after upload (or for the existing file), resolve the media UUID through `GET /rest/api/3/attachment/content/{id}`, whose 303 redirect carries the `/file/<uuid>/` path, and reference that UUID in the `media` node with an empty collection. Resolution failure fails the branding closed with a logged reason instead of writing a doomed description. Live probe on KAN-120 returned media id `e5a666bf-…` for attachment 10127; the temporary probe action was removed after use.

**Rejected alternatives:** keeping the numeric attachment id (rejected by Jira on every write); uploading through the media service directly (needs new egress and auth surface for something the redirect already provides).

**Applies to:** `src/lib/canvasTickets.js`, `src/lib/canvasTickets.test.js`; CONTRACTS §2.1, `jiratack-canvas-index` label entry.

### D58 — Dashboard and launcher read ticket linkage from KVS

**Status:** Resolved (2026-11-29)

**Question:** Phase 5 of the canvas-tickets plan: the dashboard/launcher should show each canvas's ticket state with filters working off KVS, not off a Jira scan — but the per-canvas ticket scan drives open/total counts and the read model stores keys only.

**Resolution:** display the linkage that already lives in KVS and leave the counts on the scan. Each canvas entry carries its seed ticket key (the record key when Jira-shaped) with a Jira browse link, plus a project dropdown populated from KVS seed-key prefixes; the dashboard header links the master index ticket from the `canvasMasterTicket:<project>` guard row. All three read from KVS with no Jira lookup and fail closed to nulls (no link, no filter option). No new KVS writes, no schema change, no staleness beyond what the records already carry. The open/total counts stay on the live per-user scan — precomputing them would need per-issue status in KVS, which rots on out-of-band Jira edits and leaks cross-project visibility into a shared cache.

**Rejected alternatives:** a full KVS read path for counts/filters (stale statuses, permission leakage through a shared cache, a new invalidation regime); a separate project lookup per canvas (reintroduces the Jira calls Phase 5 removes).

**Applies to:** `src/resolvers/actions/dashboard.js`, `src/webtrigger/actions/listCanvasesForUser.js`, `src/custom-ui/dashboard/`; SPEC §8.1; CONTRACTS §§3.8, 4.2.

### D59 — Bookkeeping tickets stay Done and never block deletion

**Status:** Resolved (2026-11-29)

**Question:** two live defects shared one root: bookkeeping tickets surfaced where only real work belongs. (1) Creating a canvas in `KAN` produced an `Epic` seed, because the default issue type was the first non-subtask — and Epic is listed first. (2) Deleting that canvas was then refused for its own open seed ticket, which the seed-deletion path could never reach.

**Resolution:** seed creation prefers `Task`, then any non-subtask non-Epic type, then the old fallback (shared picker, also used for masters). Both seed and master creation attempt a transition to `Done` — best-effort, logged, never failing the ticket (the plan's Done-status fallback, applied at creation rather than verified per project). The master transitions only after its branding lands, so a scheme where Done locks edits cannot strand setup in a state its own verification rejects; a seed transitions right after its metadata write, while its centered thumbnail still arrives on first capture (a strict scheme could refuse that later write, in which case the record thumbnail remains the card image). The delete guard excludes the canvas's own seed ticket, which is deleted (or marker-labelled on refusal) as part of the deletion. Existing Epic seeds are left alone: retyping other people's tickets is out of scope.

**Rejected alternatives:** verifying transitions per project at selection time (needs a sacrificial issue to probe with); forcing the delete through without the guard (would orphan open work tickets); leaving Epic seeds and patching the display to hide them (hides the workflow problem instead of fixing the default).

**Applies to:** `src/lib/canvas.js`, `src/lib/canvasTickets.js`, `src/resolvers/actions/admin.js`, `src/lib/canvasSeed.test.js`, `src/lib/canvasTickets.test.js`, `src/resolvers/actions/admin.test.js`; SPEC §8.1; CONTRACTS §§3.9, 4.8.

### D60 — Per-canvas project choice at creation

**Status:** Resolved (2026-11-29)

**Question:** once the canvas-ticket project was configured, every new canvas silently filed its seed there — the New canvas panel never sent the `projectKey` the backend already accepted, so there was no way to place a canvas in another project.

**Resolution:** the panel offers a project dropdown with the canvas-ticket project first, then every project the admin can create in (live `project/search?action=create`, one call per 2-minute dashboard snapshot) merged with the enabled configured projects; projects disabled in settings are excluded. The explicit choice flows through the existing `projectKey` path, where Jira enforces the admin's own access natively. When the search fails the list falls back to the previous KVS-only options; omitting the choice keeps the previous default. Existing canvases are untouched — their seeds already exist in their projects, and Jira has no single-issue move to relocate them.

**Rejected alternatives:** KVS config only (shipped first; the configured-project set is only populated when an admin saves a project's settings page, so real installs saw just the ticket project); moving existing seeds between projects (no single-issue move endpoint; recreating tickets orphans history).

**Applies to:** `src/resolvers/actions/dashboard.js`, `src/custom-ui/dashboard/App.jsx`, `src/custom-ui/dashboard/api.js`, `src/custom-ui/dashboard/components/CreateCanvasPanel.jsx`; SPEC §8.1; CONTRACTS §4.2.

### D61 — Ticket evidence and save latency

**Status:** Resolved (2026-11-29)

**Question:** three reported defects shared one root: the save path gave no observable reason for what it did. (1) Tickets arrived without screenshots and neither the envelope nor the UI said why — the create path logged and proceeded where the move path already warned `screenshot-not-attached`. (2) The card preview could carry our own sidebar as a masked strip when the viewport render overran and the card fell back to the tab-captured ticket shot. (3) The Add-to-ticket wait showed nothing until a 300 ms-delayed toast, and the card-preview render sat serially between Create and the Jira call, so a heavy page read as a dead click.

**Resolution:**
- A sent screenshot the server cannot assemble or Jira refuses to store returns `warning: "screenshot-not-attached"` in the success envelope (CONTRACTS §3.3 step 9), and the toast says the ticket was created but its screenshot was lost. No screenshot sent (capture failed, or the reviewer removed it) stays quiet — the composer already said the ticket would have no image.
- The seed-thumbnail `writePoints` declaration moved above the branch that counts its writes; the use-before-declaration threw a `ReferenceError` on every first-ticket create for a real-key canvas (proven in production logs), silently dropping the seed's ledger points.
- Capture outcomes (tab vs in-page, milliseconds, failure reason) go through `jlog`, so the sidebar tooltip and `window.__jiratackLog` show the path when a ticket later has no image. The chrome raster exclusion lists every JiraTack host id explicitly instead of relying on the overlay subtree alone.
- The capture popover stays up as the interstitial while the capture runs, with inputs frozen and a live "Preparing screenshot…" status; Cancel/Escape stay live. The card-preview render starts before the chunked uploads and runs alongside them instead of after.

**Amended 2026-12-07 — the visible interstitial is in the sidebar.** The tab capture hides the composer for its clean bitmap, so the composer's own busy line cannot be the wait. A skeleton ticket is shown in the sidebar (which is masked out of the evidence) from Add until the form opens. The composer still freezes and Escape still cancels.

**Amended 2026-12-24 — S6-02:** a file or recording upload failure is caught per item and no longer aborts the ticket save; the form counts failed uploads, sends `attachmentFailures` on `createIssue`, and the server returns `warning: "attachment-failed"` (toast says the ticket was created but some attachments failed). Both recording capture and save pre-check against the shared 10 MiB / base64 upload ceiling even before Jira's per-file limit answers.

**Rejected alternatives:** eager capture at pin-drop (removes the Add wait entirely, but the page can change under the held bitmap and the held data URL costs memory per dropped pin); a blocking modal spinner (a modal for a wait that usually lasts under a second would flash and steal focus); warning when no screenshot was ever sent (noise — the composer already covers that case); keeping the busy line only in the composer (the tab capture immediately hides it, leaving a blank wait).

**Applies to:** `src/webtrigger/actions/createIssue.js`, `src/webtrigger/actions/createIssue.test.js`, `src/bookmarklet/screenshot.js`, `src/bookmarklet/screenshotChrome.test.js`, `src/bookmarklet/capturePopover.js`, `src/bookmarklet/index.js`, `src/bookmarklet/form.js`, `src/bookmarklet/styles.css`; SPEC §§10.3, 19; CONTRACTS §3.3.

### D62 — Pin-form home project and lookup latency

**Status:** Resolved (2026-11-29)

**Question:** four reports shared one root: filing felt slow and wrong. (1) The sidebar form took ~7 s to populate after a pin drop: the issue-type/priority/limits lookups ran only after Add, three cold round trips behind the capture. (3) Create felt slow for the same reason plus a full-density in-page raster on high-density screens. (2) The pin form's project dropdown never defaulted to the canvas's home project — only to the last-used or sole permitted project — so seeds filed in another project (D60) still produced pins in the wrong one. (4) Tickets still arrived imageless on pages where the raster fails; the D61 log lines now discriminate the leg, but the client gave no version or path evidence until asked.

**Resolution:**
- The pin form defaults to the canvas's home project first (the seed ticket's project from `getPinsForCanvasAndUrl.seedProject`), when the reviewer's claims may create there; then last-used, then the sole permitted project. The previous rules are unchanged underneath.
- Right after the pins load and again when the capture popover opens, the client prefetches issue types for the likely project plus priorities and attachment limits into a per-page-load 5-minute `api.js` cache (failures never cached). The sidebar form opens onto warm lookups; a repeat ticket pays no round trips.
- The in-page raster is capped at 1x: on high-density screens it rendered up to 4x the pixels for the same 800px evidence crop. Standard-density output is byte-identical to before.
- The SDK logs its version at init (`sdk <hash> ready`), so the sidebar tooltip proves which client a report came from; capture outcomes already log the path and cost (D61).

**Rejected alternatives:** caching lookups in the extension background across page loads (stale catalogue risk; the per-page cache already covers the repeated-ticket case that hurt); eager capture at pin-drop (rejected in D61, unchanged); blocking the form until lookups resolve (the old wait, relocated — the form renders at once and fills in, as before).

**Applies to:** `src/webtrigger/actions/getPins.js`, `src/webtrigger/actions/getPins.test.js`, `src/bookmarklet/api.js`, `src/bookmarklet/index.js`, `src/bookmarklet/screenshot.js`; SPEC §10.3; CONTRACTS §3.2.

### D63 — Chunked recording relay

**Status:** Resolved (2026-11-29)

**Question:** attaching a video crashed the extension off the browser (reload from `chrome://extensions` to recover). A 60-second recording is ~15 MB base64, and it travelled as one `jiratack-record-result` message through the offscreen document, the service worker, the tab and the page — each hop cloning the whole string. The console warnings in the report (absolute-position pins, `onStartSave`) were benign diagnostics, not the cause.

**Resolution:** results over 1 MB travel as 1 MB `jiratack-offscreen-result-chunk` pieces (`{ index, total, data }`), forwarded unchanged by the worker (`jiratack-record-result-chunk`) and the bridge, and reassembled by `requestId` on the page (out-of-order and duplicates tolerated, exact-count completion, ≤128 pieces; the 70 s watchdog still bounds a stalled relay). Small results keep the single message, so existing flows are untouched. When the tab path proves broken — start timeout, or the worker reporting it unavailable — the page fails fast for the rest of the session so the next ticket goes straight to the display-picker fallback instead of hanging 6 seconds per attempt (and re-poking the broken path); a page reload resets the verdict. No bitrate, duration or quality characteristics change.

**Rejected alternatives:** failing oversize recordings fast in the offscreen doc (a full-length recording would always fail — the cap, not the relay, would become the feature); Blob transfer instead of base64 pieces (still copies per hop, plus the upload path needs base64 anyway); moving the upload into the worker (the draft, preview and retry all live in the page).

**Applies to:** `src/extension/offscreen.js`, `src/extension/background.js`, `src/extension/bridge.js`, `src/bookmarklet/recording.js`, `src/bookmarklet/recording.test.js`; CONTRACTS §5.2; SPEC §10.5.

### D64 — Un-wedging a hung record start

**Status:** Resolved (2026-11-29)

**Question:** on one setup the tab path never answers record-start at all — no error, no result — while screenshots and API calls work. A hung `getUserMedia` left the offscreen `request` set forever, so every later attempt failed instantly with "already in progress" until a reload, and the page waited out its own 6-second timeout with no explicit reason.

**Resolution:** the offscreen stop now always releases a recorder-less pending start (and a late-resolving stream is released instead of recorded into the void); a start arriving while one is pending still reports "already in progress" to preserve single-flight. The worker watches each forwarded start and, after 12 seconds of silence, errors the tab explicitly and sends an offscreen stop to unwedge it. The page posts a record-stop when its own 6-second start timeout fires. None of this changes the healthy path — timers only fire when something is already wrong. Accepted cost: a start slower than 6 seconds (cold offscreen on a slow machine) fails over to the picker even though it might have succeeded, and the session-sticky flag keeps it there until reload.

**Rejected alternatives:** treating "already in progress" as a broken path (it is the correct transient signal while a recording runs; the fix makes it transient again instead); shortening the page timeout below the offscreen cold-start budget (slow machines would false-positive into the picker).

**Applies to:** `src/extension/offscreen.js`, `src/extension/background.js`, `src/bookmarklet/recording.js`, `src/bookmarklet/recording.test.js`; CONTRACTS §5.2.

### D65 — Crash-surviving breadcrumbs for record start

**Status:** Resolved (2026-11-30)

**Question:** a recording crash produced no evidence at all. The service worker dies with its console, so the page's log showed only `start posted` and then silence — enough to know the chain stopped, not which call killed it. Three rounds of fixes were aimed at state-machine guesses because the failing step was unobservable.

**Resolution:** the worker writes one `jiratackRecordTrace` row to `chrome.storage.local` before each step of record-start (`received`, `offscreen-ready`/`offscreen-failed`, `no-tabcapture-api`, `getMediaStreamId-calling`/`-ok`/`-failed`, `offscreen-start-sent`, plus each `offscreen-*` reply). Storage outlives the worker, so the last row names the call that killed it. Every record attempt first posts `record-trace`; the bridge forwards `jiratack-record-trace-result` and the page logs `previous attempt died at "<step>"` into `__jiratackLog`. Cost is one storage write per step, only on the record path.

**Rejected alternatives:** console logging alone (lost with the worker — the original problem); a page-side ring buffer (the page survives, but it cannot see which worker call failed); reading the trace from the service-worker console only (requires the user to open the right console after a reload, and the earlier tooltip advice already proved that too fragile).

**Applies to:** `src/extension/background.js`, `src/extension/bridge.js`, `src/bookmarklet/recording.js`; CONTRACTS §5.2.

### D66 — Recording start: worker-minted stream, bounded audio

**Status:** Resolved (2026-11-30)

**Question:** breadcrumbs (D65) showed an attempt dying at `offscreen-start-sent` — the worker dispatched the start and the offscreen document never replied. Minting the id inside the offscreen document instead settled it: it failed immediately with "The current tab could not be captured", so **that document cannot call `tabCapture`** in Brave, and the worker's id was never the problem.

**Resolution:** the worker mints the stream id (it works there) and the offscreen document uses it directly, keeping its own mint only for builds where none was supplied. The hang was `getUserMedia` on the tab stream; the eventual cause is D70 — **tab audio kills the renderer**, so the silent recorder now requests video only. The audio-attempt race described in the original revision was removed with the audio request itself. Remaining timeouts: 8 s for the video-only open, 3 s for a fallback mint, 12 s in the worker. Every offscreen step writes an `offscreen:*` breadcrumb, so any future failure names the line instead of timing out.

**Rejected alternatives:** video-only always (loses tab audio where it works); raising the audio timeout (it hung indefinitely, so any bound is the same fix with more waiting); moving the recorder into the worker (service workers have no DOM or `MediaRecorder`).

**Applies to:** `src/extension/offscreen.js`, `src/extension/background.js`; CONTRACTS §5.2.

### D67 — Bridge budgets and parallel attachment writes

**Status:** Resolved (2026-11-30)

**Question:** recording worked, then filing failed with `BRIDGE_TIMEOUT`. One flat 20 s bridge budget covered every call, and `createIssue` answers only after it has uploaded every attachment to Jira — so a video attachment pushed a healthy create past the budget and the client reported a failure for a ticket that had landed. The serial attachment loop also made the response the sum of every file.

**Resolution:** bridge budgets are per action (`createIssue` 60 s, upload legs and the pin read 30–45 s, everything else 20 s) and the timeout error names the action and its budget. Attachments — the ticket screenshot and every file — now attach concurrently, each still isolated so one failure costs neither the ticket nor the other files. Ledger counting is unchanged: one point per completed write.

**Rejected alternatives:** raising every call to 60 s (a stuck chunk would hold a form open for a minute); keeping the serial loop and only extending the timeout (it treats the symptom and still scales the wait with the file count).

**Applies to:** `src/bookmarklet/transport.js`, `src/bookmarklet/transport.test.js`, `src/webtrigger/actions/createIssue.js`, `src/webtrigger/actions/createIssue.test.js`; CONTRACTS §3.3.

**Amended 2026-12-24 — S2-09:** `qaSubmit` gets a 60 s bridge budget too, because a reviewed submit can create or update up to 30 ticket groups; the server rejects more than 30 groups before any Jira write.

### D68 — Browser crash on create with a recording (open, cause unknown)

**Status:** Open — instrumented, not fixed (2026-11-30)

**Question:** a create with a ~12-second recording attached crashed the **whole browser**, not just the extension.

**Correction:** an earlier revision of this entry claimed memory exhaustion and capped recording at 20 s / 700 kbps. That was wrong: 12 s at 1.5 Mbps is ~2.3 MB (~3 MB base64), which cannot exhaust a browser. The caps were derived from the 60-second maximum rather than from the recording actually made, and have been **reverted** — do not re-cap duration or bitrate to chase this.

**What is kept (useful regardless of cause):** the video preview uses an object URL, so the binary never sits in the DOM as a string; the save log reports the recording size (`save: starting (recording X MB, files N)`), so any future crash can be correlated with the actual bytes; the worker's API relay gained the missing handler for a failed `response.text()`, which could otherwise terminate it mid-request; every non-chunk API call writes an `api:<action>` breadcrumb.

**Next evidence needed:** `brave://crashes` names the process that died (browser, renderer, extension). A page-level log cannot survive a browser crash, so the crash report — not our own logging — is the artifact that will place this.

**Applies to:** `src/bookmarklet/form.js`, `src/bookmarklet/recording.js`, `src/extension/background.js`; SPEC §10.5.

### D69 — Recorder override for diagnosis

**Status:** Resolved (2026-11-30)

**Question:** a video create crashes in the extension in plain Chrome, while the bookmarklet — same server path, same chunked upload, no extension — works. That leaves two extension-only suspects, and they need separating: the silent tab capture (`tabCapture` → offscreen recorder) and the bridge carrying video-sized chunks to the worker.

**Resolution:** `?jiratack_record=picker` forces the in-page recorder inside the extension (`?jiratack_record=tab` forces the silent one). The active path is logged (`recording: tab path` / `recording: picker path`). This is a permanent escape hatch, not a temporary patch: any future tab-capture fault has a working recorder one query parameter away. The default is unchanged.

**Rejected alternatives:** a build that removes the silent path (destroys the feature to diagnose it — rejected by the reviewer, correctly); guessing between the two suspects (already tried, and wrong twice).

**Applies to:** `src/bookmarklet/index.js`, `src/bookmarklet/recording.js`, `src/bookmarklet/form.js`; SPEC §10.5.

### D70 — Tab audio was killing the renderer

**Status:** Resolved (2026-11-30)

**Question:** the extension crashed at **Record screen** in plain Chrome, before any ticket existed. The picker inside the same extension worked, exonerating the browser, the bridge, the chunked upload and the server.

**Resolution:** two probes behind the existing query parameter split the two calls. `?jiratack_record=probe` (stream id obtained, no `getUserMedia`) survived, so `chrome.tabCapture.getMediaStreamId` is sound. `?jiratack_record=videoonly` also survived, so the fatal call was `getUserMedia({ audio: true, video: tab })` — **requesting tab audio kills the renderer**, before any MediaRecorder exists. The silent recorder is now **video-only, unconditionally**: a crash cannot be caught, timed out or retried, so the request is gone rather than guarded. The picker path keeps audio because the browser asks the reviewer for it.

The `probe` mode stays as a permanent diagnostic; `videoonly` is accepted but is now simply the default behaviour.

**Rejected alternatives:** keeping audio behind a timeout (the failure is an immediate process death, so no timeout can run); keeping audio behind an opt-in flag (it crashes the browser; there is no safe way to offer it from the silent path).

**Applies to:** `src/extension/offscreen.js`, `src/extension/background.js`, `src/extension/bridge.js`, `src/bookmarklet/recording.js`, `src/bookmarklet/form.js`, `src/bookmarklet/index.js`; SPEC §10.5; CONTRACTS §5.2.

### D71 — Reverted: the form's duplicate refusal was not the problem

**Status:** Parked — did not reproduce (2026-11-30)

**What was changed:** the form's completed-duplicate refusal was briefly removed (5.212.0). That answered a question nobody asked — the report was that a duplicate was detected at all — and hid the symptom instead of explaining it, so it was reverted in 5.213.0. The form refuses a completed duplicate exactly as before.

**Where it stands:** the refusal did not reproduce on a fresh attempt, so no logic was changed on an unreproducible symptom. The identity behind every submit is now logged — canvas, URL, summary, text change, selector, pin position — and a refusal adds the stored signature, its timestamp and the new one. If it recurs, those four lines name the field that matched, or show that the stored record was stale, without guesswork.

**What is known about the check:** it compares one stored `jiratack:last-submit` record (per tab, 30-minute window) and its signature covers only those five fields. Description, project, issue type, priority, assignee, parent, files and the recording are not part of it — so two submissions the reviewer considers different can be classified identical.

**Applies to:** `src/bookmarklet/form.js`, `src/bookmarklet/index.js`; SPEC §10.5.

### D72 — Bound the recording by scaling the capture

**Status:** Resolved (2026-11-30)

**Question:** a 10-second silent recording came back as 6.0 MB base64 (~4.5 MB binary, ~3.6 Mbps) although the recorder was configured for 1.5 Mbps. `videoBitsPerSecond` is only a hint and tab capture ignored it, so a 60-second clip would be ~27 MB — about 135 upload chunks, and the reason saves with video feel heavy.

**Resolution:** the captured surface is capped at the source — `maxWidth: 1280`, `maxHeight: 720`, `maxFrameRate: 15` on the tab stream — because bytes scale with pixels, and that is the only lever the platform honours. `videoBitsPerSecond` stays as a hint. The chosen stream settings are recorded in the breadcrumb (`gum-resolved … WxH@fps`) and the page log prints `recording: captured X MB` and `recording: source WxH, Ns`, so the effect is verifiable after one recording instead of assumed.

**Rejected alternatives:** relying on `videoBitsPerSecond` alone (proven ignored); re-encoding through a canvas each frame (full control of size, but a per-frame draw plus a second `captureStream` is a new moving part in the path that just stopped crashing).

**Applies to:** `src/extension/offscreen.js`, `src/bookmarklet/form.js`; SPEC §10.5.

### D73 — URL groups show the canonical URL; fit states its own reason

**Status:** Resolved (2026-11-30)

**Question:** two reports. (1) The sidebar grouped ten tickets under a heading that carried `?jiratack_record=videoonly`, and removing the parameter from the address bar changed the heading but not the grouping — inconsistent to look at. (2) Fit page was switched on while the page plainly was not fitted.

**Resolution:** the group **key** was already `normalizeUrl(pin.url)` (so grouping was correct), but the **label** used the raw stored URL, and old pins still carry the control param. The label now uses `stripDeepLinkParams(pin.url)` — the same canonical form new pins store — so old and new tickets read identically. For fit, the mode switch and the applied layout disagreed with no evidence why, so `applyLayoutMode` now logs its inputs (`request fit (viewport X, panel Y, min 0.5)`), the applied zoom, or an explicit `fit declined` line. No behaviour change: the next toggle names the cause instead of inviting another guess.

**Rejected alternatives:** rewriting stored pin URLs to strip the param (mutating ticket metadata for a display concern, and the server is the source of truth); changing fit heuristically without the numbers (this is exactly the guessing that has cost the day).

**Applies to:** `src/bookmarklet/sidebar.js`, `src/bookmarklet/index.js`; SPEC §10.5.

### D74 — Fit mode was zooming without reserving space

**Status:** Resolved (2026-11-30)

**Question:** Fit page reported `fit applied at zoom 0.810` yet the page was plainly not fitted — it filled the window and ran under the sidebar.

**Cause:** fit only set `zoom` on `<body>`. Push mode reserves the panel with `html { margin-right: 320px }`; fit never did. Zoom alone does neither of the two things Fit is for: `width: 100%` still paints across the whole window (running under the panel), and the body lays out at `innerWidth / zoom` — a *wider* width than the window — so breakpoints move. Both symptoms are the ones Fit exists to prevent: observing the page at its real layout width, and keeping elements from landing under the panel.

**Resolution:** fit now reserves the panel on `<html>` (outside the zoomed body) exactly as push does, without narrowing the body — push narrows too, and doing both would reserve twice. With the reservation the body lays out at exactly `innerWidth` (`(innerWidth − panel) / zoom`) and paints at `innerWidth − panel`, so the layout width is preserved and the page clears the panel. `restorePushLayout` already restores that margin, so mode switches and teardown are unchanged.

**Rejected alternatives:** narrowing the body as well (double reservation, page ends far short of the panel); scaling with `transform` instead of `zoom` (loses fixed-position layout, which is why `zoom` was chosen originally); shrinking the overlay (it must stay 1:1 for touch targets).

**Applies to:** `src/bookmarklet/layout.js`, `src/bookmarklet/index.js`; SPEC §10.5.

### D75 — Page-width emulation: measured, and impossible without the debugger

**Status:** Open — approach rejected by measurement; decision needed (2026-11-30)

**Question:** can the viewport bar present a page at a width the display cannot show (e.g. 2000 px on a 1680 px screen, or 375 px), the way DevTools' responsive mode does?

**What was measured, not assumed:** an implementation was built and tested — reserve the panel on `<html>`, set `zoom = (viewport − panel) / target` on `<body>` — on the theory that the body would lay out at the target width and breakpoints would fire. It does not. With a 756 px window and a 1600 px target: media queries still reported the real 756 px width, and the body still laid out at its normal width. Zooming the **root element** instead was also measured and behaves the same (`matchMedia('(min-width: 1400px)')` unchanged by `zoom: 0.5`). `zoom` scales what is painted; it never changes the layout viewport. The code was reverted rather than shipped looking like emulation.

**What that leaves:** only the debugger protocol actually changes the emulated viewport (`Emulation.setDeviceMetricsOverride`), which requires the `debugger` permission, shows a persistent "Chrome is debugging this browser" banner, excludes DevTools from running at the same time, and does not exist in Firefox. That is a product decision, not an engineering one.

**Kept:** a harness assertion recording the constraint (`width emulation is impossible with zoom: media queries ignore it`), so the next attempt meets the measurement instead of re-deriving it.

**Applies to:** `scripts/extension-harness/run.mjs`; SPEC §10.5 (unchanged behaviour).

### D76 — Pin hover names the ticket; selection is blue, linkage is red

**Status:** Resolved (2026-12-01)

**Question:** two small usability gaps. (1) Hovering a pin showed nothing, so with several pins on a page the reviewer could not tell which ticket a pin belonged to without clicking it and reading the sidebar. An earlier stance (D33 follow-up) deliberately avoided a popup; this reverses it. (2) The hovered card and the selected card were both red — the card under the pointer looked the same as the card that had been picked.

**Resolution:** a single shared label in the pin layer names the hovered pin's ticket key (`#172B4D` pill above the pin); pending pins read `Saving…` and relabel when they reconcile to a real key. One shared element rather than a per-pin child, because a child would inherit the pin's 1.3× hover scale; it is pointer-transparent (never intercepts a click or a drag) and hides when the pin is outside the viewport, since a clamped label in the corner would point at nothing. Pins keep their own language — red normally, green when Done, red ring when selected — and the **cards** take blue for selection (`#0052CC`), leaving red to mean "these two belong together" in both hover directions. A selected Done card keeps its blue selection with the Done badge carrying the status.

**Rejected alternatives:** per-pin label children (inherit the hover scale, cannot be clamped without fighting it); a native `title` (a one-second delay and no control over placement); turning the selected **pin** blue as well (green already means Done, so a selected Done pin would have three competing colours and blue would mean nothing on the page).

**Applies to:** `src/bookmarklet/pins.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.3.

### D77 — A closed QA gate explains itself, and can fix itself

**Status:** Resolved (2026-12-01)

**Question:** the QA dock vanished from the sidebar with no explanation. The gate needs the installation flag *and* a per-browser opt-in; the installation flag was on (admin page confirmed), so the missing half was `jiratackQaTools` in the extension's own storage. Nothing in the product said so, and the only way to set it was a checkbox on the extension options page — which Chrome does not surface for this unpacked build, and whose URL cannot be handed out because the extension ID differs per install (an attempt to open the Brave ID in Chrome returned `ERR_BLOCKED_BY_CLIENT`).

**Resolution:** when the gate is closed for a reason the reviewer can act on, the sidebar renders the dock switch position as a hint instead of nothing: `QA tools — open settings`, with the reason as its title (browser opt-in missing vs installation flag off vs guest). Because the extension ID varies, the hint is **actionable** — it posts `open-options` through the bridge and the worker calls `chrome.runtime.openOptionsPage()`, so the reviewer lands on the exact page without ever seeing an ID. A hidden feature now names itself and offers the one click that brings it back. The two gates and the reason they are shut are also logged (`QA gate off (available=…, preference=…)`).

**Rejected alternatives:** naming the options URL in the hint (the ID is per install, and the Brave→Chrome move showed how badly that fails); treating the browser preference as optional and showing the dock anyway (it must remain an explicit opt-in — the pack is a licensed extra); surfacing the preference on the Jira admin page (it is per browser, and the admin page is per site).

**Applies to:** `src/bookmarklet/sidebar.js`, `src/bookmarklet/index.js`, `src/extension/bridge.js`, `src/extension/background.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D78 — Resizing the QA dock re-reserves the page

**Status:** Resolved (2026-12-01)

**Question:** after narrowing the QA dock, whitespace appeared between the page and the panel; widening it let the page run underneath. The page reserves space for whichever panel is open (D53/D74), but the dock changed its own width without telling the layout, so the reservation kept the width from when it was opened.

**Resolution:** `setWidth` — the one place the dock's width changes, used by the drag grip and by Wide/Restore — now reports the change, and the SDK re-syncs the layout through a one-per-frame scheduler (a drag fires pointer events continuously; one reflow per frame is enough). The layout's own width comparison still decides whether anything is re-applied, so a no-op resize costs nothing. Opening and closing the dock already re-synced; this closes the width case.

**Rejected alternatives:** re-syncing on every pointer move (a full layout re-apply per event during a drag); re-applying only on drop (the dock visibly outruns the page while dragging, and the same bug returns for Wide/Restore, which have no drop).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/index.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D79 — Languages are shipped, not uploaded

**Status:** Resolved (2026-12-01)

**Question:** the spelling base dictionary was wrong for the domain — `transformative`, `scalable`, `observability`, `roadmap` and 10 of 46 other common derived/modern words were flagged — and every customer had to fix that themselves by uploading a Hunspell `.aff`/`.dic` pair per language, through a chunked upload, an offscreen parse and an 8 MB browser cache. The cost of the wrong base dictionary was pushed onto the customer, forever.

**Resolution (this step):** the customer upload path is **removed** — the QA settings Languages section, `uploadCanvasQaLanguage` with its begin/chunk/finish legs, `deleteCanvasQaLanguage`, the `qaLangPack` webtrigger action, `qaLanguagePacks.js`, `languageValidate.js`, `languageWords.js` and the pack-registration relay through the worker and offscreen document. The build ships the dictionaries it supports (English and Spanish), a scan names only a language id, and the per-canvas `Language` setting picks among them (or `auto`). A language the build does not ship fails with "No <XX> dictionary is included" instead of being checked as English. QA settings now manages Custom Terms and glossaries only.

**Still open, and accepted as the next step:** the base lexicon itself. `dictionary-en` remains the shipped English list, so the false positives above remain until the lexicon is replaced — generated at build time, frequency-ranked plus a domain supplement, with derived forms frozen into the data so runtime stays a pure lookup (measurements: a runtime suffix-stripping fallback accepted 3 of 50 real typos, so heuristics are rejected). Custom Terms and glossaries are unchanged and remain the per-site vocabulary layers.

**Rejected alternatives:** a heavier Hunspell dictionary alone (the gap is derived forms and modern vocabulary, not headword count); runtime suffix heuristics (6% false-accept); externalising to Google suggestions (sends page content to a third party — unacceptable for QA of regulated sites — and is not a spelling API).

**Amended 2026-12-04 (D94):** removing uploads also removed the only way a French page could use a French dictionary. Bundled languages stay the default, and other free dictionaries are now fetched from a pinned catalogue on demand — no customer upload, no paid service, no bytes in Forge.

**Applies to:** `src/resolvers/actions/admin.js`, `src/resolvers/index.js`, `src/webtrigger/api.js`, `src/bookmarklet/{index,api,qaSpelling}.js`, `src/extension/{background,bridge,offscreen,spelling-entry}.js`, `src/custom-ui/dashboard/{api.js,components/QaSettings.jsx}`, `src/shared/languages.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6; CONTRACTS §3.20.

### D80 — The text preview replaces instead of striking

**Status:** Resolved (2026-12-01)

**Question:** the inline "View on page" preview rendered removed words struck in red *and* the replacement in green, so a sentence became longer than either version. On a long paragraph that reflowed everything below it — the very layout a QA reviewer is trying to observe.

**Resolution:** the inline preview now **replaces** the removed words: they are not rendered at all, and the replacement carries the existing green background plus a dotted green underline, which marks it without adding width. The paragraph therefore reads at roughly the length the edit will actually produce. What was removed is still recorded in three places — the ticket card's `Original → Suggested`, the form's text-change card, and the issue metadata — so the page preview was never the only record. The floating `old → new` bubble is deliberately unchanged: it sits outside the page flow, so it cannot reflow anything, and it is the only place the pair is visible when the inline preview cannot apply.

**Amended 2026-12-07 — multi-node selections replace too.** A selection spanning a `<br>` or inline element used to fall back to the bubble, which showed a struck original over the page and did not read as the proposed change. The whole range is now extracted and replaced in place, so the page still shows only the suggested text. The bubble remains only when a range cannot be replaced safely (stale/unusable, or several overlapping changes shown together).

**Rejected alternatives:** keeping the strikethrough (the reflow is the bug); colour alone without the underline (easy to miss on an already colourful page, and the harness proves the underline survives); collapsing the bubble entirely (it is still the honest fallback when a range cannot be replaced).

**Applies to:** `src/bookmarklet/textPreview.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.5.

### D81 — The duplicate guard is a real compare-and-set

**Status:** Resolved (2026-12-01)

**Question:** two tickets (`KAN-144`, `KAN-145`) were created for one action. The server log showed two `createIssue` invocations **2 ms apart**. The guard did `kvs.get` → create → `kvs.set`: both invocations read "nothing recorded", both created, both recorded. A read-then-write is not a guard against a concurrent duplicate, which is the only case it exists for.

**Resolution:** the guard is now a claim. Before creating, the invocation reserves the content key with `kvsSetIfAbsent` (`FAIL_IF_EXISTS`) carrying a token; the winner creates and overwrites the claim with the ticket key, and a loser polls that key instead of creating — returning the winner's ticket, or "That ticket is already being created" if the winner has not finished. Any create that Jira rejects **releases** the claim so a retry is not blocked; a claim older than 90 s is treated as a dead invocation and taken over; a recorded ticket older than the 30-minute window is cleared so it cannot block a new one. `findRecentDuplicate` is gone: its read-then-write shape was the bug, and leaving it exported would invite the same mistake.

**Rejected alternatives:** a longer client guard (the two submissions were genuinely concurrent server-side); Jira JQL search before create (too slow to close a milliseconds window, and eventually consistent); a per-install lock (serialises every create for every reviewer).

**Applies to:** `src/lib/issueDedupe.js`, `src/lib/issueDedupe.test.js`, `src/webtrigger/actions/createIssue.js`, `src/webtrigger/actions/createIssue.test.js`; CONTRACTS §3.3.

### D82 — One tool at a time, at a readable size

**Status:** Resolved (2026-12-01)

**Question:** the QA dock put twelve tools, their statuses, their results and their actions in one 480 px column, mostly at 10–11 px. It read as scrunched and small — the product ships an accessibility checker whose own labels sat below the comfortable reading size.

**Resolution:**
- **Index / workspace.** The dock opens on the tool list. Selecting a tool (or pressing Run) gives it the whole panel, with a named workspace bar and a back control. Rows are *hidden* rather than moved, so every existing handler, input control and result node keeps working — the change is navigation, not a rewrite.
- **Type and rhythm.** Tool names 13 px semibold, body 12 px, metadata 11 px; rows 10 px padding (~52 px tall), Run/Cancel 28 px minimum height with real padding.
- **Run / Rerun.** One label that flips after a completed or failed pass; it always means *this page, now*, replacing the previous result and timestamp.

**Deliberately unchanged:** the footer summary strip keeps counting runs and findings in both modes (the cross-tool view a pure takeover would lose), and the container bar plus the "No container yet" notice stay pinned at the top.

**Rejected alternatives:** expanding rows inline (the old behaviour: three runs stacked into a scroll); a modal takeover (a second focus trap inside an overlay already docked over the page); separate Run and Rerun buttons (dead space before the first run, and a "which one" moment).

**Next, not in this change:** richer per-tool workspaces (options sheets, filters, bulk actions) now that they have room, and the lexicon replacement for spelling (D79).

**Applies to:** `src/bookmarklet/qa.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D83 — The workspace never scrolls sideways

**Status:** Resolved (2026-12-01)

**Question:** after the index/workspace split, opening a tool at a narrow dock width showed the workspace shifted left with its content clipped — reported as "not capable of fitting at smaller sizes". The list was set to `overflow: auto`, so any content wider than the panel turned the whole workspace into a horizontally scrolled surface, and `scrollIntoView({ block: 'nearest' })` then scrolled it sideways when the workspace opened.

**Resolution:** the panel's scroller is vertical only (`overflow-y: auto; overflow-x: hidden`), result lists scroll inside their own box, long unbreakable tokens (hashes, URLs in findings) wrap via `overflow-wrap: anywhere` on the detail block, and every `scrollIntoView` is `inline: 'nearest'` so opening a tool cannot pan the panel. The row's headline reflows (`flex-wrap`) at 320 px rather than pushing its controls past the edge.

**Verified:** the harness now opens a workspace at **320 px and 480 px** and asserts zero horizontal overflow at panel, scroller and detail level, and `scrollLeft === 0`. That check is what would have caught this before it shipped.

**Applies to:** `src/bookmarklet/qa.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D84 — The index shows a count, not the run

**Status:** Resolved (2026-12-01)

**Question:** two follow-ups from the first look at the new dock. The index still printed each run's full sentence (`24 misspellings · 45 places · 72 blocks · 35 names skipped…`) under the tool name, which both cluttered the list and pushed the Rerun button past the right edge — the row could not shrink because that text sat beside the button.

**Resolution:** the index and the workspace now carry different things.
- **Index:** a quiet count badge per tool (`5 findings`, `Clean`, `Failed`, `Running…`) and nothing else. An untouched tool shows no badge at all.
- **Workspace:** the run's own sentence, the timestamp and the page path — the text that needs room, in the place that has it.
- The sentence stays *populated* while hidden, so a restored result after navigation is readable without opening the tool, and existing diagnostics keep working.

**Verified:** the harness asserts the badge matches `N findings` / `Clean` / `Failed`, that it is visible in the index while the sentence and meta line are hidden, and that no horizontal overflow exists at 320 px or 480 px.

**Rejected alternatives:** truncating the sentence with an ellipsis in the index (still a sentence, still competes with the button); putting the whole sentence in a tooltip (invisible until hovered, and it is the first thing a reviewer wants after a run).

**Applies to:** `src/bookmarklet/qa.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D85 — One style vocabulary for the QA dock

**Status:** Resolved (2026-12-01)

**Question:** the dock's tools were styled with inline `style.cssText`: **290 raw hex literals**, **94 inline `font-size` declarations** and 158 `cssText` sites across 4,003 lines. Ten colours and five sizes were copied by hand into twelve tools — and 85% of that type was 10–11 px, which is why every tool read as small grey mush. Fixing one tool first would have meant copying the fix eleven more times.

**Resolution:**
- **Tokens** in `styles.css`, scoped to `#jiratack-overlay`: text/border/surface/primary/danger/warning/success colours, a five-step type scale, spacing, radii, shadow.
- **Primitives**: `.jt-btn` (`--primary`/`--danger`/`--ghost`), `.jt-chip` (`--active`), `.jt-badge` (`--failed`), plus shell text roles (`.jt-workspace-title`, `.jt-row-name`, `.jt-row-summary`, `.jt-row-meta`).
- **Builders** in `qaUi.js` (`button`, `chip`, `badge`, `sectionHead`) so tool code stops writing `cssText` for these.
- **The 10 px step is gone.** Every former 10 px usage now resolves through the 11 px token; the only smaller size left is a 10 px token used by count badges. This is a real, deliberate visual change: 50 of the 94 inline sizes were 10 px.
- **A ratchet** (`qaStyle.test.js`) fails if raw hex or inline font sizes rise: **19 hex / 0 inline sizes**, down from 290 / 84, plus assertions that every token used is defined.

**Rejected alternatives:** per-tool passes first (would bake eleven variants of the same fix); a one-shot rewrite of all 4,000 lines (unreviewable, and it would have mixed a restyle with behaviour); keeping 10 px behind a token to avoid a visual change (the small text *was* the complaint).

**Next:** phase 2 restyles the findings list and makes the bottom bar the single full view of a finding (hover+focus row actions, primary always visible); phase 3 walks the tools in usage order; the attribute-scanning false positives in spelling are a separate correctness fix.

**Applies to:** `src/bookmarklet/styles.css`, `src/bookmarklet/qaUi.js`, `src/bookmarklet/qaStyle.test.js`, `src/bookmarklet/qa.js`; SPEC §10.6.

### D86 — A finding is read in three tiers: headline, row, detail bar

**Status:** Resolved (2026-12-01)

**Question:** the open tool was a wall: two lines of telemetry in body text, five equal-weight pills, a filter box that read as a text field, 2–3 line quotes in every row, roughly 48 grey-on-grey buttons for 24 findings, and about 250 px of blank panel under a hard `max-height: 220px` list. Which of that is content and which is chrome?

**Resolution — three tiers, one place each:**
- **Headline.** `state` renders only the first `·` segment of the run's summary (`24 misspellings`) at 20 px/600 in `--jt-text`. Everything after it — places, blocks, skipped names — plus the tool's own detail (dictionary, words checked, % unrecognised) goes into a **Details** disclosure (`jt-workspace-head`, `jt-detail-body`). Segments identical in both lists are stated once. The meta line keeps only when and where (`14:32 · /pricing`), and goes warning-coloured when the result belongs to another page.
- **Sections, not boxes.** A hairline closes the header block; the `FINDINGS · n` label shares a line with the filter chips (`jt-findings-top`), because a second band of chrome costs more than it separates. Filter chips are naked on the panel surface (`jt-chip-row`) — the bordered, padded container read as an input.
- **Rows.** Number badge 18 px/11 px, the finding, and **one line** of context (`jt-row-context`, nowrap + ellipsis). Actions: **Add to ticket is always visible** (`jt-finding-action--primary`); `⋯`, `Leave as is` and `Create ticket` are `opacity: 0` until hover, keyboard focus inside the row, or the row is current (`[data-qa-current]`). Keyboard users get the same affordances, which is why hover alone was rejected.
- **Detail bar.** The bottom bar is the single full view of a finding: the row's whole sentence (`evidence.sentence`, not the truncated snippet), the complete action set, and prev/next only while a queue is running. It serves both queues — the spelling review cursor and the batch *Review n* cursor — and a plain selection (`selectRow`), so a batch row opens in it too. The row therefore never repeats the sentence.
- **Height.** The list row is `flex: 1` in a flex-column list, the details block flexes, and the findings rows take what is left (`jt-findings-rows`, `max-height: none`), scrolling inside the panel. `min-height: 0` so a short window shrinks the list rather than letting it spill over the decision line.
- **Identity.** In the workspace the top bar owns the tool's name, so the row hides its own name and keeps only its action (Rerun).

**Rejected alternatives:** every row keeping its buttons visible (the density complaint was the buttons); hover-only reveal (drops the affordances for keyboard and touch); keeping the bar review-only (a batch row then had no full view, and the row had to keep its quote); a fixed taller `max-height` (the same dead space, just moved); a second heading for each zone (the label plus hairline is enough).

**Evidence:** harness asserts headline content and 20 px size with statistics in the collapsed body, Details toggling, the findings area growing when the panel gives it room (`max-height: none`), primary action `opacity: 1` with a ghost action `0 → 1` on focus, a batch row opening in the bar and marking itself current, and the row context `nowrap`/`hidden` while the bar's context carries no ellipsis.

**Amended 2026-12-02 — one way in, one place to act.** Four doors led to two decisions (add it / it is not a problem): the row's Add to ticket, the row's `⋯` menu, *Review on page*, and the bar's own Add/Ignore. Now:
- **Selecting a finding starts the review.** *Review on page* is gone; clicking a row or a page number arms the queue, and the bar states the keys (`A add · I ignore · ← → move · Esc done`). There is no second way into the same queue to read.
- **The bar shows; it does not act.** Its Add to ticket / Ignore buttons are gone, along with the batch keep/leave pair, so the row above it is the single action set. The bar keeps the full sentence, the position and the movement.
- **`⋯` became `Not a problem ▾`**, naming its two outcomes — *Ignore on this canvas* and *Add to Custom Terms* — instead of hiding them behind an ellipsis.
- **Filter chips appear only when they narrow** (more than one severity, or any decision). One severity made `All (4)` and `Warnings (4)` the same list.
- **The Custom Terms count moved into Details** while the list is on; when it is off the row says so, because that changes the result. The language stays in the row: SPEC requires a wrong language to be visible, and it is the one fact that explains every finding at once.

**Amended 2026-12-02 — the selected row is marked in the list.** Starting a review set the cursor but did not rebuild the rows, so the finding the reviewer clicked looked identical to every other finding: the mark was on the page and in the bar, but not in the list it was clicked in. `paintCurrent` sets `data-qa-current` on the row under the cursor, clears it from the rest, and scrolls it into view when the cursor moves; the row renders as a wash plus a 2 px outline, so the status colour on its left edge still reads. A harness assertion clicks a row, checks the wash and outline, then moves the cursor and checks the mark followed.

**Amended 2026-12-17 (D118):** **Add to ticket** (toggling to **Remove from ticket**) and **Leave as is** are both always-visible ticket-membership toggles; *Create ticket* and the footer raise bar are gone, and *Not a problem* remains the hover/focus menu for spelling.

**Amended 2026-12-21 (D140):** the one-line context rule is superseded for finding cards: every tool now renders wrapped outlined cards inside rule boxes, and spelling's card shows the full placement and sentence rather than truncating it. The detail bar remains the full view for selection and review; cards no longer hide facts behind ellipsis or native tooltips.

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.6. Phase 3 walks the tools themselves.

**Amended 2026-12-22 (D143):** locate is a pressed toggle with Esc staging, the highlight no longer fills the element, and auto-hide runs only on a post-scroll covered measurement (the pre-scroll false positive was hiding the dock on ordinary below-fold locates).

### D87 — The text tools check prose, not source

**Status:** Resolved (2026-12-02)

**Question:** spelling reported `srcset`, `picture`, `source`, `static`, `bde` and `kamara` on a real page, with sentences that were literally `<picture><source srcset="/static/d1bc… 1x, /static/bde-kamara-2x.jpg 2x">`. Attributes are not text nodes, so where did they come from?

**Cause:** `collectTextBlocks` read `element.textContent`. That is not "the text a reader sees":

- With scripting on, a `<noscript>` fallback is a **raw text node**, so its `textContent` is the markup itself. A lazy-image fallback inside a `<p>`, `<li>` or `<td>` therefore arrived at the checker as prose. (A `<script>` body does the same for JS.)
- A **visible URL** reached the tokeniser too, so `example`, `com`, `static`, `bde` and `kamara` were checked as words.

**Resolution — one owner, `src/bookmarklet/qaText.js`:**
- Blocks are built from **text nodes** via a `TreeWalker`, skipping subtrees of `script, style, noscript, template, svg, math, textarea, select, option, code, pre, kbd, samp`. Text nodes are joined without a synthetic separator, so a word split across inline elements does not gain a space.
- `cleanProseText` then removes stray tags, absolute and relative URLs, and paths (`/static/x.jpg`, `static/x.jpg`). It is pure and unit-tested (`qaText.test.js`); `and/or` survives because a single segment with no extension is not a path.
- Every text tool inherits this (spelling, grammar, readability, copy doc), because they share the collector.

**Rejected alternatives:** filtering the *engine's* word list (too late — the sentence shown to the reviewer was still markup, and every tool would need the same filter); skipping only `noscript` (script bodies and visible URLs are the same class of non-prose); ignoring words that look like identifiers (guessing at a page's conventions rather than reading what is actually prose).

**Evidence:** harness case `qa: markup and addresses are not spell-checked` injects the real failure shape — a `<noscript>` picture fallback plus a visible URL beside a genuine typo — and fails on the old `textContent` extraction (`rawHasMarkup: true`, findings present) while passing now (`recieve` still found, no `srcset`/`bde`/`kamara`). Unit tests cover markup, tags around real text, URLs, paths, `and/or` and ordinary prose.

**Amended 2026-12-02 — domains and e-mail addresses.** `Einsteinmed.edu` and `CHAM.org` were split at the dot, so `edu` and `org` were checked as words. A bare domain or filename is an address like any other: `(?:[\w-]+\.)+[a-z]{2,24}` is removed, and so is a whole e-mail address. The final label is case-sensitive on purpose — that keeps `The end.The next` and `Version 1.2.3` intact — and paths are stripped before domains, so a filename's folder is not left behind. The cost is that a lower-case abbreviation welded to a word (`etc.and`) would be treated as a domain; a TLD list that drifts was the worse trade.

**Amended 2026-12-02 — a line break separates words.** Text nodes were joined directly, so two *boxes* with no whitespace text node between them were welded: a card's `Read more` link followed by its block headline became `Read moreMontefiore`. Text is now read as boxes: a child whose computed display is not inline-level (or a `<br>`) contributes a space at each side, while inline children still join directly so `trans<em>forma</em>tive` stays one word. Display is memoised per collection pass. Consequence: a sentence that used to be welded is now different text, so its findings get new keys and any stored decision for the old key does not follow — correct, because the reviewer was judging a word that did not exist.

**Applies to:** `src/bookmarklet/qaText.js`, `src/bookmarklet/qaText.test.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D88 — The dictionary data: keep the official list, add a supplement and a UK variant

**Status:** Resolved (2026-12-03)

**Question:** spelling flagged valid words (`transformative`, `scalable`, `onboarding`, `roadmap`, `orthopaedic`) on real pages. Should the base English dictionary be replaced?

**What the base actually is:** the official **SCOWL `en_US` 2020.12.07** (size 60), byte-size identical to LibreOffice's `en_US.dic` and licensed public-domain/BSD/MIT. The gaps are not the engine: `transform` carries `BSZGMDR` but not `V`, so the `-ive` rule in the `.aff` cannot derive `transformative`, while `create/KADSGNV` derives `creative`. A bigger *list* does not fix a missing *flag*.

**Measured with `scripts/lexicon-score.mjs`** — four fixed lists (general prose must stay complete, modern vocabulary is the win, a typo list must stay unknown, names informational). A candidate that accepts a listed typo is disqualified, because a QA gate that approves `recieve` is worse than one that flags a rare valid word:

| Candidate | Modern | Typos accepted | Size | Parse |
| --- | --- | --- | --- | --- |
| SCOWL `en_US` (current) | 25/50 | 0/48 | 542 KB | ~60 ms |
| SCOWL `en_US-large` (size 70) | n/a | n/a | — | — |
| LibreOffice `en_GB` | 42/50 | **1 (`calender`)** | 1245 KB | ~410 ms |
| SCOWL `en_GB-ise` (built with SCOWL's own tooling) | 30/50 | 0/48 | 542 KB | ~50 ms |
| `en_US` + supplement | **50/50** | **0/48** | 543 KB | ~50 ms |

`en_US-large` is not in LibreOffice's repository and must be generated; its own README warns it is less carefully checked and accepts words such as `ort` and `calender` — the typo list is the guard that ruled it out as a replacement. LibreOffice's `en_GB` is **LGPL**, and inlining an LGPL data file into a bundle is a licensing question not worth taking for a variant we can generate permissively.

**Resolution:**
- Keep the official `en_US` as the base.
- Add **`en-GB`** (SCOWL `en_GB-ise`, built with SCOWL's `make-hunspell-dict`, same permissive licence) as a third bundled language, not as a replacement. It keeps its region through `normaliseLanguage`; other `en-*` locales use the US list.
- Ship `en.supplement.dic`, a plain personal dictionary loaded with `nspell.personal()` for both English variants. It contains the modern/domain words the base lacks and no variant-specific invention. `spell.dictionary()` was tried and **rejected**: in nspell 2.1.5 it makes every word correct once called, which the scorer caught.
- `scripts/lexicon-score.mjs` stays as the evidence tool: a candidate dictionary is judged on coverage, false negatives, size and parse time, not on a hunch.

**Rejected:** replacing the base with a larger list (trades false positives for silently accepted typos); LGPL `en_GB` (licence obligation for no functional gain); runtime suffix-stripping (measured earlier: accepted 3 of 50 real typos); a paid dictionary (not on the table).

**Applies to:** `src/extension/dictionary/*`, `src/extension/spelling-entry.js`, `src/shared/languages.js`, `scripts/lexicon-score.mjs`; SPEC §10.6.

### D89 — Custom Terms: any seat holder may add, only an admin may remove

**Status:** Resolved (2026-12-03)

**Question:** the shared word list was writable by any QA-seat holder for every operation. Adding a word is the reviewing act the finding menu exists for; removing one, or importing a file over the list, changes what every reviewer sees and is the only way to bring a hidden flag back.

**Resolution:** `add` stays open to any holder of the pack (`claims.qaAvailable`). `remove`, `import` and glossary deletion require **admin**: the webtrigger checks `claims.isAdmin` (resolved at issuance, D21), the dashboard uses `requireAdmin`, and QA settings hides Remove/Import/Delete from non-admins. Adding a glossary remains a seat-holder act (it is additive and attributed); deleting one is admin-only.

**Also:** the front end gained the missing way to add a word the page never flagged — a **Custom Terms** box in the dock's *Dictionaries…* menu (typed, shared with every canvas, existing flags cleared from the current run). QA settings remains the only place to remove, import and manage glossaries.

**Applies to:** `src/webtrigger/actions/qaDictionary.js`, `src/resolvers/actions/admin.js`, `src/custom-ui/dashboard/components/QaSettings.jsx`, `src/bookmarklet/qa.js`; CONTRACTS §3.18, SPEC §10.6.

**Amended 2026-12-23 — D144:** editing shared QA terms is limited to Jira admins or users on the admin's QA allowlist, not every seat holder.

### D90 — Folders are a registry, not just a label

**Status:** Resolved (2026-12-03)

**Question:** folders were only a string on each canvas record. That made an empty folder impossible — there is no canvas to carry the name — so a folder created before its first canvas, or left behind when its last canvas moved, did not exist, could not be selected, and could not be deleted. The rail could only ever list names that some canvas already had.

**Resolution:**
- A KVS registry, `canvasFolders` (`{ names, updatedBy, updatedAt }`), holds folder names independently of canvases. `mergeFolderNames` unions the registry with labels still present on records, so data written before this change keeps working and duplicate names differing only in case collapse to one.
- **Create with a folder.** The new-canvas panel defaults its Folder field to the rail's current folder (No folder on All/Unfiled), suggests existing names and accepts a new one. `createCanvas` stores it on the record and registers the name in `canvasFolders`, so a canvas can be created inside a folder in one step rather than created and moved.
- **Create** (`createCanvasFolder`) adds an empty folder; **delete** (`deleteCanvasFolder`) requires the folder to be empty **in the live view** — a refusal names the count and asks for the canvases to be moved or archived. **Archived canvases are a separate world**: they keep their folder label, never block a live delete and are not touched by it, so deleting a live folder cannot disturb an archived grouping. The registry is the live list; the archived rail is derived from archived labels only. Deleting an empty folder is the only removal, and the archived view has no delete control — its folders change by moving canvases. **Move** (`assignCanvasFolder`) registers the target name, so typing a new folder while moving creates it in the same step.
- The dashboard's canvases view always renders the rail (so *+ New folder* is reachable with zero folders), offers delete on each folder row and in the empty-folder state, and adds a **Move** action to every card and row using a small dialog (existing folder, *No folder*, or a new name).
- The aggregate returns `folders` so the client does not have to infer them from canvases; registry names travel through the cached summary.
- **Folder and move writes patch the acting user's cached summary instead of deleting it.** Invalidating forced the next dashboard read to re-run the whole Jira search, so every create/delete/move cost a slow round trip *and* a rescan. The response carries the new folder list (and the canvas's folder), the view updates from it immediately, and the summary is patched in place; another user's cache catches up on its hour TTL, which is fine for a folder name.
- Folder operations are admin-only (`requireAdmin`), matching the existing move rule: organising the shared list is configuration.

**Rejected:** inferring folders from canvases and calling an empty one impossible (the status quo); a folder record with an id and rename/migration (more model than the feature needs — the name is the identity, as it was).

**Applies to:** `src/lib/canvasFolders.js`, `src/resolvers/actions/{admin,dashboard}.js`, `src/custom-ui/dashboard/{App.jsx,components/MoveCanvasModal.jsx}`, `src/custom-ui/dashboard/components/{CanvasCards,CanvasTable}.jsx`; SPEC §8.1.

### D91 — Style guides are shared objects a canvas attaches

**Status:** Resolved (2026-12-04)

**Question:** the QA style-guide scan compared a page against colours and fonts stored *on each canvas* and edited in the canvas's **Fields** tab. Every canvas re-typed the same design system, editing it meant visiting each canvas, and the control sat in a tab that has nothing to do with QA.

**Resolution:**
- A registry, `qaStyleGuides` (KVS): `{ id, name, colours[], fonts[] , audit }`. A canvas stores **one** `styleGuideId`; the QA tab has a select (*No style guide* or an existing guide) and a link to QA settings. No colours or fonts are edited on a canvas.
- **QA settings** owns the editor: create, rename, edit colours/fonts, delete. A guide shows *used by N canvases*; deleting is **admin-only** and refused while a guide is attached, naming the count. Create/edit is admin **or QA seat** (`requireQaOrAdmin`); attaching is the canvas setting, also QA-or-admin.
- **No migration and no inline fallback.** The inline blob is gone; a canvas has a guide or does not. (The first version of this decision carried a one-off migration for dev data; it was removed under the no-legacy rule.)
- **No extension change:** `getStyleGuide` resolves `styleGuideId` (legacy inline as fallback) and returns the same `{ colours, fonts }` shape.
- **Gating:** the dashboard aggregate now carries `qaPackEnabled` and `qaAvailable` (`qaPackEnabled && hasAccess`). The **QA pack tab and the QA settings nav pill are hidden** unless the person is an admin or holds a QA seat, so the standard interface keeps Pages / Tickets / Canvas / Access and no QA configuration.

**Rejected:** per-canvas copies of a canonical guide (the drift this removes); a per-canvas "edit here" shortcut (two sources of truth); showing QA surfaces to everyone and relying on permission errors (clutter plus a dead end).

**Applies to:** `src/lib/qaStyleGuides.js`, `src/lib/qaStyleGuideShape.js`, `src/resolvers/actions/admin.js`, `src/webtrigger/actions/getStyleGuide.js`, `src/custom-ui/dashboard/components/{CanvasDetail,QaSettings}.jsx`; SPEC §10.6.

**Amended 2026-12-23 — D144:** `qaAvailable` for the dashboard and the QA gate now follows the admin allowlist as well as the site switch; admins can still configure QA settings.

### D92 — The canvas page says what it is for

**Status:** Resolved (2026-12-04)

**Question:** the canvas page's tabs were Pages, Fields, Words and Access. "Fields" held rename, folder, pre-fills **and the QA style guide**; "Words" held language, Custom Terms and glossaries; Pages was a read-only list. Nothing showed the canvas's tickets, and *Open canvas* on a card went to this settings page rather than the page under review.

**Resolution:**
- Tabs are **Pages · Tickets · Canvas · QA pack · Access** (QA gated per D91). Tickets are fetched for the tab by `canvasTickets` (same JQL and metadata filter as the aggregate, capped at 100, Jira enforces issue visibility) and link to Jira. Pages lists each URL with a count, an Open action and a **Default** marker on the canvas's target URL.
- Canvas creation stores the resolved **target URL** on the record; older canvases fall back to their first URL.
- **Open canvas** opens that page. When the extension is connected the dashboard sends `jiratack-open-canvas`; the background opens a tab, waits for load and injects the overlay on that canvas, so the reviewer arrives with JiraTack running. Without the extension the page opens and the dashboard says to open the bookmark there. **Details** is an explicit card action (and the list view's canvas name), so the settings page is still one click away.
- The card thumbnail now un-reserves the page in the html2canvas **clone** before rendering (`onclone`): margin, body width/zoom and fixed-widget shift are cleared, so the card shows the page where the sidebar had been. The live page never reflows.

**Amended 2026-12-04 — identity and counts.** The seed ticket was written *before* the canvas key existed, so it carried `pin.canvas` (the label) and no `pin.canvasId`: the one ticket that establishes a canvas was identified by its name. Two seeds with one name — a failed create followed by a retry — resolved to one canvas and inflated its ticket count. The seed's metadata is now written after `ensureCanvasRecord` and carries `canvasId` like every pin, and a name can be created only once (`NAME_TAKEN`, checked before any ticket). Seed tickets are also **excluded from counts and URLs**, so a new canvas reads 0. After creating, the dashboard waits for the aggregate to include the new key before routing to it, instead of showing "That canvas is not available".

**Applies to:** `src/custom-ui/dashboard/components/CanvasDetail.jsx`, `src/custom-ui/dashboard/components/{CanvasCards,CanvasTable}.jsx`, `src/resolvers/actions/dashboard.js`, `src/extension/{background,connect}.js`, `src/bookmarklet/screenshot.js`, `src/lib/canvas.js`; SPEC §8.1, §10.6.

### D93 — Identity is the key in every read; state lives on the record

**Status:** Resolved (2026-12-04)

**Question:** the canvas list, the launcher and archive/delete still treated the display name as an identifier: the dashboard grouped tickets by name when `canvasId` was missing, created records lazily from a label, and kept `archivedCanvases`/`deletedCanvases` as **lists of names** in config.

**Resolution:**
- **Reads are key-only.** The dashboard aggregate and the launcher attribute a ticket by `pin.canvasId`; a ticket without one is ignored (it cannot be placed), and a key with no record is ignored (a deleted canvas). No grouping by name, no lazy record creation, no name index in these paths.
- **State lives on the record.** Archive is `record.archived`. Deletion keeps a **key** tombstone in `deletedCanvasKeys` because the record is removed while its tickets remain in Jira. The name lists are gone, and rename no longer remaps anything.
- **Sessions and guests carry keys.** A canvas token record stores `canvasKey`; the session's `canvasId` is that key and `permittedCanvasKeys` replaces `permittedCanvases`. A guest invitation stores `permittedCanvasKeys` and `canvasAccess` (`[{ key, name }]`, labels for the picker only). `exchangeToken` and `exchangeGuestCode` return `permittedCanvasKeys`/`canvasAccess`; the SDK sends `current.canvasKey` on every read and write, and the launcher, guest picker, deep links and per-canvas caches select by key. A token minted before keys existed has no key and is refused at exchange — re-issue the link.
- **A canvas is a record, not a search result.** An admin's dashboard and launcher union the registry records with the ticket scan, so a new canvas appears (zero counts) before Jira indexes its seed ticket's properties. Without that union, the creator saw "created, but not in the list" for minutes after every create. Non-admins still see only canvases with tickets they can read; a seed key supplies its project for the existing project filter.
- **Transport-level consequences.** The entity-property alias `jiratackCanvas` indexes `pin.canvasId` rather than the label, so a JQL link survives a rename. The launcher snapshot stamp is a unique string (`Date.now()-<random>`), not a bare millisecond, because two writes in one millisecond previously left a stale list.
- **Removed with the switch:** `resolveCanvas` name branches, `canvasName:<…>` index rows and their repair/admin health actions, lazy record creation in `createIssue`, name-based delete/archive, name-matched ticket grouping, and the name-based guest/binding access lists.

**Applies to:** `src/resolvers/actions/{dashboard,admin}.js`, `src/webtrigger/actions/{exchangeToken,exchangeGuestCode,createIssue,getPins,listCanvasesForUser,qa*}.js`, `src/webtrigger/middleware/scope.js`, `src/lib/{canvasIdentity,canvasRegistry,canvas,bindings,bindingModel,invites,issueContext}.js`, `src/bookmarklet/{index,auth,sidebar}.js`, `src/custom-ui/dashboard/**`, `manifest.yml`; CONTRACTS §1.1/§2.1/§2.2/§3.2/§3.8/§4.1/§4.5c/§4.7/§4.8e, SPEC §5/§6.5/§6.6/§7.4/§8.1.

### D94 — Missing dictionaries are downloaded, not uploaded

**Status:** Resolved (2026-12-04)

**Question:** a page declares `lang="fr"`, but the build ships only English (US), English (UK) and Spanish. D79 removed customer uploads to stop pushing the broken English base onto customers, which also removed the only way a French page could get a French dictionary. How should other languages work without a paid service or a customer file upload?

**Resolution:**
- **Free catalogue, fetched on demand.** `src/shared/dictionaryCatalogue.js` pins permissively licensed Hunspell dictionaries by code, version, byte size and SHA-256. The extension downloads a pair from its published free source (`cdn.jsdelivr.net`) only when a page or an installation needs it. Forge stores metadata and installed codes, never the megabytes. There is no paid dictionary API and no per-lookup service.
- **Temporary per page.** When Auto resolves a language with no bundled or installed dictionary, the dock says `Language: French (detected) · no dictionary` and offers **Download French dictionary**. The extension fetches, verifies, parses off the page thread, proves twelve everyday words, and runs the scan. The pack lives in the extension's page/session cache; it does not change installation state.
- **Permanent per installation.** QA settings has a Dictionaries section. An admin installs catalogue languages for the whole installation (codes only); every page then fetches the pack automatically with no prompt. Removal is refused while a canvas explicitly selects that language. Bundled languages need no installation.
- **Never English by mistake.** A language with no dictionary and no download is reported, not run through the English list. A fetched pair that is the wrong language fails the everyday-word proof before it is registered.
- **Bundled base unchanged.** English (US), English (UK) and Spanish stay bundled; the SCOWL base plus supplement remains. D79's win — customers never repair the English dictionary — is preserved.

**Rejected alternatives:** reinstating customer uploads (D79's original problem, and every customer repeats the work); bundling every language (package size and licence review for languages most installations never use); proxying/storing dictionaries in Forge (storage and egress cost, plus a chunked-storage path for no user-visible gain); falling back to English (indistinguishable from a broken spellchecker).

**Applies to:** `src/shared/{dictionaryCatalogue,languageWords,languages}.js`, `src/lib/{dictionaryValidate,config}.js`, `src/webtrigger/actions/qaDictionaries.js`, `src/resolvers/actions/admin.js`, `src/resolvers/index.js`, `src/bookmarklet/{api,index,qa,qaSpelling}.js`, `src/extension/{background,bridge,offscreen,spelling-entry}.js`, `src/custom-ui/dashboard/{api.js,components/QaSettings.jsx}`, `scripts/extension-harness/*`; SPEC §8.1/§10.6; CONTRACTS §1.2/§3.15b/§3.20/§4.5e; ARCHITECTURE §10.

### D95 — The dashboard paints from a snapshot and refreshes behind it

**Status:** Resolved (2026-12-06)

**Question:** opening or returning to the canvas dashboard felt slow. Why, and how should the list be cached without showing stale counts as if they were live?

**Resolution:**
- **Paint first, fetch second.** The browser keeps the last successful aggregate in `localStorage`, keyed by account. On mount the cards, folders, counts and filters render from it immediately; the fresh aggregate replaces them when it arrives. It is dropped if it cannot be stored safely or belongs to another account.
- **A 10-minute server summary, stale-while-revalidate.** `dashboardAggregate` serves `canvasSummary:<account>` and marks it `stale` past its TTL only when the caller sends `allowStale`; the client then paints that response and asks again with `refresh: true`. A manual Refresh always bypasses the cache. A cached summary whose `configVersion`/`qaPackEnabled` no longer matches the installation is discarded.
- **Patch, do not invalidate.** Create inserts the new zero-count entry; rename patches the label; archive flips the flag; delete removes it. QA terms/language/packs/style-guide/preview writes no longer invalidate a list they cannot change. Only settings that affect the list (`configVersion`, QA pack gate) force a rebuild.
- **Cache the side calls.** `serverInfo` is cached for a day; the New-canvas project list for an hour (keyed by account and `configVersion`); the usage meter for 60 seconds. They used to run on every dashboard call.
- **Instrumentation stays.** The aggregate logs phase timings, page/issue counts, cache hit/miss/age/size and cache-write failures. A summary over 220,000 characters is logged rather than silently failing to cache.
- **Per user, never shared.** The scan runs `asUser`, so the summary is per account. There is no cross-user cache of canvas counts.
- **Truncation is surfaced (amended 2026-12-24 — S3-06).** If the 2,000-ticket scan stops with more pages available, the cached summary and response carry `truncated: true` and the dashboard shows a banner rather than presenting partial counts as complete; the same flag feeds `canvasTickets`.

**Rejected alternatives:** only raising the TTL (still shows a spinner on every cold visit); a shared installation summary (Jira permissions are per user); background recomputation from the resolver (Forge gives no reliable post-response work); a maintained stats record for every Jira status change (larger change, stale for Jira-side edits; revisit only if logs still justify it).

**Applies to:** `src/resolvers/actions/{dashboard,admin}.js`, `src/custom-ui/dashboard/{api.js,App.jsx,index.css}`; SPEC §8.1; CONTRACTS §4.2.

### D96 — Pin mode owns the pointer; text selection is a New Pin-off gesture

**Status:** Resolved (2026-12-06)

**Question:** pin placement kept losing clicks to ads, iframe backgrounds and full-bleed layers that navigated on click or `mousedown`. Every per-shape guard (links, pointer cursors, iframes, non-text layers) closed one route and missed the next. How should pin mode interact with the page?

**Resolution:**
- **One shield.** While New Pin is armed, a single transparent layer covers the viewport above page content (ads, iframes, layers outside `<body>`) and below the JiraTack sidebar. No page element receives a pointer event, so no link, frame or background handler can navigate.
- **Target from geometry.** The element under the cursor is recovered with `elementsFromPoint`; the pin keeps its selector and relative position. A `body`/`html` or viewport-sized target still degrades to document pixels.
- **Click or Enter.** A click places the pin. Enter places it on the element under the last pointer position without clicking, so a custom menu opened before arming stays open. `Esc` cancels; the wheel still scrolls the page; the sidebar stays interactive.
- **Selection is New Pin-off.** The shield makes page text selection impossible while armed. The selection pill remains the unarmed gesture; there is no modifier key and no second mode for it, and the hint says selection belongs to New Pin off.
- **Discoverable guidance.** The button and helper share one shaded row (13 px helper) with a keyboard-focusable **?** tooltip: click/Enter, `Esc`, the paused page, opening a custom menu before arming, and native `<select>` options being browser UI (pin the field, name the option in the ticket).

**Rejected alternatives:** keep per-link/`mousedown`/iframe guards (they kept missing a new navigation mechanism, and each fix was unverifiable at the next ad); hold a modifier to lift the shield (undiscoverable); a **Select text** action while armed (a second mode for a gesture that already exists); letting native `<select>` options be pinned (they have no DOM target).

**Applies to:** SPEC §10.4; `src/bookmarklet/pinMode.js`, `src/bookmarklet/styles.css`; `scripts/extension-harness/run.mjs` (`/form`, `/text` pin and selection assertions).

### D97 — Switching canvas opens its default page

**Status:** Resolved (2026-12-07)

**Question:** selecting a canvas in the launcher kept the reviewer on the page they were already on, so the canvas's tickets were filtered against that URL. A canvas with a different home page read as empty, and the reviewer had to know and type the page themselves.

**Resolution:**
- **Selection means "open this canvas".** Choosing a canvas navigates the tab to its stored `targetUrl`; an older record without one falls back to its first recorded URL (the same rule as the dashboard's Open canvas, D92). A canvas with no page keeps the old in-place behaviour.
- **Same page, no reload.** If the default page normalizes to the current page, the canvas loads in place exactly as before.
- **The choice survives the navigation.** The URL carries `jiratack_canvas=<key>`; before leaving, the SDK also updates the tab's overlay state. The extension re-injects on the chosen canvas, and the bookmarklet's next run consumes the parameter and opens that canvas.
- **A short notice, then the page.** The extension leaves after 400 ms (the carry budget) so the overlay state lands; the bookmarklet shows the re-open instruction for 3 s, matching a cross-page ticket click.

**Rejected alternatives:** keep filtering the current page (the empty-canvas confusion this fixes); open a new tab (splits the review and leaves the original tab behind); navigate without the canvas parameter (the resumed overlay falls back to the launcher or the previous canvas); let each user type the page (the default already exists on the record).

**Amended 2026-12-21 — represented pages and guest parity (D126).** Selection stays in place whenever the current page is **any** represented page of the selected canvas (its target URL or any recorded page URL), not only when it equals the target; otherwise it opens the target / first recorded URL. Guests follow the same rule from their canvas dropdown and on the first open of a canvas; re-injected or resumed overlays never relocate the reviewer, so review can browse elsewhere freely.

**Applies to:** SPEC §6.5, §6.7, §12.3; CONTRACTS §3.8; ARCHITECTURE §7; `src/webtrigger/actions/listCanvasesForUser.js`, `src/bookmarklet/index.js`; `scripts/extension-harness/{server,run}.mjs`.

### D98 — Internal errors are correlated, not descriptive

**Status:** Resolved (2026-12-10)

**Question:** the resolver wrappers and the web-trigger dispatch catch returned `e.message` to the client, so an unexpected failure could disclose Jira/KVS internals, stack text or payload fragments. How should an unexpected failure be reported without losing diagnosability?

**Resolution:**
- **One boundary.** `src/lib/errors.js` exports `internalError(error, where)` and `internalErrorResponse(error, where)` (the latter for the web-trigger envelope). Both generate a 16-hex correlation id, log the raw error as `[JiraTack] <where> failed (<id>): <error>`, and return `INTERNAL` with generic copy plus that id in the message and in `details.correlationId`.
- **Everywhere.** All unexpected-failure catches in `src/resolvers/index.js`, `src/webtrigger/api.js`, resolver/web-trigger actions and shared libs call the helper; no raw error message is returned anywhere on the server. Logging-only uses of `e.message` stay server-side.
- **Other codes keep their copy.** Actionable, hard-coded messages (`VALIDATION_ERROR`, `REGISTRY_UNAVAILABLE`, `RATE_LIMITED`, `partialUpdate` details) are not unexpected failures and are unchanged. A client that wants to show the reference can read `error.details.correlationId`.

**Rejected alternatives:** returning `e.message` with the raw detail scrubbed by an allowlist (every new error shape needs a rule, and scrubbing is bypassable); a per-request KVS log record keyed by the id (extra write on the failure path when Forge logs already exist); hiding the id from clients (a support report cannot be matched to a log line).

**Applies to:** CONTRACTS Part 9 / §9.1; SPEC §7.1; `src/lib/errors.js`, `src/resolvers/index.js`, `src/webtrigger/api.js` and all server-side catch sites.

### D99 — The session audience is mandatory

**Status:** Resolved (2026-12-10)

**Question:** `authenticate` only compared `claims.aud` with the installation ARI when both were present, so a session JWT with no `aud` (or a request whose installation context could not be resolved) passed as unrestricted. Why is that unsafe, and what replaces the optional check?

**Resolution:**
- **Required on both sides.** `claims.aud` must be a non-empty string and the expected audience must resolve to a non-empty string (`getAppContext().installationAri`, else `req.context.installContext`/`installationId`). Anything else → `TOKEN_INVALID` before the scope allowlist runs.
- **Log the server-side case.** When no installation audience is available, `[JiraTack] Installation audience unavailable for this request.` is logged; a client-side missing/mismatched `aud` is a normal denial.
- **No fallback path.** Minting already stamps `aud` from the installation id (§2.2, §3.1), so no legacy reader or compatibility branch is added. A session that cannot name its installation is refused until re-issued.

**Rejected alternatives:** treating a missing `aud` as "same installation" (the M-2 fail-open); accepting any of several installation ids (a token from another site would work); a per-request KVS lookup of the installation (extra read on every web-trigger call, and the ARI is already in the app context).

**Applies to:** CONTRACTS §2.2 (validation), SPEC §5.4; `src/webtrigger/middleware/auth.js`.

### D100 — Client description inputs are capped on the server

**Status:** Resolved (2026-12-11)

**Question:** the browser caps the capture context and the console buffer, but the server trusted the request, so a caller could send an unbounded `descriptionAdf`, `consoleLog` or `captureContext` and have it written into a Jira description (and, for the capture, onto the entity property).

**Resolution:**
- **The server owns the ceiling.** `src/lib/issueDescription.js` exports `DESCRIPTION_LIMITS` and caps the body (20,000 characters, 500 block nodes, **2,000 inline nodes**, depth 8, with empty lists dropped), the console log (8,000 characters), and every capture value it renders (viewport integers ≤ 20,000, device-pixel ratio ≤ 10, browser/OS ≤ 80 characters and mapped to the vocabulary the splitter recognises). Inline nodes are counted separately because a paragraph of `hardBreak`s costs no characters and no block nodes.
- **Only known shapes are rebuilt.** A client ADF body is rebuilt from `paragraph`, `bulletList`, `orderedList`, `listItem`, `text`, `hardBreak` and the `strong`/`em`/`code` marks; unknown node types and every `attrs` payload are dropped, which also removes unbounded link/mention attributes.
- **Truncation is visible.** A clipped body or log ends with a `[JiraTack] … was truncated…` line, so a reviewer sees that something was cut rather than losing text silently.
- **The page URL is an input too.** `createIssue` refuses a canonical URL over 2,048 characters (`MAX_URL_CHARS`, `src/shared/urlNormalize.js`) with `VALIDATION_ERROR`, because the same string is the footer link and the issue property; the description sink drops an over-long footer from a server caller rather than rendering it.
- **The update path too.** `updateIssue` refuses `descriptionText` over 20,000 characters with `VALIDATION_ERROR` before rebuilding the description, and a seed canvas name over 215 characters is refused. `mergeDescription` rebuilds the body through `sanitiseBodyAdf`, so the create path's block, inline and depth budgets apply to an edited body as well.
- **Where it runs.** `createIssue` sanitises `payload.descriptionAdf` before building; console and capture are bounded inside `buildIssueDescription`, the single sink for create, seed and QA tickets. Server-built bodies are not sanitised again.
- **Server-owned blocks survive an edit.** `splitDescription` peels the D51 capture line and then locates the console block preceding it, returning `console` and `capture` separately; `mergeDescription` re-emits `console`, `capture`, `footer` in order. A clipped log, its truncation line, and the capture line are therefore kept when the body is edited — the earlier code only recognised the console block when no capture line followed it.

**Rejected alternatives:** trusting the client caps (a request is not the browser); rejecting oversized payloads (a long console log is ordinary and losing the ticket is worse than clipping it); full ADF schema validation (more surface than the four block shapes the client can actually produce).

**Applies to:** CONTRACTS §8.5; SPEC §14.1; `src/lib/issueDescription.js`, `src/lib/descriptionBlocks.js`, `src/lib/canvas.js`, `src/webtrigger/actions/{createIssue,updateIssue}.js`.

### D101 — The pending-attachment list is capped

**Status:** Resolved (2026-12-11)

**Question:** `createIssue` accepted `attachmentUploadIds` of any length and attached every entry concurrently (D67). Each id drives a chunked KVS read, a multipart Jira upload and a delete, so an unbounded list is a write-amplification path that a single request can aim at Jira and the store.

**Resolution:**
- **Ten per create.** `attachmentUploadIds` must be an array of at most 10 ids, checked before the dedupe claim and before any KVS or Jira call; more, or a non-array, is `VALIDATION_ERROR`. The screenshot keeps its own single `screenshotUploadId`, whose shape is already enforced by `readScreenshotUpload`.
- **The cap is the request's, not the ticket's.** Jira still accepts attachment uploads from anywhere; this bounds what one JiraTack create can trigger. Per-file isolation and the existing `attachment-failed` warning are unchanged.
- **The form enforces the same number (amended 2026-12-11).** The ceiling lives in `src/shared/attachmentLimits.js` and both `createIssue` and the form import it, so the two cannot drift. The form sends the reviewer's files *and* the recording in one `attachmentUploadIds` array, so it counts them together: a selection past the ceiling is truncated, a red `role="alert"` line above the note names how many were skipped and is scrolled into view, **Attach files** disables at the limit, and starting a recording at the limit is refused with the reason (re-recording replaces and costs no extra slot). The screenshot is separate and does not consume one.
- **Evidence can be taken back.** Every selected file and the recording can be removed before saving; removal frees the slot and the draft, so a reviewer who hits any validation failure can fix it in place instead of cancelling.
- **Evidence slots cannot be raced.** The invariant is enforced where the evidence changes, not by the buttons: a clip that arrives after a slot was freed **evicts the surplus file** (`clampFilesForRecording` in `src/shared/evidenceSlots.js`), the selection planner and the clamp share one implementation, and removal is refused while capturing. The clamp is load-bearing — during the display-picker prompt `recording` is still `null`, so a guard on that flag alone would let eleven through.
- **A refusal is visible.** Validation errors render in a `role="alert"` box that the form scrolls into view clear of the sticky action bar, including on a reopened draft — the form scrolls (72vh), so an error appended at the bottom was otherwise off-screen and read as a silent failure. The server still refuses an eleventh id if one ever arrives; the message names the limit and the orphaned uploads expire in 15 minutes.

**Rejected alternatives:** no cap (the current path); a cap on total bytes only (the cost here is per-request fan-out, not the bytes, and each file is already size-capped by `beginScreenshotUpload`); serial attachment (rejected in D67 because it timed out on the bridge budget).

**Applies to:** CONTRACTS §3.3 step 1/9; SPEC §10.5; `src/shared/{attachmentLimits,evidenceSlots}.js`, `src/bookmarklet/form.js`, `src/webtrigger/actions/createIssue.js`.

### D102 — Edge inputs are bounded: body size, canvas names, stored URLs

**Status:** Resolved (2026-12-11)

**Question:** three inputs reached a parser, the registry or a Jira property without a ceiling: the web-trigger request body was parsed before any check, `renameCanvas` accepted a label of any length (create already capped at 215), and `pin.url` had no bound outside the description sink.

**Resolution:**
- **5 MiB bodies.** `src/webtrigger/api.js` refuses a body over `MAX_BODY_BYTES` with `PAYLOAD_TOO_LARGE` (413) before `JSON.parse`; Forge's own ceiling is community-measured at ~5 MiB, and no legitimate request approaches it (screenshot chunks are ~200 KiB, creates carry ids).
- **One canvas-name ceiling.** `MAX_CANVAS_NAME = 215` lives in `src/lib/canvasNames.js`; create (`src/lib/canvas.js`) and rename (`renameCanvas` in the admin resolvers) both refuse a longer label with `VALIDATION_ERROR`. The number matches the summary ceiling.
- **Stored URLs are not sliced.** `normalizeMetadata()` rejects a `pin.url` over `MAX_URL_CHARS` (2,048) by returning `null`, which `writeMetadata` already turns into `VALIDATION_ERROR`/`metadata-not-stored`. Truncating instead would produce a pin that can never match its page.

**Rejected alternatives:** raising Forge's ceiling (it is not ours); slicing a long URL (silently wrong identity); limiting only create (rename is the other writer); a per-project name limit (no product basis).

**Applies to:** CONTRACTS §1.1, §4.8c, Part 9; SPEC §7.1; `src/webtrigger/api.js`, `src/lib/canvasNames.js`, `src/lib/canvas.js`, `src/lib/metadataModel.js`, `src/resolvers/actions/admin.js`.

### D103 — Upload starts are throttled and chunks assemble concurrently

**Status:** Resolved (2026-12-11)

**Question:** `beginScreenshotUpload` was unthrottled (one KVS manifest per call, each fillable with ~14 MB of chunks), and `readScreenshotUpload` read chunks one at a time.

**Resolution:**
- **A burst quota, per person.** `src/lib/uploadQuota.js` counts starts in a fixed 60-second window (60 per window) keyed by `guestId || sub`; the identity is scrubbed to the KVS key class, and the installation is not in the key because Forge storage is already installation-scoped (the ARI's `/` is not a legal key character — the first version did include it and was a silent no-op). A guest's `sub` is the sponsor, so keying on it alone would let one invitation's guests exhaust the sponsor's quota. Exceeding it returns `RATE_LIMITED` with `retryAfterSec`. The counter is best-effort: a read failure fails open (a throttle must not block uploads during a storage blip) and the read-modify-write may lose a count under simultaneous starts — a throttle needs to stop a loop, not to be exact.
- **Chunks in one batch.** Assembly issues one `Promise.all` over the manifest's chunks (≤72, bounded by `MAX_CHUNKS`) and checks every part before joining, so order and the incomplete-upload refusal are unchanged.
**Rejected alternatives:** a token bucket (more state for the same burst bound); per-hour quotas (a script paces itself and still accumulates; a reviewer working all day hits it); throttling in the client (a request is not the browser).

**Applies to:** CONTRACTS §3.3b; `src/lib/uploadQuota.js`, `src/webtrigger/actions/screenshotUpload.js`.

### D104 — The display-name cache is capped

**Status:** Resolved (2026-12-11)

**Question:** `exchangeToken`'s `displayNameCache` was a module-level `Map` that never evicted. A warm Forge instance is long-lived, so every distinct account that ever exchanged a token stayed in memory, and a renamed person kept their old display name indefinitely.

**Resolution:** `src/lib/displayNameCache.js` owns the cache: `accountId → displayName` only (never a credential), capped at 500 entries with least-recently-used eviction. A hit refreshes recency; a miss costs one Jira user lookup and re-caches. The cap is deliberately far above the number of people who exchange repeatedly on one installation, and an eviction has no user-visible effect.

**Rejected alternatives:** no cap (a slow leak and permanently stale names); a time-based expiring cache (a timestamp per entry for no extra safety); caching the whole user profile (only the display name is ever read).

**Applies to:** `src/lib/displayNameCache.js`, `src/webtrigger/actions/exchangeToken.js`.

### D105 — QA raises are concurrent but bounded, and the epic index is serialised

**Status:** Resolved (2026-12-11)

**Question:** `qaRaise` filed work items one at a time, so a full page could spend more than the client's 45-second bridge budget in Jira round trips; and the epic description was rewritten last-write-wins, which concurrent raises (or a raise racing a click) could leave missing entries.

**Resolution:**
- **Twelve work items in flight, 120 calls per raise.** A fixed worker pool pulls work items; each item's own calls stay ordered (create → property, or read → comment → replace). Results and pin offsets are assigned from payload order, and a new ticket's offset comes from its position among the creates, so concurrency cannot reshuffle pins or rows. The ceiling counts Jira calls (KVS reads are free; the ~7 fixed per-raise calls sit outside it). An item reserves its worst-case cost in one synchronous tick before any await — four for a create (issue, reporter-less retry, property, property retry), three for an update — because a per-call check let every in-flight worker pass against a stale count. That makes the ceiling impossible to overshoot and prevents a half-applied item. Items that cannot reserve are refused and reported as `failed` plus a skipped task record, so the response is never sparse; the raise still returns `ok: true` with `warning: "raise-capped"`. At the shipped limits the maximum demand is 120 (30 creates × 4), exactly the ceiling — not headroom. It cannot overshoot because the reservation is synchronous; any added per-item call, or raising `MAX_WORK`, must raise the budget with it. A failed call is not refunded, so the error is always conservative.

Two items naming one `updateKey` run in one lane: their read→comment→replace cycles are serialised per target ticket, so each archives the body it actually superseded.
- **The epic description is a projection, not a counter.** Work-item rows in KVS are the index; the final description rewrite takes a short-lived per-epic lock (`src/lib/kvsLock.js`, a `FAIL_IF_EXISTS` key with a TTL) and re-reads the rows inside it. Each raise's rewrite is its last action, so the last holder writes the complete list. A missed lock is logged and corrected by the next raise; it never fails the raise.
- **Numbers are measured, not guessed.** The commit logs items, calls, ceiling, concurrency, failures and elapsed ms per raise so the values can be tuned from the dev environment instead of re-guessing.

**Rejected alternatives:** unbounded `Promise.all` (a burst spends the site's shared rate budget and can 429 the same reviewer's dashboard); serial with a smaller per-item cost (still times out at 30 items under latency); an in-process mutex (web triggers run in separate invocations); a Jira description compare-and-set (the REST API offers none); re-reading before writing without a lock (narrows the window but leaves the race).

**Amended 2026-12-15 (post-remediation review).** The epic-index lock is held across a Jira call, so it uses the 30 s lease like the other network-holding locks. A failed work-item read no longer projects an empty index: the rewrite is skipped and deferred to the next raise. A lock that cannot be taken because the store rejected the write is an `INTERNAL` failure, not "busy".

**Applies to:** CONTRACTS §3.14; `src/webtrigger/actions/qaRaise.js`, `src/lib/kvsLock.js`.

### D106 — Read-modify-write stores are serialised per key

**Status:** Resolved (2026-12-11)

**Question:** five stores were read, changed in memory and written back with no guard: a reviewer's QA decisions, the installation dictionary, a canvas's ignore list, canvas records, and a pin's metadata property. Two writers arriving together read the same value and one change disappeared — the same class D19 recorded for `installationConfig`, now on the paths people actually use every round.

**Resolution:**
- **One primitive.** `src/lib/kvsLock.js` (introduced for D105) holds a `FAIL_IF_EXISTS` token with a TTL and a bounded wait. Every site below takes a lock keyed by the thing being changed, re-reads inside it, applies its change to the fresh value and writes.
- **The keys.** `qaDecisions:<storage key>`, `qaDictionary:qaDictionary:words`, `canvasRecord:<canvas key>` (all record setters), `canvasName:<sha1 of the normalised label>` for a rename (the label is the contended resource: two *different* canvases renaming to one label need the label locked, not just their own record; the key is hashed because a canvas name is free text and `+` is not a legal KVS key), and `pinMeta:<issue key>`.
- **Decisions are a snapshot, not a merge.** The client sends the reviewer's whole map for that page and tool, so the server replaces it. A union would resurrect a decision the reviewer cleared, because a cleared key is simply absent from the snapshot. The lock makes the write atomic (no interleaved or partial record) and keeps an unchanged entry's `at`, but two tabs are last-save-wins by design. The other four stores compose because each re-reads inside the lock and applies its change to the fresh value; the ignore list is still a whole-list replacement, just computed from that fresh read.
- **The pin property is why a lock, not a CAS.** Jira's issue-property API has no conditional write, so the move re-reads the property under the lock and patches its own fields onto the fresh copy.
- **What a caller sees.** Every QA write answers `RATE_LIMITED` ("Another save/change is in progress…") when the lock cannot be taken inside its bound: decisions, the ignore list, the dictionary (add, remove and import) and the pin move. The canvas record helpers return `busy`/`missing`/`unchanged`/`written` to their callers; `updateCanvasRecord` keeps the old `record | null` shape for the setters that only need the result. A no-op (adding a term already present, a mutate returning `null`) writes nothing and does not bump the registry/preview stamps.
- **Bounds.** The lease is per site, not one number: 10 s for the KVS-only operations, 30 s for the three that do non-trivial work while holding it (`pinMeta:` spans a Jira search plus a property write and its retry; `canvasName:` spans a full paged registry scan — on the outer label lock of a rename and around canvas creation; `qaEpicIndex:` spans a Jira description read/write). The wait is 3 s everywhere. A lease that does expire mid-hold would let a second writer in, so the TTL has to cover the *hold*, not "a write".
- **The lease, not the TTL, releases a crashed holder (amended 2026-12-15).** Forge keeps a key whose TTL has passed but has not been swept visible to `FAIL_IF_EXISTS` (confirmed by the Forge Storage team; deletion lags up to 48 h), so TTL alone would wedge a resource for that window. The lock value is `{ token, expiresAt }`; on contention an expired lease is taken over by overwriting the key. The check-and-overwrite is two calls, not one atomic step — the code re-reads the same token just before overwriting to narrow a double takeover, and the residual race is accepted because KVS offers no compare-and-set on a value. Release deletes only a lock carrying this call's token; a stale holder whose lease expired could still delete a new holder's key between its read and its delete, which is the same small residual window. A `FAIL_IF_EXISTS` failure with no key present (or a failed read) is a store error and is thrown so callers answer `INTERNAL`, not `RATE_LIMITED`.

**Amended 2026-12-23 — S4-01:** `canvasTickets` no longer keeps its own `FAIL_IF_EXISTS` + TTL lock with no lease (`acquireLock`/`releaseLock`). Its `inline:<issueKey>` and `master:<projectKey>` sections now go through `kvsLock.withLock` with `{ token, expiresAt }` leases (5-minute hold, 2-second wait), so an expired lease from a crashed holder is taken over instead of blocking canvas-index or branding operations until Forge sweeps the key.

**Amended 2026-12-24 — S4-02/S4-03:** `recordPinForBinding` takes `binding:<bindingId>` under `withLock` and re-reads inside it, so concurrent guest pins count correctly; canvas label-clash checks (`findCanvasKeyByLabel` and rename) page the whole registry past the 2,000-record display cap.

**Rejected alternatives:** optimistic re-read without a lock (narrows the window); `kvs.transact()` (no such API in the installed SDK; the CAS it would need is not exposed); an in-process mutex (web triggers are separate invocations); Jira property versions (not offered for issue properties).

**Applies to:** `src/lib/kvsLock.js`, `src/lib/{canvasRegistry,qaDictionary}.js`, `src/webtrigger/actions/{qaDecisions,qaIgnore,updatePinPosition}.js`; CONTRACTS §3.5b, §3.12, §3.13, §3.18.

### D107 — A token without a scope mints read-only

**Status:** Resolved (2026-12-11)

**Question:** `exchangeToken` read `userRecord.scope || 'create'`, so a user-token record with no `scope` — or with a value the issuer never grants — was exchanged for a **write-capable** session. Every issuer stamps the scope, so this only affects anomalous or hand-written records, but the fallback granted the highest privilege on the weakest evidence.

**Resolution:** `exchangeToken` accepts exactly `create` or `view` from the record and mints `view` for anything else, including absence. The canvas-token branch applies the same clamp (`create` stays, everything else is `view`); its sole writer validates the scope at issuance, so the clamp only matters for a hand-written record. The response and the session JWT carry the minted value. This matches the extension-login path, which already fails closed to `view` (H-2). The guest branch is unchanged: it mints the literal `guest_create`.
**Left as-is:** an absent `permittedProjectsJson` still defaults to `'*'` and an absent `permittedCanvasKeysJson` to `'all'`. Every issuer writes both, and both values are legitimate issuance results (open mode, or a personal token scoped to all canvases), so they are not evidence of privilege the way a missing scope is. The canvas branch's analogous field defaults to `[]` instead; the asymmetry is deliberate and recorded here so it is not re-filed as the scope defect.

**Rejected alternatives:** refusing the exchange (a valid record would become unusable over a missing field; a `view` session is useful and recoverable — note `view` is "not create-scope", and `qaRaise` accepts it by design per §3.14); keeping `'create'` as the default (the finding); deriving it from seat state at exchange (a web trigger has no user identity to check, and the seat is not a write grant — D19).

**Applies to:** CONTRACTS §2.3; `src/webtrigger/actions/exchangeToken.js`.

### D108 — A login code's store TTL is its lifetime

**Status:** Resolved (2026-12-11)

**Question:** `createExtensionLogin` gave the `extensionLoginCodes:<code>` record a **10-minute** KVS TTL while the code itself expired after **120 seconds** (`LOGIN_CODE_TTL_SECONDS`, also written into `expiresAt`). The exchange checks `expiresAt`, so the code was dead after two minutes — but the record survived eight minutes past its own expiry, holding the account, seat and project claims of a code anyone could still address.

**Resolution:** The KVS TTL is derived from the same `LOGIN_CODE_TTL_SECONDS` constant (`{ value: LOGIN_CODE_TTL_SECONDS, unit: 'SECONDS' }`), so the requested residency matches the code's 120-second lifetime. A constant cannot drift from a literal two hundred lines away, which is how the two lifetimes diverged in the first place.

**What this did not close.** Forge KVS expiry is asynchronous: expired data is not removed immediately, deletion may take up to 48 hours, and reads may still return an expired value in that window (KVS API reference). The TTL therefore reduces how long a dead record is addressable; it never makes it unreachable. The `expiresAt` check at exchange is the control that refuses a dead code, and it is why an expired-but-still-present record answers `TOKEN_EXPIRED` while a collected one answers `TOKEN_INVALID`. Treating the record as absent is only achievable by requesting `EXPIRE_TIME` metadata and ignoring values past it — not done here, because it would remove the `TOKEN_EXPIRED` answer the extension shows the user.

**Rejected alternatives:** keeping a longer TTL "so the exchange can explain why the code failed" (it makes a dead credential addressable, and the exchange already gives the same next step — sign in again); a TTL shorter than the code (the code would expire before its stated `expiresAt`, which is a lie in the response).

**Applies to:** CONTRACTS §3.1b, §4.7b; `src/resolvers/actions/admin.js` `createExtensionLogin`.

### D109 — The epic panel caches its canvas totals per viewer

**Status:** Resolved (2026-12-11)

**Question:** `epicPanelData` ran a `labels = "jiratack"` scan of the whole installation (up to 2,000 issues in 20 Jira requests) on **every render** of an epic panel, purely to fill in "N of TOTAL" per canvas. The panel is rendered by Jira on each open and re-resolve, so the same answer was computed repeatedly for the same viewer.

**Resolution:** The totals are cached per viewer in `epicCanvasTotals:<accountId>` for **10 minutes**, the same window the dashboard summary already uses (D95, CONTRACTS §4.2), rather than inventing a second staleness budget. Per viewer because the scan runs as that user and Jira applies their project permissions to the result. The envelope stores `at`, the counts and `truncated`; `at` is checked on read because Forge's KVS expiry is asynchronous (D108), so a key past its TTL may still be returned. A failed scan is not cached, so a transient Jira error cannot pin "totals unavailable" for ten minutes, and a cache read or write failure silently falls back to the live scan. A record that cannot be read whole is rejected entire — a malformed `totals` map is rescanned, not merged with what parsed — because dropping an unusable entry would render the epic count as the canvas total with no warning, which is worse than the scan it saves. The epic's own two searches (100 results each) are not cached: they are two requests and describe the ticket being viewed.

**Known consequence:** a ticket created inside the window appears in the epic list immediately but in `totalTicketCount` only when the cache expires. Because the panel prints "N of TOTAL", `totalTicketCount` is floored at the live `epicTicketCount`: a stale total may lag, but it must never read below the epic it describes (the first cut could render "6 of 5"). The alternative — invalidating the cache on every ticket create — would mean a KVS write on the hot create path for a number that is decoration on a panel; the panel also shows `epicTicketCount`, which is always current.

**Rejected alternatives:** no cache (the finding); caching by canvas rather than by viewer (the same canvas yields different totals for different users, because permissions are part of the answer); a longer window or a cached total of `*` (the value is a count of tickets the viewer can see, and a longer window makes the lag visible without buying anything).

**Applies to:** CONTRACTS §4.3; SPEC §8.2; `src/resolvers/actions/epic.js`.

### D110 — A preview write patches its cache entry, not a global stamp

**Status:** Resolved (2026-12-14)

**Question:** Card previews live on the canvas records, and reading every record to collect them cost up to ~40 KVS queries at the record cap. They were therefore cached as one map under `canvasPreviewStamp`, which **any** thumbnail write bumped. The next dashboard read then rebuilt the map by scanning every record inline (M-15) — so the cache removed the scan for quiet views and paid it in full for any view after any write, which is exactly when someone is looking (they just captured a page).

**Resolution:** The map is patched instead of invalidated. `setCanvasThumbnail`, `clearCanvasThumbnail` and `deleteCanvasRecord` update that canvas's entry in `canvasPreviewCache` under the `canvasPreviewCacheLock` key (a read-modify-write, per D106), and the dashboard reads the map and never scans because a preview changed. The stamp and its two KVS operations per view are gone. The whole map is written only when none exists — the first view, or an install whose previews exceed the 120k document: those still read the records, because there is nothing to read instead, and that path keeps the `REGISTRY_UNAVAILABLE` failure. A patch that finds no map writes the `{ rebuild: true }` marker rather than a partial map that would claim completeness.

**Rejected alternatives:** keeping the stamp and rebuilding in the background (a Forge resolver has no safe deferred work; a fire-and-forget write can be lost when the invocation ends); reading previews only for the visible page (bounded by page size, but it pays a read per canvas on every view rather than one document read); per-canvas preview keys (no shared document, but the dashboard then needs one read per canvas on every view); leaving the stamp and merely documenting the scan (the finding).

**Recovery, because a dropped patch must not strand a wrong preview.** Three mechanisms, in the order they fire:
1. A patch that cannot take the preview lock, throws, or would exceed the document **deletes the map under the lock** instead of leaving the stale entry; the next read rescans once. If that lock cannot be taken or the delete is refused, it writes the rebuild marker, and if the store refuses writes too it falls back to a plain delete. The one shape this cannot order is a holder stalled inside the critical section for longer than both waits (3 s + 2 s, against a 10 s lease): its write can land after the marker, and without compare-and-set on the document nothing later can prove which write was newer. That needs an invocation paused for five seconds while holding the lock — a capture, a patch or a cold dashboard build.
2. The map carries `at`, is written with a 60-minute TTL (the dashboard summary's hour, D95), and `at` is checked on read rather than trusting KVS expiry (D108), so a map that is never patched again is rebuilt within the hour.
3. A capture that finds **no map** writes a `{ rebuild: true }` marker instead of a partial map that would claim completeness. `rebuildPreviews()` clears the marker **before** reading the records, writes the map, and retries once if a marker reappeared. The clear is deliberately outside the lock: a capture writes its record before its marker, so a marker that is cleared always has its record in the read that follows. The marker *check* and the map write are inside `canvasPreviewCacheLock`, so a capture either lands before the clear (and is in the records read next) or after the write (and patches the map); the middle case leaves a marker that forces the retry. That is what makes a capture during a cold build recover on the next view rather than being stranded while other captures keep refreshing `at`.

**The patch follows the record.** The record lock is released before the preview patch, so two captures of the same canvas can reach the map in the opposite order to the records. The patch therefore re-reads the record inside the preview lock and writes only a value the record still holds: the older patch finds the record already moved on and does nothing, so both orders converge on the record's value. That costs one KVS read per capture and nothing per view. A capture that finds the record deleted clears the entry as before, and a record that **cannot be read** is not treated as "no preview" — it asks for a rebuild, because an unreadable record and a cleared one look the same to a plain read.

**Capacity, stated rather than implied:** the document is capped at 120k characters and `createIssue` accepts a preview of up to 150k, so a single full-size capture cannot be cached at all and the map holds only a handful of ordinary ones. An install whose previews do not fit has no map to patch and reads the records, which is the pre-existing `REGISTRY_UNAVAILABLE` path — the cache was capacity-limited before this change too, and raising the cap is a separate decision (the KVS document limit is 240 KiB).

**Applies to:** CONTRACTS §4.8; SPEC §5 storage; `src/lib/canvasRegistry.js`, `src/resolvers/actions/dashboard.js`.

### D111 — The cached session is keyed by a SHA-256 digest of the token

**Status:** Resolved (2026-12-14)

**Question:** `createSessionManager` caches the session in `sessionStorage` per canvas and stored a 32-bit djb2 hash of the canvas token (`tokenKey`) to notice that the configured token had changed. The cache is keyed by canvas, so the entry for a canvas persists when a new invitation or re-issued link points at the same canvas; only the fingerprint distinguishes them. A 32-bit non-cryptographic hash collides — accidentally at around 2¹⁶ sessions in one browser, and cheaply by construction — and a collision reuses a session minted for a different token, which for a guest invitation means the previous identity and sponsor.

**Resolution:** `tokenKey` is `sha256-<hex>` over the token via `crypto.subtle.digest`, computed on every exchange (the cache-hit path included). Where SubtleCrypto is unavailable — the SDK also runs on plain-`http` pages, where `crypto.subtle` is undefined — it is `fnv128-<hex>`, a 128-bit FNV-1a. The prefix makes the algorithm part of the comparison, so moving between contexts re-exchanges instead of comparing unlike digests. `SESSION_SCHEMA` moved 7 → 8, so every cache written under the old fingerprint is re-exchanged once.

**Rejected alternatives:** storing the token itself (it is a bearer credential; the store already holds the JWT and should not hold a second one); a 64-bit hash (still not a digest, still cheap to collide); refusing to run without SubtleCrypto (loses the intranet/plain-http case the fallback exists for); a random per-exchange key (it cannot detect that the token changed, which is the whole purpose).

**Applies to:** CONTRACTS §5.3; SPEC §5.3 step 2; `src/bookmarklet/auth.js`.

### D112 — Same-window bridge messages are origin-addressed, with random ids

**Status:** Resolved (2026-12-14)

**Question:** The bridge between the page world and the isolated world posted with `targetOrigin: '*'` in both directions (`transport.js`, `bridge.js`), and request ids were a timestamp plus a process counter (`api-<base36 time>-<n>`). Two problems: a message queued against the old document can be delivered after a navigation, and `api-request` carries the `Authorization` header; and a guessable id lets another script answer a request it did not make.

**Resolution:** Every post in those two files is addressed to `window.location.origin`. Both listeners require `event.source === window` **and** `event.origin === window.location.origin`, so a message from another window or another origin is ignored. Where the origin is opaque (`file:`, a sandboxed frame) the target falls back to `*` — there is no origin to name, and the receiver is still this same window. Request ids are 96 random bits from `crypto.getRandomValues`, with the counter as the fallback where the CSPRNG is absent.

**What this does not do:** it does not make the bridge hostile-page-proof. The SDK runs in the page's world by requirement, so page scripts receive the `api-request` message and can read its `requestId`; randomising ids removes guessing and cross-request confusion, not observation. The confidentiality of the JWT against the page is unchanged (the page already holds it in `sessionStorage`, D11/D22).

**Scope:** the finding names `transport.js` and `bridge.js`, which carry credentials and results, and those are converted in full. The one page-world post that also carries a credential — `overlay-state`, whose `config` includes the enrolment `token` — is converted in the same way (`postToSelf`, D112). The remaining same-window posts (`resize`, `record-start`/`record-stop`/`record-trace`, `capture-tab`, `panel-state-request`, `link-check-request`, `asset-probe-request`, `axe-request`, `spelling-request`, `dictionary-download-request`, `projects-request`, `carry-overlay`, `open-options`) keep `*`; they carry page content or ids rather than credentials, and their result listeners check `event.source`. Convert them when a security pass touches those modules — as a follow-up, not a claim of coverage. The extension bridge still attaches the isolated-world probe token to `resize` and `carry-overlay` and the worker refuses them without it while an overlay is open (S5-02, D40).

**Opaque origins:** on a `file:` or sandboxed document the target falls back to `*`, so the post-navigation guarantee is `event.source` alone there. The extension reaches those documents only with the user's file-access toggle and the bookmarklet does not run on them, so this is a documented edge rather than a hole in the normal path.

**Rejected alternatives:** keeping `*` and relying on `event.source` alone (source is `window` for both the page's own scripts and the SDK, and says nothing about the document that will receive a queued message); an allow-list of origins (the bookmarklet runs on arbitrary sites by design); a per-session shared secret between the two worlds (the page can read any value the SDK can read, so it would be theatre).

**Applies to:** CONTRACTS §5.1b bridge message shapes; `src/bookmarklet/transport.js`, `src/bookmarklet/index.js` (`overlay-state`), `src/extension/bridge.js`.

### D113 — Legacy branches: four deleted

**Status:** Resolved (2026-12-14)

**Question:** The L-1 review finding named four legacy branches: a bare guest invite token, the `mintedAfterCutover` display flag, the per-project `textFields` migration union, and the direct `permittedProjects` shape on a canvas-token record.

**Resolution — deleted:**
- `mintedAfterCutover`: every invitation is minted after the cutover (`invites.js`) and every link has a 90-day expiry, so the flag only chose between two sentences; the field and the conditional message are gone.
- The per-project `textFields` union in `listAvailableTextFields`: nothing writes `projects[key].textFields` any more; the catalogue is `installationConfig.textFields` only.
- The direct `permittedProjects` fallback in `exchangeToken`: every canvas-token writer stores `permittedProjectsJson`; a record without it now has no permitted projects.

**Deleted — the bare guest invite:** `parseCompositeToken` still parses a bare token (canvas tokens need it), but the invite branch now refuses one when the record is a guest invite: `TOKEN_INVALID`, "Open this invitation from the installer link that was sent to you." `exchangeGuestCode` requires a 32-hex `installId` (`BAD_REQUEST` otherwise) instead of falling back to `''`. The path was not dead code: a guest could strip `.installId` from a real link, and the public `exchangeGuestCode` returned a bare token when the request omitted the device id — both produced a pairing under `installId: ''`, shared by every device and revocable only as a set. Direct API use, not just the UI, reached it. Personal and canvas tokens are untouched: they never enter the `guest_create` branch.

**Rejected alternatives:** keeping all four "for data" (there is none outside dev, and AGENTS.md says not to carry it); recording the bare invite as an open question and leaving the null pairing reachable (that pairs every such device into one unrevocable identity, for the sake of no user).

**Applies to:** CONTRACTS §3.x/§4.7b, SPEC §7/§14.1b; `src/webtrigger/actions/exchangeToken.js`, `src/resolvers/actions/admin.js`, `src/webtrigger/install.js`, `src/lib/invites.js`.

### D114 — Installation-level QA reads are not canvas-scoped

**Status:** Resolved (2026-12-14)

**Question:** `qaDictionary` and `qaWordPacks` check `canAccessCanvas` only when the request names a `canvasId`; a `get`/`list` without one returns the installation-wide Custom Terms list or pack catalogue to any seat holder whose token carries `qaAvailable` (L-8).

**Resolution:** Intentional, and now documented rather than implicit. The Custom Terms list and the sector packs are **installation-wide facts** about the client's language, not about a canvas: every spelling scan on every canvas reads them, and a per-canvas copy would re-teach every round. `canAccessCanvas` is **guest confinement**, not per-canvas authorisation: it returns true for every non-guest claim and confines a `guest_create` session to its `permittedCanvasKeys`. It is therefore not a gate anyone can use to withhold installation-level configuration from a seat holder. A request that names a canvas is still checked (`setEnabled`/`set` require one), guests are refused earlier with `INSUFFICIENT_SCOPE` ("Guests do not have QA tools."), and an installation without the pack answers `UPGRADE_REQUIRED`.

**Rejected alternatives:** requiring a canvas on every read (the extension fetches the words before it knows which canvas a page will resolve to); scoping the default list per canvas (duplicates the data and makes a staler copy the default).

**Applies to:** CONTRACTS §3.18, §3.19; `src/webtrigger/actions/qaDictionary.js`, `src/webtrigger/actions/qaWordPacks.js`.

### D115 — Accessibility findings lead with evidence grouped by rule

**Status:** Resolved (2026-12-16)

**Question:** the accessibility tool showed a raw axe rule sentence followed by a CSS selector, counted axe rules in the headline (`2 violations`) while the rows counted affected nodes (`5 findings`), threw away `node.html`, failure summaries, check data, tags, `helpUrl`, axe's incomplete results and truncation totals, and offered only per-node *Add to ticket* buttons with identical names. There was no element locate loop and no group action; a single CSS token fix could need several clicks. The QA dock's own 10–11 px muted text and missing accessibility context contradicted the tool's purpose.

**Resolution:**
- The isolated-world `runAxe` payload is enriched (CONTRACTS `axe-result`): rule description/tags/help/helpUrl and uncapped `totalNodes`, node `html`, failure summary and trimmed `any`/`all`/`none` check data (so contrast ratio, expected ratio, colours and text size arrive), plus axe version, rules-run count and `incomplete` rule counts. Caps stay (20 nodes per rule, 150 findings overall) but totals are reported and surfaced as a truncation note.
- `qaAccessibility.js` maps each axe node to a finding with a plain-language rule title and fix copy (axe `help` fallback), a human element label from the captured markup, selector as secondary evidence, WCAG success criterion + level from rule tags, contrast/reason facts, `evidence` for the ticket and `keyParts: [rule, selector, occurrence]` for stable per-node decisions. The headline is `N elements across M rules`; the clean state is `No automated accessibility issues found` with a manual-review caveat. `incomplete` results are reported as elements needing manual review, never as violations.
- The dock groups rows under a rule header carrying the title, impact chip (text, not colour only), element count, WCAG reference, *Learn more* link (safe `http(s)` only), fix line and a rule-level *Add N to ticket* / *Remove N from ticket* action (toggling immediate server membership). Per-node *Locate on Page / Add to ticket (Remove from ticket) / Leave as is* rows remain; buttons carry distinct accessible names from the row's label and selector. Per-node *Create ticket* was removed and the workspace's static *View Ticket* opens the ticket overlay (D118). Clicking an accessibility row always outlines and scrolls to the element through `qaElementPreview.js` and keeps the dock open; an unlocatable selector says so. Ticket bodies (`qaBodies.js`) group by rule title with rule id/WCAG/impact/help/fix and list each element's label, selector and reason.
- No automatic third-party ownership tag: selector substrings like `onetrust` are not evidence of a vendor, so ownership stays with the reviewer; a reviewer-applied triage reason remains an optional follow-up if wanted.
- The QA dock is scanned with the same rules: the harness asserts the accessibility scan reports no dock targets, and the faint text token is darkened to clear AA contrast on hover/sunken surfaces.

**Rejected alternatives:** keeping raw axe rule text as the row headline (a QA reader and assignee still cannot see what element failed); auto-detecting vendor ownership from ids (fragile and can mislabel first-party wrappers); dropping axe's incomplete results (it hides work that needs a human); silently keeping the 20/150 caps (a truncated list looks complete); changing only the accessibility tool's labels while leaving the shared dock chrome as-is (the dock is part of the QA deliverable).

**Applies to:** `src/extension/background.js`, `src/bookmarklet/qaAccessibility.js`, `src/bookmarklet/qaElementPreview.js`, `src/bookmarklet/qa.js`, `src/lib/qaBodies.js`, `src/lib/qaTickets.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; CONTRACTS bridge message shapes; SPEC §10.6; `docs/QA-PACK.md` §8.

### D116 — The QA dock puts run controls and the raise target in context

**Status:** Resolved (2026-12-16)

**Question:** the dock header stacked the tabs, a `480 px` debug readout, the project/container bar, and a workspace bar carrying the tool title, then put Rerun on a separate row above the headline, far from the timestamp it acts on. The meta line read `12:38 · /`, the footer said `1 of 12 run`, the decision line repeated `5 open` beside a `Review 5` pill, and row action names repeated identically without their finding.

**Resolution:**
- The top header is one compact row: QA tools / Tickets switch, Wide/Restore, close. The `480 px` readout is removed; the grip's ARIA values still report width, and resize tests read the panel width dataset. Top padding stays aligned with the ticket sidebar's switch.
- In workspace mode the same bar carries the back control, tool title, meta (`14:32 on host/path`, with `· another page` when stale), Rerun/Cancel, **Hide Sidebar** and **View Ticket** on one row; the tool row's index line is hidden while mounted there and restored on back. This reverses D82/D86's separate-control-row layout while keeping one control set per tool.
- The container/round bar moves from above the results to the footer immediately above the summary strip; the container sheet still opens from *Create / join an epic / Change* and from a first ticket click with no container. While the **View Ticket** overlay is open (D118), the container bar moves into the overlay's destination section and returns on close. The footer summary reads `N of 12 tools run · K with findings`. This deliberately revises D82's pinned container-bar placement.
- The decision line omits `N open` while all rows are untouched, and the review control reads *Review* (the open count stays in its tooltip) rather than repeating the headline count. Row actions carry `aria-label`s naming their row (label + selector where present).
- Contrast token `--jt-text-faint` darkens from `#6b778c` to `#576680` so muted text still clears AA on white, hover and sunken surfaces; the harness asserts the QA panel is not reported by its own accessibility scan.

**Rejected alternatives:** removing the container bar entirely (the round still has to be visible and changeable at raise time; moving it to the footer keeps it next to the action); hiding Rerun only for some tools (every workspace needs it beside its timestamp); leaving the width readout (internal debug residue in prime header space); keeping the duplicate open count because the old tests expected it (the tests pin the new wording instead).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.6; `docs/QA-PACK.md`.

### D117 — Accessibility findings put evidence first and make locate visible

**Status:** Resolved (2026-12-17)

**Question:** the first D115/D116 pass still left the Accessibility workspace confusing: a warning paragraph shouted `91 elements need manual review` with a semicolon list of rule descriptions, row facts were ellipsized behind native `title` tooltips that could cover the card, locate was only an undiscoverable row click and could outline an element under the dock, header chips looked like actions and repeated severity/counts, label-in-name rows lacked the visible-vs-accessible text comparison, and row buttons were 22 px tall.

**Resolution:**
- **One state, one hierarchy.** The headline remains `N elements across M rules`; the warning note becomes one muted coverage sentence (`Coverage: M elements need manual review (not counted above).`) with no rule list. Details owns the engine evidence and `Manual review: M elements (not counted above)`.
- **Facts wrap, tooltips go.** Accessibility rows carry a wrap mode: reason and selector wrap in full and native `title` attributes are omitted on the rule header, row context and selector. Name-required rules without a usable name say `Button without an accessible name` (or rule-specific variants) rather than presenting the selector as the label; `label-content-name-mismatch` shows `Visible text “…” · Accessible name “…”`. The axe payload now includes the live node's `text` and `accessibleName` (CONTRACTS), with markup fallbacks on the page side.
- **Locate on Page is explicit and can Hide Sidebar.** Every element row gets a visible *Locate on Page* action next to row-click (label amended by D118). `qaElementPreview` reports whether the dock would cover more than half of the target; locating then hides the sidebar temporarily and shows a floating *Show Sidebar* control without discarding the workspace or run. **Hide Sidebar** is also a workspace-bar control. Hiding reports `isPeeking()` to the layout layer, which returns the effective panel width to 0, restores the page's full width and removes the fixed-widget shift; *Show Sidebar* reapplies the saved push/fit layout and panel width. The first implementation only hid the panel and left the 480 px page reservation as a blank column — fixed here (D117 amendment, 2026-12-17).
- **Less header noise.** Severity is stated once as a text-only uppercase marker, not a bordered pill that competes with the bulk button; rule meta carries WCAG + *Learn more ↗* (with an aria-label saying it opens axe documentation in a new tab); rule meta no longer repeats the element count. Row buttons are 28 px tall (above the 24 px AA minimum), chips are 24 px, and row actions wrap below the text on accessibility rows so the facts get the width. When the findings list overflows, a `More below ↓` cue appears; the footer/container strip is tighter.
- **Accessible names and self-audit.** Row actions use the full element label + selector for their accessible names so repeated “Add to ticket” controls are distinguishable; the harness checks uniqueness, 28 px height, absent row/group `title` attributes, locate/peek, and that the dock is not reported by its own scan. Contrast token math was re-measured for the warning/faint/subtle text on white, hover and sunken surfaces (all ≥4.5:1), so no further colour token change was needed.

**Rejected alternatives:** leaving the semicolon manual-review wall (it competes with the count the reviewer came for); keeping native title tooltips (they cover the row and repeat the card title); relying on row-click locate alone (undiscoverable, and its outline is hidden under the dock); making the impact marker a bordered pill (looks like a button beside the real bulk action); truncating the selector (it hides the developer locator the ticket needs).

**Applies to:** `src/extension/background.js`, `src/bookmarklet/index.js`, `src/bookmarklet/qaAccessibility.js`, `src/bookmarklet/qaElementPreview.js`, `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; CONTRACTS bridge shapes and accessibility findings; SPEC §10.6; `docs/QA-PACK.md` §8.

### D118 — Ticket membership is immediate and View Ticket replaces Create ticket

**Status:** Resolved (2026-12-17)

**Question:** the QA dock still hid ticket creation behind per-row and per-rule *Create ticket* buttons and a footer *Add N findings to Jira* raise bar, while *Add to ticket* was a local triage mark for batch tools and a server write only for spelling. That produced two meanings for the same words, a raise target chosen far from the findings, and copy-diff comparisons that collided on one ticket because the work item was keyed only by tool.

**Resolution:**
- **One ticket-membership model for every tool.** *Add to ticket* calls `qaToggleFinding` immediately and becomes *Remove from ticket*; flipping it off removes that one finding. *Leave as is* stays the opposite review state (`stet`) and removes the finding from the ticket if it was on; flipping it off reopens it; neither toggled is open/undecided. Adding a stetted row clears the stet. The decision line states findings on ticket, left as is, and hidden by rule, with the ticket key (or across N tickets for copy diff).
- **No per-row or per-rule Create ticket and no footer raise bar.** Those controls are removed from the dock and the host wiring (`onRaise`/`onRaiseGroup`). Ticket creation happens on the first immediate Add, inheriting the container's project/epic/assignee; removing the last finding keeps the ticket and rewrites it. A first Add with no container opens the container sheet and finishes that same click on Save; cancelling the sheet clears the pending toggle.
- **One static View Ticket overlay.** The workspace bar carries a static **View Ticket** button. It opens an in-panel overlay over the current tool's findings showing the current ticket link(s) once filed, the on-ticket findings grouped by rule/section, and the usual destination controls (container, project, epic, assignee, **Change**) via the container bar moved into the overlay; closing restores the findings and the bar. Copy diff shows one ticket link per comparison.
- **Copy diff is separately ticketable per comparison.** The work-item storage key takes an optional label digest, work items carry and return `label`, and `qaToggleFinding` reads/writes by label and matches an existing round ticket by tool + label. `compactEvidence` keeps `comparison` and merges/caps diff `segments` within the 700-char evidence budget so the ticket still carries the actual/expected sentences.
- **Label cleanup.** The locate control reads **Locate on Page** everywhere (D117 amendment above). Spelling keeps *Not a problem* (Ignore/Custom Terms) beside the same Add/Remove and Leave as is actions.

**Rejected alternatives:** keeping the local `kept` triage state and a batch raise step (the duplicate label and disconnected raise target were the complaint); keeping per-row *Create ticket* for accessibility or spelling only (two ways to file the same work item); removing ticket creation controls entirely (the reviewer still needs the container/project/epic/assignee controls, and a Jira link once filed); one ticket for all copy-diff comparisons (a reviewer cannot tell which comparison a change belongs to, and removing one comparison's findings would rewrite another comparison's ticket).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/index.js`, `src/bookmarklet/styles.css`, `src/lib/qaTickets.js`, `src/webtrigger/actions/qaToggleFinding.js`, `scripts/extension-harness/run.mjs`, `scripts/extension-harness/server.mjs`; CONTRACTS §3.15/§3.17; SPEC §10.6; `docs/QA-PACK.md` §8; `docs/QA-PACK-WORKING.md` §2.4/§2.5.

**Superseded in the user-facing UI by D125 (2026-12-18).** Immediate ticket membership, the View Ticket destination/action overlay and the container bar are gone from the panel; `qaToggleFinding`, `qaContainer` and `qaRaise` remain server contracts for existing tests/legacy records only. The wizard stages locally and writes Jira once at Send.

**Amended 2026-12-24 — S2-08:** `qaToggleFinding` serialises each work item's click under `kvsLock.withLock` (`qaToggleFinding:<work item key>`, 30 s lease, 5 s wait), re-reading the stored set inside the lock, so concurrent clicks compose instead of losing a finding or filing two tickets; a lock miss answers `RATE_LIMITED`.

### D119 — Accessibility rule groups are one box: informational header, outlined issue cards

**Status:** Resolved (2026-12-17)

**Question:** the D115/D117 accessibility pass left the rule header as a detached grey-bordered card beside red-lined finding rows. Users read the grey card as unrelated to the issues under it; the rule-level *Add N to ticket* action mixed an informational header with an action card and hosted a count the user could not see below the fold, while each row repeated raw hex and two lines of monospaced selector.

**Resolution:**
- **One group box.** Each accessibility rule renders as a `.jt-rule-group` box containing its informational `.jt-rule-head` strip at the top (flush, sunken, hairline divider) and a `.jt-rule-issues` list of outlined `.jt-finding-row--card` issue cards below (full border, radius, surface, 6 px gap). Relatedness is structural: if it is inside the box, it belongs to the rule.
- **Header is informational only.** The group action (`Add N to ticket` / `Remove N from ticket`) and its `toggleGroupTicket`/pending-group plumbing are removed. The header states `Title · N elements` (plus on-ticket/left-as-is counts when decided), the severity marker, aggregated contrast facts computed from the group's rows (`Contrast 4.38:1 and 3.34:1 · needs 4.5:1`), and the WCAG meta + *Learn more ↗*. The generic fix sentence is omitted when an aggregated fact supersedes it. The header is sticky within the findings scroller.
- **Issue cards are individually outlined and scannable.** Grouped rows lose their individual severity left bars; decision state shows as a subtle wash and button state. Contrast reasons show colour swatches beside hex codes. Selectors are a single muted truncated line in the row; the full selector stays in the detail bar, accessible names and the ticket (partly reversing D117's wrapped-selector rule for card rows).
- **Row accessible names** include the rule name so repeated *Add to ticket* controls remain distinguishable without seeing the group header.
- **Harness/verification:** asserts the header is inside the group box, no `[data-qa-group-keep]` exists, three outlined cards inside the contrast group, computed card borders, radius and gap, group border, sticky header, aggregated contrast fact, colour swatches, truncated selector, detail-bar selector, and unique row labels.

**Rejected alternatives:** leaving the bulk action in the header (it mixed an informational heading with an action card and acted on rows below the fold); keeping the header as a separate card above the box (the visual seam was the original complaint); nested cards with the header as its own outlined card inside the box (one less border reads cleaner with the fused strip); keeping per-row left severity bars inside cards (severity is already stated once in the header; recolouring each card re-creates the visual noise).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.6; `docs/QA-PACK.md` §8; `docs/QA-PACK-WORKING.md`.

### D120 — Accessibility rule boxes and headers are tinted by severity

**Status:** Resolved (2026-12-17)

**Question:** D119 put the header, box and cards in the right tree, but the visual values were still nearly identical: header `#fafbfc` on a white box with `#dfe1e6` card borders, so the zones read as one flat white surface and the relatedness/severity hierarchy was not visible without inspection.

**Resolution:**
- **Three-step severity value hierarchy.** The group box is tinted by its status: error/serious uses `--jt-danger-wash` (#ffebe6) for the header, `--jt-danger-tint` (#fff5f2) for the box interior, and `--jt-danger-border` (#d97a70) for the outer border; warning/moderate uses `--jt-warning-wash` (#fff4d6), `--jt-warning-tint` (#fffaed), and `--jt-warning-border` (#c99a3d). Issue cards stay white with the stronger neutral `--jt-border-strong` border, so header ≠ interior ≠ card by computed background and the outer border is the darker line in the stack. Contrast of chip, muted, subtle and link text on both header washes and tints was measured ≥4.5:1.
- **Two status families, not four shades.** The existing error/warning mapping (`critical`/`serious` -> error red, `moderate`/`minor` -> warning amber) drives `jt-rule-group--error` / `--warning`; the text label still states the exact impact, so colour is redundant encoding.
- **Decision state does not recolour the card background.** Kept uses a green border tint and stet a neutral stronger border; the on-state button remains the primary signal, avoiding green/red washes fighting inside a severity-tinted box.
- **Harness/verification:** computed-style assertions prove the error box's header, interior and white cards are distinct, the outer border is darker than the card border, and a hidden warning probe has its own distinct header wash/tint/border; token existence is pinned in `qaStyle.test.js`.

**Rejected alternatives:** tinting by the four impact labels (more shades to maintain, and the text label already states exact impact); colouring the whole box red/amber at full strength (would overpower the white cards and the dock); keeping backgrounds flat and relying on shadows (the dock has no shadow system and the hierarchy still blurs in a narrow column).

**Applies to:** `src/bookmarklet/styles.css`, `src/bookmarklet/qa.js`, `src/bookmarklet/qaStyle.test.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6; `docs/QA-PACK.md` §8; `docs/QA-PACK-WORKING.md`.

### D121 — Full-viewport fixed layers are never shifted

**Status:** Resolved (2026-12-17)

**Question:** after the Hide Sidebar amendment (D117) a site's page menu broke — with the Tickets sidebar open, the whole menu layer was translated left by the panel width (320 px in push, `panel / scale` in Fit), clipping the left-anchored drawer text off-screen; closing the sidebar restored it. The site had not changed.

**Resolution:** the fixed-element shifter's overlap test asked only whether a fixed element's right edge reached the sidebar zone. A site menu implemented as a `position: fixed; inset: 0` wrapper with a left-anchored drawer always reaches the right edge, so the wrapper was shifted and dragged its drawer off-screen. `nextShiftState()` now takes `coversViewport` and returns UNSHIFT only for a fixed layer whose box covers the viewport in **both** width and height (`rect.width >= clientWidth - 1` and `rect.height >= clientHeight - 1`): menu wrappers, modal backdrops and overlay drawers are page chrome, not right-anchored widgets. A right-anchored widget nested inside such a wrapper is still evaluated on its own and shifted. D117's Hide Sidebar destroy/reinstall cycle made the false positive repeat on every hide/show because the reinstall runs a full-document scan, which is why it surfaced after that batch.

**Amended 2026-12-18 — fixed bars shift, and the shifter actually runs on large pages.** The first cut keyed only on full viewport width, which also exempted full-width but short fixed bars such as the OneTrust cookie banner. Its right-side Cookie Settings / Accept All Cookies controls then sat under the sidebar and the overlay could not be dismissed. Only layers covering viewport width and height are left alone; a full-width fixed bar still shifts clear of the sidebar (harness covers both a full-height menu layer and a short cookie bar). Two live defects were also fixed in the shifter: a dangling `report` entry in its returned API threw on install, and `scanSubtree` recreated its walker from the root after every 12 ms slice so a 40k-node page never progressed past the first chunk (the OneTrust bar was never reached). The walker now resumes across slices with continuation timers, and a live check confirms the cookie bar shifts and Accept All Cookies is clickable.

**Rejected alternatives:** special-casing Menu elements by id/class (site-specific and brittle); limiting the shifter to bottom-right corner elements only (drops legitimate fixed side widgets and cookie tabs that overlap the panel); rewriting site transforms (we must never touch a third party's positioning inline or with `!important`); reverting D117's Hide Sidebar layout release (the blank-column fix is required).

**Applies to:** `src/bookmarklet/fixedShift.js`, `src/bookmarklet/fixedShift.test.js`, `scripts/extension-harness/run.mjs`; SPEC §6.4; TEST_PLAN §7.17.

### D122 — Teardown never removes the document roots

**Status:** Resolved (2026-12-18)

**Question:** interacting with accessibility findings (or any QA tool) then closing or re-initialising the overlay left a completely blank browser tab; re-injecting JiraTack could not recover it. The QA dock adds `jiratack-qa-docked` to `<html>` and `<body>` while open, and `teardown()` cleaned up with `document.querySelectorAll('[id^="jiratack-"], [class^="jiratack-"], [class*=" jiratack-"]').forEach(node => node.remove())` — which matched `<html>` and `<body>` themselves. Removing `<html>` erased the whole page document.

**Resolution:** Before the generic node cleanup, strip every `jiratack-*` class from `document.documentElement` and `document.body` and explicitly skip both roots in the removal pass. Only JiraTack-owned nodes are removed; closing or re-initialising leaves the page document intact. Regression coverage closes the overlay from the strict fixture with the QA dock open (`jiratack-qa-docked` on both roots) and asserts both roots still exist, the class is gone, the overlay is gone, and the page text remains.

**Rejected alternatives:** narrowing the selector only (would leave stale root classes behind); removing the classes only on `qa.js` close (teardown also runs on re-init and extension close); skipping cleanup of overlay children (leaks).

**Applies to:** `src/bookmarklet/index.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6.

### D123 — Workspace results scroll as one column with sticky rule headers

**Status:** Resolved (2026-12-18)

**Question:** on a short window the accessibility workspace wasted space on permanently pinned header blocks (`5 elements across 2 rules`, coverage note, decision line, FINDINGS strip) while the inner rows scroller did the scrolling; the detail bar's `max-height: 40vh` did not shrink, so the bottom strip overlapped the container/footer chrome and the last lines were clipped behind it.

**Resolution:**
- The active workspace row (`.jt-row--workspace`) is the single vertical scroller (`overflow-y: auto`) and its direct children are non-shrinking (`flex: 0 0 auto`); `.jt-findings-rows` is `overflow: visible` in workspace mode. The headline block, Details, coverage note, decision line and FINDINGS/filter strip therefore scroll out of the way as the reviewer moves down the results.
- Each accessibility `.jt-rule-head` remains `position: sticky; top: 0` inside its `.jt-rule-group` box, so the rule's title, count, severity and aggregated contrast facts stay at the top of the workspace until that group's final issue card has scrolled past; the next group's header then takes over naturally.
- Panel overflow is hidden; `.jt-detail-bar` is `flex: 0 1 auto; min-height: 0; max-height: 40vh; overflow-y: auto`, while the workspace bar, container strip and footer are `flex: 0 0 auto`. On a short viewport the detail bar shrinks/scrolls and the bottom chrome never overlaps or clips.
- Harness regression (short 756×469 viewport): asserts the workspace row is the scroller and fills the list height, scrolling it moves the headline out, a first-group header sticks at the workspace top, scrolling past the group releases it, and the visible detail bar, container strip and footer do not overlap or extend past the panel. The old "findings area grows when container hides" assertion was replaced by the workspace-column scroll assertion.
- Fixed-element shifter: removed the dangling `report` API entry and made the subtree walker resumable across 12 ms slices (see D121 amendment) so live pages actually shift the cookie bar.

**Rejected alternatives:** leaving the rows scroller and collapsing the headline on demand (extra control and hidden state); making the headline also sticky (keeps the space problem); fixing only the detail bar overlap without letting header chrome scroll away (fails the real-estate complaint); shrinking the detail bar to a fixed low height (loses readable context).

**Applies to:** `src/bookmarklet/styles.css`, `src/bookmarklet/fixedShift.js`, `src/bookmarklet/index.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6; `docs/QA-PACK-WORKING.md`; `docs/BASELINE.md` recorded after deploy.

### D124 — View Ticket is primary and shows the actual Jira ticket

**Status:** Resolved (2026-12-18)

**Question:** the static View Ticket button was a neutral 24 px control buried in the workspace metadata row, and opening it showed only JiraTack's internal findings and destination controls — not the Jira ticket it claimed to view.

**Resolution:**
- **Prominent action.** View Ticket is a primary (`jt-btn--primary`) 32 px 12 px/700 control placed beside the workspace tool title, ahead of the metadata/Rerun controls, with Hide Sidebar after the row's controls. It stays one static workspace control (no per-row/per-rule Create ticket).
- **Real ticket content.** New `qaGetTicket` (§3.15a) reads one ticket from Jira: summary, status, assignee, reporter, priority, issue type, project, labels, parent, updated and ADF description rendered to plain text (20k cap). The action only reads keys recorded on the canvas+page (`listTickets`), so it cannot be used to read arbitrary issues. The overlay loads it lazily when opened, shows a loading state, error + retry, an *Open in Jira ↗* link, and the ticket fields; copy-diff gets ticket tabs when an entry has multiple work-item tickets.
- The internal grouped on-ticket findings and ticket destination controls stay below the actual ticket; the overlay title is `Ticket · <key>` with the tool name as subtitle. The overlay closes back to the findings.
- **Verification:** server action unit tests for happy path, recorded-ticket scoping, gates/validation and Jira 404; harness asserts the primary button placement/height, loading to ticket details (summary, status, assignee, description, browse link), local findings count, destination controls and old Create-ticket controls absent.

**Rejected alternatives:** embedding Jira in an iframe (cross-origin/X-Frame-Options and CSP); just opening Jira in a new tab (the overlay already exists and in-panel context is needed for destination controls); extending `qaGetTickets` to eagerly fetch every ticket (extra Jira reads on page open); reading any supplied ticket key (permission leak); keeping the internal-only summary (the complaint).

**Applies to:** `src/webtrigger/actions/qaGetTicket.js`, `src/webtrigger/api.js`, `src/bookmarklet/{api,index,qa}.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/{run,server}.mjs`; CONTRACTS §3.15a; SPEC §10.6.

**Amended by D125 (2026-12-18).** View Ticket remains the workspace's primary read-only overlay and still shows the actual Jira ticket via `qaGetTicket`, but it no longer carries destination controls or a bottom Done button: it has a text-style **← Back** at the top of the header and shows the wizard's staged/submitted findings with ticket switcher tabs for copy-diff. Ticket creation/updating lives in the scan wizard's review form, not this overlay.

### D125 — The QA scan wizard defines, scans, reviews and submits per tool

**Status:** Resolved (2026-12-18)

**Question:** after D118 the panel had no visible submit step, wrote Jira on every Add/Remove click, hid project/assignee/epic inside a canvas-wide container sheet, and could not route Accessibility and Spelling to different projects. The ticket definition, scan, triage, review and submission needed to be one explicit per-tool workflow with no internal vocabulary leaking into the UI.

**Resolution:**
- **Per-tool entry and states.** Each tool row's primary button is **Scan** (becomes **Open ticket** once submitted); Run is no longer on the list. (Originally **Create ticket**; renamed by D141 because the button opens the ticket form/scan wizard rather than creating a ticket immediately.) A small state badge shows **Draft** (definition saved, no scan), **Reviewed** (scan run, no ticket) or **Submitted**; only a submitted row is tinted (success wash) with its ticket key link. Clean scans show `Reviewed for <tool name> — no findings` (or `— no findings to send` when findings exist but none are staged), an optional **Create review ticket** link and the Reviewed badge, with no submit requirement or tint.
- **Two slim wizard accordions** inside the workspace, one open at a time, headers carrying one-line inline summaries and a top text-style **← Back** that returns one step without losing the draft. Focus lands on the scan heading after a scan and on Summary when Review opens.
- **(a) Ticket form.** Project, Parent epic (`None` / `Existing epic` / `Create new epic`), Ticket type, Summary, Assign to (Jira assignable-user picker), Priority and the selected type's common required fields (text/number/date/single+multi select/labels/user). Selecting a project calls `qaCreateMeta` for its issue types and epic safety; selecting a type calls it for that type's fields; both are cached once per page session per project/type and never re-requested for later tools. Create-new-epic is offered only when the project's epic type requires nothing beyond summary/assignee (description/reporter are server-filled), otherwise the panel tells the reviewer to create the epic in Jira first. Required fields JiraTack cannot set are named and block Send with an explanation rather than failing at submit. Defining a ticket creates no Jira issue; **Continue to scan** validates the definition, saves the draft and closes Ticket to open Scan.
- **(b–d) Scan accordion.** **Run scan / Rerun scan** and Cancel live here; starting a scan from the wizard closes Ticket and opens Scan. The existing grouped findings UI, sticky rule headers, severity boxes, Locate on Page, Hide Sidebar, filters, previews, detail bar and **Add to ticket / Remove from ticket / Leave as is** buttons are preserved, but the toggles now stage findings into the draft locally (no `qaToggleFinding` call). The decision line reads `N staged for this ticket` before submit, `N findings on KEY` after submit when unchanged, and `N staged for update on KEY` when changed. A sticky **Review ticket (N staged)** (or **Review changes**) control sits at the foot of Scan.
- **(e) Review opens the ticket accordion.** Fields from (a) plus an auto-generated editable Description (global rule/section statement first, then individual elements via `src/shared/qaDescriptionText.js`, matching `qaBodies.js`) and Attachments (auto page screenshot plus file picker). Editing marks the description `Edited by you`; a later staging change shows an explicit `Findings changed… Regenerate from findings?` prompt and **Regenerate from findings** control, never an overwrite. **Send to Jira** or **Update ticket** is the only Jira write.
- **(f) Submit and reopen.** Submit creates the Jira ticket with the reviewed fields, parent link and description; the row tints, shows Submitted and the key link, and **Open ticket**. Reopening a submitted tool loads the saved fields/findings back into the form; changes update the same recorded ticket key instead of filing a duplicate. Copy-diff groups staged findings by comparison label and creates/updates one ticket per label, keeping the label in summary/body.
- **(g) Draft persistence and server state.** New actions: `qaCreateMeta` (§3.17b), `qaDraft` (§3.17c), `qaSubmit` (§3.17d), `qaAttach` (§3.17e). Drafts are per account+canvas+page+tool (`qaDraft:<sha(account)>:<sha(canvas)>:<sha(page)>:<tool>`) holding ticket definition, staged findings, skipped words, description/edited flag and scan time; `qaSubmit` clears the draft. Submitted state (`qaWizard:<sha(canvas)>:<sha(page)>:<tool>:<base|sha(label)>`) holds the ticket key, definition, staged set and description; `qaGetTickets` returns both under `wizard`, so reloads restore states and the form. Required fields are validated server-side from createmeta before Jira; unsupported required fields error by name; the client never invents field ids. Ticket creation/update writes the page ticket listing (`qaWork`) and metadata on create.
- **Attachments never block submission.** Review captures a page screenshot automatically and accepts files; files are uploaded through the existing chunk upload and attached to the already-created ticket via `qaAttach` after Submit. Failures show a warning with **Retry** while the ticket remains submitted. `qaAttach` only accepts tickets recorded on the canvas+page.
- **Language and controls.** No user-visible `container`, `round`, `bind` or `destination` vocabulary remains; labels are Project, Assign to, Parent epic, Staged, Reviewed, Submitted, **Send to Jira**, **Update ticket**, **← Back**. View Ticket remains the workspace's primary read-only actual-ticket overlay, now with **← Back** at the top/no bottom Done and no destination controls. Legacy `qaContainer`/`qaToggleFinding`/`qaRaise` remain server endpoints for existing contracts/tests only and are not called by the wizard UI.
- **Verification:** unit tests for `qaCreateMeta`, `qaDraft`, `qaSubmit` (create/update, required/unsupported validation, epic create allowed/blocked, copy-diff label separation, gates), `qaAttach`, `qaGetTickets` wizard fields and description text generation; `npm test` 511 unit + 582 resolver tests pass. Extension harness at `/strict` exercises ticket form fields/epic list/assignee picker/unsupported block, staging with no Jira write, full review/edit/regenerate/submit/update flow, attachment failure+Retry non-blocking upload, submitted tint/badge/key, actual Jira ticket overlay with top Back, draft persistence and session meta cache, clean Reviewed message/badge; full harness 379/379 passed.

**Amended 2026-12-23 — S2-02:** when the wizard creates a new parent epic, the epic key is recorded in KVS (`qaSubmitEpic:<sha(canvas)>:<sha(page)>:<tool>`) immediately after the epic's metadata is written and before the task loop starts. If a task group create/update then fails mid-loop, that record lets a retry reuse the same epic (when it still exists as an epic in the same project) instead of creating a duplicate; a Jira 429 in the group loop maps to `RATE_LIMITED` with `details.retryAfterSec` instead of `INTERNAL`. The record is retry state only and is deleted after the submit succeeds.

**Amended 2026-12-24 — S2-09/S2-10:** a submit may touch at most 30 ticket groups (one per tool, or one per copy-diff label); more is refused as `VALIDATION_ERROR` before any Jira write, and the bridge timeout for `qaSubmit` is 60 s. Reviewer decisions (`qaDecisions`) are written with a 90-day KVS TTL and drafts (`qaDraft`) with a 30-day TTL, bounding per-page state that has no permanent record value.

**Amended 2026-12-24 — S9-02:** the scan wizard passes the reviewer's stet (`accepted`) count through `qaSubmit`; generated bodies emit the `N further finding(s) accepted (stet) and are not listed.` line and `No kept findings.` when empty, and `qaDescriptionText` mirrors link URL caps (2,000), the copy-diff `near "<target>" ·` locator, the stet line and the empty wording exactly.

**Rejected alternatives:** resolving ticket fields only at submit (fails at Jira with raw errors; the wizard must query and cache createmeta); creating the Jira ticket up front (violates "do not create until reviewed"); keeping immediate Add/Remove writes behind the wizard (two sources of truth and stale Jira writes during triage); a single canvas-wide destination/container (cannot route accessibility and spelling to different projects); losing hand edits or silently regenerating descriptions; blocking submission on attachment upload/failure; keeping a bottom Done or destination sheet in View Ticket.

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/{index,api,screenshot,styles.css}`, `src/shared/qaDescriptionText.js`, `src/webtrigger/actions/{qaCreateMeta,qaDraft,qaSubmit,qaAttach,qaGetTickets,qaWizardPayload}.js`, `src/webtrigger/api.js`, `src/lib/{qaWizard,qaTickets}.js`, `scripts/extension-harness/{run,server}.mjs`; CONTRACTS §3.15/§3.17b–e; SPEC §10.6; `docs/QA-PACK.md` §8; `docs/QA-PACK-WORKING.md`.

### D126 — Guest onboarding: no email link, permanent code entry, matched canvas opening

**Status:** Resolved (2026-12-21)

**Question:** the sponsor's guest-link success screen offered an **Email link** button that did not work, the guest installer had no entry form on a bare URL and auto-submitted a prefilled code, an existing guest had no way to enter a newer code for more canvases, and opening a canvas from the launcher or guest session navigated to the root even when the reviewer was already on another represented page (or redirected away from where they were browsing).

**Resolution:**
- **Remove Email link.** The `mailto:` button was deleted outright; Forge has no outbound mail surface. The success modal keeps **Copy to Clipboard** (link) and **Copy code**, rewrites the instructions to match the real flow (open link → prefilled code → **Connect** → follow the install card), and explains how to give an existing guest another canvas or set of canvases: invite them again with the same name and email and the new canvases, then send only the new guest code (the link is only needed for a fresh install); they enter it in the sidebar's **Guest code** field and their existing bookmarklet/extension updates without reinstalling. The admin guest list repeats this guidance.
- **Installer code entry.** A bare `jiratack-install` URL (no token, no code) returns 200 with a labelled **Guest code** form, focused input, and **Connect** button instead of 404. A link with a supplied malformed `token` still returns 404 with no reflection (C-1). A `?code=…` link opens the same page prefilled, focused and selected, and waits for **Connect** — no auto-submit. The exchange keeps `mode=extension` through the redirect. **Amended 2026-12-21 by D128:** a code-bearing link now exchanges immediately without showing the form; only the bare URL shows the code-entry form. **Amended 2026-12-21 by D130:** the per-origin guest-opened marker is removed; every fresh guest open on an unrepresented page applies root navigation.
- **Permanent Guest code field.** The guest sidebar header replaces the disabled QA-tools hint with a permanent labelled **Guest code** input, hint ("Enter a code from your sponsor. A new code adds or changes your canvases."), **Apply** button and inline status/error. Empty submit is refused in place; a submitted code calls `exchangeGuestCode` with the device's installId, updates the session, config and canvas list, keeps the selected canvas when still permitted (else selects the first), and reports `Guest code applied — N canvas(s) available.` In the extension the new credential is verified and stored by the background through the probe-token-gated bridge message; in the bookmarklet it is stored for that origin, and the server remembers the device's newest invitation (`guestDeviceInvite:<sha256(bindingId)>:<sha256(installId)>`) so older bookmarks follow the new grant. A revoked newer invitation refuses rather than falling back to the older one. **Amended 2026-12-23 — S1-03:** the memory is scoped by the person's `bindingId` as well as the device installId, so another guest using the same browser profile cannot inherit it. Invalid or missing bindingId/installId never resolves a pointer.
- **Canvas opening rule (amends D97).** Selecting a canvas — launcher or guest dropdown — or a guest's first open of a canvas lands on the canvas root (stored `targetUrl`, else first recorded URL) **unless the current page is represented in that canvas** (its target or any recorded page URL); then it stays and loads pins in place. A canvas with no URL stays put. The guest's first open lands on root once per browser origin; re-injection after navigation (`resumed`) and later opens stay put so the reviewer can browse elsewhere freely. Guest `canvasAccess` entries carry optional `targetUrl` and `urls` populated at issuance/exchange via `src/lib/canvasPages.js`; the shared `src/shared/canvasNavigation.js` rule is used by both channels.
- **Verification.** Unit and resolver tests cover the canvas-open rule, enriched guest `canvasAccess`, device latest-invitation mapping, installer bare/prefilled code pages (no auto-submit; invalid token still 404), and guest code UI wiring. Extension harness covers guest sidebar code field/empty error/code update, background persistence of the updated guest credential, guest first-open root navigation, and launcher stay-on-represented-page / open-root-otherwise.

**Rejected alternatives:** keeping a `mailto:` Email link or implementing external email delivery (no Forge mail surface; external service is a separate decision); auto-submitting a prefilled code (guest cannot check it and links with stale codes jump straight to an error); hiding guest code entry in a modal or settings page (the guest needs it where the dead QA hint was); resolving guest canvas nav only on exact target URL equality (wrongly pulls a reviewer off another represented page); redirecting on every injected/resumed page (prevents free browsing).

**Applies to:** `src/custom-ui/dashboard/components/GuestLinkModal.jsx`, `src/ui-kit/admin/index.jsx`, `src/webtrigger/install.js`, `src/webtrigger/actions/{exchangeGuestCode,exchangeToken}.js`, `src/resolvers/actions/admin.js`, `src/lib/{canvasPages,guestCodes}.js`, `src/shared/canvasNavigation.js`, `src/bookmarklet/{index,sidebar,api,styles.css}`, `src/extension/{background,bridge}.js`, `scripts/extension-harness/{server,run}.mjs`; SPEC §5.2, §5.3, §6.5, §6.6, §8.6, §12.3; CONTRACTS §2.1, §3.1, §3.1c, §4.5c, Part 5, Part 12; DECISIONS D29, D46, D97.

### D127 — Guest redirects explain themselves; Update guest code is collapsed

**Status:** Resolved (2026-12-21)

**Question:** after D126 the guest canvas redirect worked, but a bookmarklet navigation silently dropped the JiraTack sidebar (confusing for a first-time guest), and the always-open guest code form with its `JT-XXXX-XXXX` placeholder looked like an unfinished task the guest was expected to complete.

**Resolution:**
- **Collapsed entry.** The guest sidebar shows an **Update guest code** disclosure (caret ▾, collapsed by default) instead of an open field. Clicking it exposes the hint, input, **Apply** and inline status/error and focuses the input; the placeholder is a realistic example (`JT-4F9K-2XQ7`), not X's. It opens automatically only while busy or after an error, and collapses after a successful apply while the confirmation stays visible. The admin/modal guidance now says "open Update guest code in the JiraTack sidebar".
- **No silent sidebar loss.** The Extension redirect keeps its brief notice (`Opening <canvas>. JiraTack will reopen there.`) and the background re-injects the sidebar. The bookmarklet cannot re-open itself after navigation, so before a guest canvas redirect it shows a centred prompt naming the destination and stating that the sidebar closes and must be reopened by clicking the JiraTack bookmark on the new page, with **Stay here** and **Open canvas** buttons (Escape = Stay here). Staying restores/keeps the current sidebar and does not redirect. Launcher bookmarklet behaviour is unchanged.
- **Verification:** extension harness covers the collapsed→expanded field/focus, empty error, successful update collapsing the field, and the guest bookmarklet prompt (message/buttons/Stay here keeps sidebar; Open canvas navigates with `jiratack_canvas`).

**Rejected alternatives:** auto-redirecting from the bookmarklet with only a fleeting notice (the sidebar still disappears with no durable explanation); keeping the code form always visible (looks like unfinished onboarding); opening a new tab for the root (splits the review and still has no sidebar until the bookmarklet is clicked); pretending the bookmarklet can re-inject itself (it cannot run on the next document without the extension).

**Applies to:** `src/bookmarklet/{sidebar,index,styles.css}`, `src/custom-ui/dashboard/components/GuestLinkModal.jsx`, `src/ui-kit/admin/index.jsx`, `scripts/extension-harness/run.mjs`; SPEC §6.6, §8.1, §10.2; DECISIONS D126; TEST_PLAN §5.4b.

### D128 — A code-bearing installer link skips the code-entry interstitial

**Status:** Resolved (2026-12-21)

**Question:** after D126 a `?code=…` installer link rendered a prefilled code form and waited for **Connect**, adding an interstitial click before the guest could install. The code is already in the link; typing/confirming it is only needed for updates from the sidebar.

**Resolution:**
- A `?code=…` link hides the code form (`hidden`), shows **Connecting your invite…**, and immediately calls `exchangeGuestCode` on load, going straight to the existing token/install-card flow (preserving `mode=extension`). If the exchange fails (invalid/expired code, network), the form appears prefilled with the server's message so the guest can correct it and click **Connect**.
- A bare installer URL with no code still shows the empty focused **Guest code** form and does not auto-submit. Malformed `?token=…` remains a 404 (C-1).
- The guest-link success modal no longer tells the sponsor's client to check the code and click Connect; it says the link connects automatically using the code in the link and shows the install options. Updates still use **Update guest code** in the sidebar.
- **Verification:** installer unit tests assert code links auto-submit with hidden form/failure reveal and bare URLs do not auto-submit; `npm test` passes 519 unit + 588 resolver tests.

**Rejected alternatives:** keeping the Connect click on code links (unnecessary friction; users read it as a gate before download); removing the code form entirely for bare URLs (breaks manual code entry/update fallback); exchanging the code server-side on the GET (pairing needs the browser's `installId` from localStorage).

**Applies to:** `src/webtrigger/install.js`, `src/webtrigger/actions/installPage.test.js`, `src/custom-ui/dashboard/components/GuestLinkModal.jsx`; SPEC §6.6, §8.6; CONTRACTS Part 12; DECISIONS D126, D127; TEST_PLAN §5.4b.

### D129 — Guest code entry lives behind a config icon and information popup

**Status:** Resolved (2026-12-21)

**Question:** after D127 the collapsed "Update guest code" disclosure rendered as a full-width bar above the canvas dropdown, still looked like stray chrome, and gave a first-time guest no explanation of what a guest code was or why they might need one.

**Resolution:**
- **Config icon.** The full-width control is gone. A compact 26 px settings (gear) SVG button sits in the guest sidebar's top-right header row beside the close button (`title`/`aria-label` "Guest code and access", `aria-haspopup="dialog"`, `aria-expanded`). The guest header reserves space for both buttons.
- **Information popup.** Clicking the icon toggles a fixed **Guest code & access** popup anchored below it (hidden by default). It explains in plain language: the invite link already gave this browser access to the sponsor's canvases and no code is needed for the session; to add or change canvases later, ask the sponsor for a new guest code and enter it here — JiraTack updates automatically without reinstalling. It contains a labelled **New guest code** input (placeholder `JT-4F9K-2XQ7`), **Apply**, inline status/error, and a close button. Opening focuses the input; Escape/close hides it (closing clears transient status/error); a successful apply leaves the popup open showing `Guest code applied — N canvas(s) available.` An empty submit is refused in place; errors keep the popup open.
- **Copy.** Sponsor guidance in the guest-link modal and admin list now says the guest clicks the settings icon in the JiraTack sidebar and enters the code under **Guest code & access**.
- **Verification:** extension harness asserts the config icon (SVG/label/aria-expanded), popup hidden by default, explanatory text, focus on open, empty-code error, successful update in place with the popup confirmation visible, and background storage of the new credential.

**Rejected alternatives:** keeping a full-width text disclosure (still looks like unfinished onboarding); adding the code field directly to the header (clutters the primary canvas controls and invites accidental entry); a browser `alert`/`confirm` (unstyleable, blocks the page, poor accessibility); hiding the update path in extension options (bookmarklet guests have no options page).

**Applies to:** `src/bookmarklet/{sidebar,index,styles.css}`, `src/custom-ui/dashboard/components/GuestLinkModal.jsx`, `src/ui-kit/admin/index.jsx`, `scripts/extension-harness/run.mjs`; SPEC §6.6, §8.1, §10.2; TEST_PLAN §5.4b; DECISIONS D126, D127.

### D130 — Fresh guest openings always open the canvas root

**Status:** Resolved (2026-12-21)

**Question:** a guest who installed the bookmark/extension while still on the installer page opened JiraTack there and saw the first canvas's pins while the browser stayed on the installer URL. The per-origin `jiratack:guestCanvasOpened:<canvasKey>` marker written on the first open suppressed later root redirects, so reopening the bookmark while still on the wrong page never moved them.

**Resolution:**
- **Delete the opened marker.** `guestCanvasWasOpened`/`markGuestCanvasOpened` and their `localStorage` key are gone. Every non-resumed guest init (fresh bookmarklet click or toolbar open) and every guest canvas selection applies the canvas-open rule: stay only when the current page is represented in that canvas, otherwise open the canvas root. Reopening the bookmark on the installer page therefore redirects (extension automatically with the reopen notice; bookmarklet via the Stay here / Open canvas confirmation prompt from D127).
- **Resumed browsing is unchanged.** Extension re-injection after an ordinary navigation carries `resumed: true` and keeps the current page, so review remains free to browse while the overlay stays open.
- **Regression coverage:** the harness seeds the legacy `jiratack:guestCanvasOpened:<key>` key before a fresh extension guest open and a fresh bookmarklet guest open; both still redirect/prompt and navigate to the canvas root.
- **Verification:** `npm test` passes 519 unit + 588 resolver tests; extension harness passes 394/394.

**Rejected alternatives:** keeping the marker with a short TTL (still strands a guest who stays on the wrong page beyond it); redirect only when there is no saved navigation state (a fresh page has none anyway, and the marker was the cause); removing the bookmarklet confirmation prompt (reintroduces the silent sidebar loss from D127).

**Applies to:** `src/bookmarklet/index.js`, `scripts/extension-harness/run.mjs`; SPEC §6.6; TEST_PLAN §5.4b; DECISIONS D126, D127.

### D131 — Capture composer action reads Create ticket

**Status:** Resolved (2026-12-21)

**Question:** the anchored capture composer (pin and Suggest an edit) labelled its primary action **Add to ticket**, which read like the QA findings triage toggle and did not match the "Create ticket" action users expect when starting a ticket.

**Resolution:** Rename the composer primary action to **Create ticket** for both the pin composer (`data-kind="pin"`) and the text-change composer (`data-kind="text"`). Its behaviour is unchanged: it hands Summary/Description or original/suggested text to the sidebar draft, then the sidebar's **Create ticket** button creates the Jira ticket. Edit-from-sidebar keeps **Save**. QA finding toggles remain **Add to ticket / Remove from ticket** because they stage a finding into the wizard draft.

**Rejected alternatives:** renaming the QA findings toggles too (they are membership toggles, not ticket creation; existing contracts/tests depend on their labels); making the composer actually create the ticket (would skip the sidebar's Jira fields, attachments and validation); keeping "Add to ticket" (confusing next to Create ticket and QA triage).

**Applies to:** `src/bookmarklet/{capturePopover,index}.js`, `scripts/extension-harness/run.mjs`; SPEC §10.4; CONTRACTS §5.2; DECISIONS D36; TEST_PLAN harness `/form` and `/text`.

### D132 — The QA wizard opens with a three-step helper paragraph

**Status:** Resolved (2026-12-21)

**Question:** the per-tool scan wizard opened straight into the Ticket accordion, so a reviewer who had not used it did not know the sequence for defining a ticket, adding findings, reviewing and sending it.

**Resolution:** Every tool's wizard mounts a visible helper paragraph (`[data-qa-wizard-help]`) at the top of the wizard, directly beneath **← Back** and above the **1. Ticket** accordion. It reads: "Create a QA ticket in three steps: 1) fill in the ticket details and choose Continue to scan. 2) Run the scan, then use Add to ticket on the findings you want included — Leave as is keeps the rest out. 3) Open Review ticket to check the description and attachments, then Send to Jira (or Update ticket)." It is styled as a subtle sunken callout and stays visible across Ticket, Scan and Review states. **Amended 2026-12-21:** the opening phrase is "Create a QA ticket in three steps" to distinguish the QA tool's ticket from a pin ticket.

**Rejected alternatives:** a dismissible onboarding modal (hides the steps as soon as it is dismissed); tooltips on individual controls (the sequence is the missing information, not one field); changing accordion titles to sentences (they already carry the step numbers and summaries).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.6; `docs/QA-PACK.md` §8; DECISIONS D125.

### D133 — QA ticket creation is gated on an open canvas

**Status:** Resolved (2026-12-21)

**Question:** opening **Common grammar** (and any QA tool) from the launcher without a canvas selected let the wizard open, showed a project from the session, and only then failed with "Open a canvas first." after ticket-type lookup.

**Resolution:** QA drafts and tickets are keyed by `(canvas, page, tool)`, so an open canvas remains required. The panel now enforces that up front: when `canDecide()` is false it shows a warning notice (**Open a canvas first. QA tickets and decisions are tied to a canvas and page. Close QA tools, choose a canvas in Tickets (or Switch Canvas), then reopen QA tools.**), disables every row's **Scan** button with the same title, and ignores row clicks that would open a wizard. Choosing a canvas clears the notice and re-enables Scan (synced when tickets/projects load and when the panel opens). Scans remain available for inspection, but triage stays disabled until a canvas is open.

**Rejected alternatives:** letting the wizard open and discovering the missing canvas at createmeta time (the screenshot case); making QA drafts canvas-less (breaks the `(canvas, page, tool)` scope and every server contract); hiding the QA panel entirely without explanation.

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.6; DECISIONS D125.

### D134 — Common grammar v2: high-confidence rules with POS context

**Status:** Resolved (2026-12-21)

**Question:** Common grammar had 9 hand-written regex rules with no categories, suggestions or part-of-speech context, so it missed common mistakes and could not support later rule toggles or style checks.

**Resolution:**
- **24 high-confidence rules**, grouped by metadata in `src/shared/qaGrammarRules.js`: spacing/punctuation, repeated words, capitalisation after a sentence, contractions/apostrophes, homophones and confusable words, a/an articles, and word choice/confused set phrases. Existing rule ids and messages remain stable; every issue carries `suggestions` where a correction exists.
- **POS context only where needed.** `compromise` (`compromise/two`, approved in QA-PACK) is loaded for the homophone rules: `their` before a verb (`Their going home` → `They're`), `they're` before a noun phrase (`They're booking process` → `Their`), `there` + -ing (`There going` → `They're`), `its`/`it's`, and `your`/`you're`. The QA-PACK false-positive fixtures are tests: “Their car is red”, “They're booking flights”, “There is a problem”, “It's Monday”, “Your car is red” and “You're welcome” stay clean.
- **False-positive guards:** abbreviations/initials/dotted forms (`Dr.`, `e.g.`, `example.com`) are not flagged as missing spaces or lowercase sentence starts; a/an handles silent-h (`an hour`) and consonant-sound vowels (`a user`, `an user` → `a user`); `do not loose`, `more then`, `to much`, `dont`, `aswell`/`atleast`/`noone` and confused phrases (`for all intensive purposes`, `could care less`, etc.) are covered; punctuation spacing catches spaces before punctuation.
- **Overrides seam.** `lintText(text, { rules })` / `buildFindings(blocks, { rules })` accept per-rule boolean overrides, defaulting to metadata `defaultEnabled`; style rules (write-good set, passive off by default) and the persisted per-canvas toggles remain the next slice.
- **Verification:** qaGrammar unit tests (15) cover the existing rules, all new rule families, the false-positive fixtures, suggestions and rule overrides; `npm test` passes.

**Rejected alternatives:** swallowing the full `write-good` style set now (would mix subjective style with grammar before toggles exist); hand-maintained word lists for their/they're and its/it's (the failure mode the QA-PACK notes call out); flagging every lowercase word after `.` (breaks abbreviations, initials and domains).

**Applies to:** `src/shared/qaGrammarRules.js`, `src/bookmarklet/qaGrammar.js`, `src/bookmarklet/qaGrammar.test.js`, `package.json`, `package-lock.json`; SPEC §10.6; CONTRACTS §10.2; docs/QA-PACK.md §2; docs/QA-PACK-WORKING.md; DECISIONS D125.

### D135 — Common grammar findings use the Accessibility card layout

**Status:** Resolved (2026-12-21)

**Question:** Common grammar still rendered flat rows: long finding messages were squeezed into a narrow text column behind the Add to ticket / Leave as is buttons, with no rule grouping or severity tint, unlike Accessibility.

**Resolution:** The grammar view now supplies the same rich row shape as Accessibility: `wrap: true`; grouped by rule (`group`, `groupKey`, `groupRule`, `groupNoun: 'finding'`) with severity chip (`Warning`), category as meta and the rule description as fix; row text is the finding message and subtext is the full evidence sentence; context carries message, sentence and rule label. Findings therefore render in severity-tinted sticky-header rule boxes (`.jt-rule-group--warning`, `.jt-rule-head`) with outlined wrapped issue cards (`.jt-rule-issues .jt-finding-row--card`) and a full-width action row below the text. `renderGroupHeading` now takes `groupNoun` (default `element`, preserving Accessibility's "elements" wording). `summariseGrammar` reports `N issues across R rules` (prefixed `Selection:` when a selection was scanned). Long sentences wrap in full, no tooltips on wrapped rows and no horizontal overflow.

**Rejected alternatives:** just setting `wrap` on flat rows (still one ungrouped list); copying Accessibility group labels verbatim (grammar rules have human labels/descriptions in the shared metadata); adding Locate on Page (grammar findings carry sentence context, not an element selector yet).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/qaGrammar.js`, `src/shared/qaGrammarRules.js`, `scripts/extension-harness/{server,run}.mjs`; SPEC §10.6; docs/QA-PACK.md §2; DECISIONS D134.

### D136 — Structural dotted-abbreviation guard for punctuation rules

**Status:** Resolved (2026-12-21)

**Question:** Common grammar's missing-space-after-punctuation rule produced false positives on credentials and institution copy (for example `Ulrich Steidl, M.D., Ph.D., Named Director…`, `U.S.News`), because the guard checked only the characters immediately before the dot against a short abbreviation list.

**Resolution:** Added a shared `isAbbreviationDot` helper used by both `missing-space-after-punctuation` and `capitalisation-after-period`. It reconstructs the whole dotted token around the full stop and suppresses the finding when the token is a known abbreviation, an initial (single-letter segment), or a dotted initialism with short segments (`M.D.`, `Ph.D.`, `B.A.`, `U.S.News`, `J.K.`, `e.g.`, `p.m.`, `Dr.`). Real glued sentences (`One.Two`, `Hello.World`) and `!`/`?` cases (`Done!Next`, `Ready?Go`) still flag. This is precision-first: a rare glued credential such as `M.D.Named` is deliberately left quiet rather than reintroducing credential noise.

**Rejected alternatives:** extending the flat abbreviation list (the Ph.D/U.S.News token shape still breaks at the first dot); disabling the rule on pages with degrees (hides real `One.Two` errors and depends on brittle page detection); flagging only lowercase/uppercase transitions (same false-positive family).

**Verification:** `qaGrammar.test.js` adds no-flag cases for `M.D.`, `Ph.D.`, `U.S.`, `U.S.News`, `B.A.`, `M.S.`, `J.K. Rowling`, `e.g. this`, `example.com`, and the Steidl line, plus still-flag cases for `One.Two`, `Done!Next` and `Ready?Go`; the `/grammar` harness fixture contains the credential line and still reports exactly its four real issues. `npm test` passes 528 unit + 588 resolver; grammar fixture harness passes.

**Applies to:** `src/bookmarklet/qaGrammar.js`, `src/bookmarklet/qaGrammar.test.js`, `scripts/extension-harness/server.mjs`; SPEC §10.6; docs/QA-PACK.md §2; DECISIONS D134, D135.

### D137 — Copy diff findings use the Accessibility card layout

**Status:** Resolved (2026-12-21)

**Question:** Copy diff rendered flat rows: each row put the Current/Proposed diff lines in a narrow mid-column beside the row actions, without severity-tinted rule grouping or outlined cards, unlike Accessibility and Common grammar (D135).

**Resolution:** The `copy-diff` view now emits the same rich row shape as Accessibility: `wrap: true`; grouped by diff rule (`group` = `Wording differs` / `Capitalisation only`, `groupKey`, `groupRule`, `groupNoun: 'difference'`), severity chip, rule description as `groupFix`; document section is subtext when a result spans more than one section; context carries message, section and comparison label. Findings therefore render inside severity-tinted sticky-header rule boxes (`.jt-rule-group--warning`, `.jt-rule-head`) with wrapped outlined issue cards (`.jt-rule-issues .jt-finding-row--card`), Current/Proposed diff lines marked word-by-word with their captions, full wrapping and no squeezed text column, and a full-width action row below. The line flex basis is 180 px with wrapping, so narrow panels (the harness measures 374 px cards) stack both lines at full width while wider panels show them side by side; the card never overflows horizontally. The harness `/diff` fixture asserts rule box, sticky header, wrapped card, actions below text, 2 lines readable at >=150 px each, and no overflow.

**Rejected alternatives:** keeping flat rows with only `wrap: true` (still one ungrouped list); always forcing side-by-side lines at narrow width (squeezes both sentences and reintroduces the readability problem); grouping by document section heading (section is not a rule; the two diff rules are what reviewers triage and what the ticket groups).

**Applies to:** `src/bookmarklet/qa.js`, `scripts/extension-harness/{server,run}.mjs`; SPEC §10.6 Copy diff; docs/QA-PACK.md §4; DECISIONS D135, D136.

### D138 — Large assets findings use the Accessibility card layout

**Status:** Resolved (2026-12-21)

**Question:** Large assets still rendered flat rows combining reason and fix into one squeezed line with no rule grouping or severity tint, unlike Accessibility (D115/D135).

**Resolution:** `collectLargeAssetIssues` now emits one finding per `(image, rule)` pair: rule `oversized` (**Oversized image** — file more than twice the rendered width) and `heavy` (**Heavy image file** — bytes/pixel over the format threshold), each carrying `keyParts: [url, rule]` and `evidence` (`filename`, `src`, intrinsic/rendered dimensions, bytes). A file that violates both rules appears in both groups and is triaged independently. The `assets` view mirrors Accessibility: `wrap: true`; grouped by rule (`group`, `groupKey`, `groupRule`, `groupNoun: 'asset'`), Warning chip, category as `groupMeta` (`Dimensions` / `File weight`) and rule description as `groupFix`; card text is the filename, subtext is the reason followed by the named fix, selector is the asset URL (full URL in detail bar/ticket), and context holds message/fix/filename/URL. `summariseLargeAssets` returns `N issue(s) across R rule(s)` (empty cases unchanged: `No images to check`, `No oversized assets`). The findings cap stays per-asset rather than truncating across rule groups. The `/large-assets` harness fixture loads an oversized SVG and a heavy BMP and asserts two rule boxes (sticky headers, labels, counters), wrapped cards, actions below text, no overflow, filename/reason/fix text and the summary.

**Rejected alternatives:** keeping one combined finding per image with a single rule (cannot group two independent problems or hide/accept one without the other); grouping by format (format is not a defect); leaving flat rows with only `wrap: true` (no grouping or severity tint); putting the URL in card text (the filename is what developers grep, per QA-PACK §13).

**Verification:** new `src/bookmarklet/qaLargeAssets.test.js` covers split findings, evidence, key parts and summaries; `npm test` passes; the `/large-assets` harness fixture passes, including the two rule boxes and full-width cards.

**Applies to:** `src/bookmarklet/qaLargeAssets.js`, `src/bookmarklet/qaLargeAssets.test.js`, `src/bookmarklet/qa.js`, `scripts/extension-harness/{server,run}.mjs`; SPEC §10.6; docs/QA-PACK.md §13; DECISIONS D135, D136, D137.

### D139 — Large-asset findings locate their image on the page

**Status:** Resolved (2026-12-21)

**Question:** Large-asset cards showed a filename and URL but offered no way to find the image in the page, unlike Accessibility's **Locate on Page** (D117/D119).

**Resolution:** Scan results now record the scanned `<img>` in `evidence.selector`: a unique `#id` when available, otherwise a full `body > … > img:nth-of-type(n)` path. The card still displays the asset URL as its selector, while **Locate on Page** and card clicks use `evidence.selector` through the shared element preview to outline and scroll to the image, label it with the filename, and auto-hide the dock behind **Show Sidebar** if the dock would cover it. If the saved path goes stale after a page re-render, the locator falls back to the first non-JiraTack `<img>` whose `currentSrc`/`src` matches the asset URL. `LOCATABLE_TOOLS` now covers `accessibility` and `assets`, and `elementPreview.highlight` accepts a resolved `element` for that fallback. The `/large-assets` harness fixture asserts both cards carry **Locate on Page** with accessible names and that both the button and a row click outline the correct image; the unit test asserts the captured id selectors.

**Rejected alternatives:** making the URL itself a locator (not a CSS selector, and duplicates/query changes break it); setting a temporary `data-` attribute on host images (mutates the page and needs cleanup); relying only on URL search (fail if the path points at the exact duplicated element).

**Verification:** `src/bookmarklet/qaLargeAssets.test.js` passes with selector evidence; the `/large-assets` harness fixture passes with the locate layer, label and box geometry matching each image.

**Applies to:** `src/bookmarklet/qaLargeAssets.js`, `src/bookmarklet/qaLargeAssets.test.js`, `src/bookmarklet/qa.js`, `src/bookmarklet/qaElementPreview.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6; docs/QA-PACK.md §13; DECISIONS D117, D138.

### D140 — Every remaining QA tool uses the Accessibility finding-card layout

**Status:** Resolved (2026-12-21)

**Question:** After Accessibility, Common grammar, Copy diff and Large assets moved to grouped rule boxes and outlined wrapped cards, the remaining tools (Network failures, Link checker, Page hygiene, Style guide, Readability, Missing assets and Spelling) still rendered flat squeezed rows with one-line context and inline actions.

**Resolution:** Each remaining `VIEWS` entry now emits the same rich row shape as Accessibility: `wrap: true`, grouped by tool rule (`group`, `groupKey`, `groupRule`, `groupNoun`), severity chip/category/rule explanation (`groupChip`, `groupMeta`, `groupFix`), and full `context`. Findings are sorted into contiguous rule groups in the view (stable within each group) so every group renders as one severity-tinted box with a sticky header. Rule metadata lives with each tool (`NETWORK_RULE_BY_ID`, `LINK_RULE_BY_ID`, `HYGIENE_RULE_BY_ID`, `STYLE_GUIDE_RULE_BY_ID`, `READABILITY_RULE_BY_ID`, `MISSING_ASSET_RULE_BY_ID`, `SPELLING_RULE_BY_ID`). Cards lead with the URL (network, links), filename (missing assets), token label/value (style guide), message (hygiene, readability, spelling) or href, and show reason/worst sentence plus selector where one exists; actions sit on their own row via the shared card CSS. Spelling keeps its number badges, marks, review cursor and **Not a problem** menu; its card context now wraps in full (amending D86), and the detail bar still carries the same full sentence. Headline summaries keep their existing wording. Engine additions are rule/key fields on network, style-guide and missing-asset findings, plus filename on missing-asset findings; the `/all-qa` harness fixture runs all seven tools and asserts rule boxes, sticky headers, expected labels, wrapped cards, own-row actions and no overflow.

**Rejected alternatives:** leaving spelling as the one flat tool (breaks the card system and hides its sentence); forcing one rule box per tool without grouping links/network/hygiene rules (hides the rule grouping Accessibility established); rewriting headline summaries for every tool (not needed for card alignment and would churn product copy); adding Locate on Page to tools that point at text or URLs rather than elements (only accessibility and large assets have element locators).

**Applies to:** `src/bookmarklet/qa.js`, `src/bookmarklet/qaNetwork.js`, `src/bookmarklet/qaLinks.js`, `src/bookmarklet/qaHygiene.js`, `src/bookmarklet/qaStyleGuide.js`, `src/bookmarklet/qaReadability.js`, `src/bookmarklet/qaAssets.js`, `src/bookmarklet/qaSpelling.js`, `scripts/extension-harness/{server,run}.mjs`; SPEC §10.6; docs/QA-PACK.md §§1,3,6,7,12,14,15; DECISIONS D86, D135, D137, D138.

### D141 — QA tool list: Scan label, consistent row status line, workspace-only detail bar

**Status:** Resolved (2026-12-22)

**Question:** The QA tool list had three scanning problems shown in the same screenshot: (1) the finding detail bar persisted at the tool-list level after returning from a tool, leaving a stale finding (#10 Hard to read…) at the bottom of the index; (2) rows wrapped their wizard/count badges beside the primary button only on some rows, producing an inconsistent single- or two-line layout; (3) the row button said **Create ticket** even though it only opens the wizard (ticket fields and scan), so it did not create a ticket.

**Resolution:**
- **Detail bar is workspace-only.** `closeWorkspace()` clears `detailState`/review state and calls `renderDetailBar()` before returning to the index, so **← All tools** always hides the detail bar and clears the page mark/highlight. A readability selected row now shows the bar in its workspace and the bar is hidden after returning to the tool list.
- **One row geometry.** Each row has a left identity column (tool name on top; a `data-qa-status-line` underneath holding the Draft/Reviewed/Submitted badge, finding-count badge and ticket key link, hidden when empty) and a fixed top-right primary action. The title and **Scan/Open ticket** button always align on the first line; status badges no longer wrap unpredictably beside the button, and badges align left under the title. The workspace bar still receives its Run/meta/ticket-link controls when a tool opens.
- **Label is Scan.** The row's primary action reads **Scan** (becomes **Open ticket** once a ticket exists), matching what the click does — opening the ticket form and scan wizard. Titles explain "Open the ticket form and scan this page"; the actual ticket creation remains **Send to Jira** in wizard review. Amendments: D125's per-tool primary button and D133's disabled label now read **Scan**.

**Rejected alternatives:** removing the detail bar entirely (it is the full view inside a workspace, D86); always showing an empty status line (wastes vertical space on untouched rows); keeping **Create ticket** with a tooltip (still misstates the action); making the row button actually create a ticket (would bypass the wizard's ticket form, scan and review, violating D125).

**Verification:** `/all-qa` harness asserts (a) selecting a readability card shows the detail bar and clicking **← All tools** hides it, and (b) every implemented tool row has **Scan**, top-aligned name/button, and left-aligned status line under the name when badges are present. Existing no-canvas, tool-list size, wizard/scan open, submit and reopen harness checks updated to the **Scan** label; full harness passes.

**Amended 2026-12-22 — hide the list row head in workspace.** The row line carries an inline `display:flex`, which outranks the UA `[hidden]` rule, so the list's **Scan** button leaked above the wizard helper in the tool workspace. `showRowHead()` now sets both `hidden` and inline `display:none` in workspace and restores `display:flex` on **← All tools**; the workspace test asserts the row head is hidden and the list **Scan** button is not visible while the workspace is open, then visible again after back.

**Applies to:** `src/bookmarklet/qa.js`, `scripts/extension-harness/run.mjs`; SPEC §10.6; docs/QA-PACK.md §8; DECISIONS D82, D86, D125, D133, D140.

### D142 — Remove the unbuilt Status automation placeholder from the QA tool list

**Status:** Resolved (2026-12-22)

**Question:** The QA tool list showed **Status automation** with no Scan button or runner. It was roadmap placeholder #10 (status-change subtask automation), not a page scan, and its presence made the list look like it had an unavailable tool.

**Resolution:** Remove `{ id: 'status', name: 'Status automation' }` from `QA_TOOLS`; the panel now lists the eleven implemented tools alphabetically and the footer counts from `QA_TOOLS.length` (`N of 11 tools run`). Status automation remains a roadmap item in `docs/QA-PACK.md` §10 until built, but is not rendered in the panel. SPEC §10.6 updated from all twelve (including the unbuilt one) to all eleven implemented tools.

**Rejected alternatives:** keeping a disabled placeholder row (the complaint); removing the roadmap documentation (the design still exists); hiding it with CSS (still counted in QA_TOOLS and footer totals).

**Verification:** QA unit tests pass; extension harness confirms the dock renders and existing tool counts/labels still pass with eleven rows.

**Applies to:** `src/bookmarklet/qa.js`; SPEC §10.6; docs/QA-PACK.md status header; DECISIONS D51, D82.

### D143 — Locate toggles, readable outlines, post-scroll covered check and explained auto-hide

**Status:** Resolved (2026-12-22)

**Question:** Three problems in one sequence: clicking **Locate on Page** had no way to un-highlight and the filled box made small text nearly unreadable; and locating the next finding hid the whole sidebar, which read as a crash. The covered check in `qaElementPreview.highlight()` ran synchronously right after `scrollIntoView()`, so a below-the-fold element was measured at its pre-scroll rect (outside the viewport), computed 0% visible, and was called "covered by the dock" — even though the reserved page layout puts ordinary content beside the panel.

**Resolution:**
- **Measured after the scroll settles.** `highlight()` no longer computes `covered` synchronously. It runs a settled check (two stable rAF frames or a timeout) and computes coverage only for an element actually intersecting the viewport, using the panel zone (`innerWidth − panelWidth`). Offscreen is "needs scroll / could not scroll", never covered. Below-fold locates keep the sidebar open; only a genuinely too-wide/unshiftable element (e.g. hand-widened panel) auto-hides.
- **Pressed toggle.** `locatedState` tracks the active row; **Locate on Page** keeps its label and gains `aria-pressed` plus `jt-row-btn--on`, a second click on the same row (button or card) clears the outline, and clicking another row moves it. The highlight state resets on back, re-run or destroy.
- **Esc staging.** With no review queue active, the first Esc clears the highlight and the second closes the detail bar; the detail bar's **×** clears both. A document-level handler covers clicks that leave focus outside the panel; inputs/contenteditable are ignored.
- **Readable highlight.** `qaElementPreview` draws each box 2px outside the element with transparent background (no text fill), updates existing boxes in place on scroll instead of recreating them (the pulse no longer restarts on every scroll tick), and places the label with an 8px gap above or below the element, clamped on screen.
- **Explained auto-hide.** `enterPeek({ reason: 'locate', label })` shows a top-centre `role="status"` toast (`Sidebar hidden so <label> fits beside it — use Show Sidebar to bring it back.`, auto-dismiss 5s, removed on restore) alongside the bottom-right **Show Sidebar** button; the restore button is asserted visible and in-viewport while peeked and restores the same workspace. Manual **Hide Sidebar** still shows no toast.
- **Harness:** `/strict` now reproduces the real below-fold locate (panel stays flex, no toast), verifies the pressed toggle off, Esc-first highlight / Esc-second detail bar, the genuine too-wide covered case (toast role/text, visible restore, restored panel, toast removed), and the existing manual Hide/Show Sidebar layout release.

**Rejected alternatives:** removing auto-hide entirely (the genuine too-wide/hand-widened case still needs the full viewport); keeping synchronous coverage and only adding a toast (hides the dock on every below-fold locate); toast as the primary fix (the panel should not have hidden); native title/tooltip for the label (invisible).

**Applies to:** `src/bookmarklet/qaElementPreview.js`, `src/bookmarklet/qa.js`, `src/bookmarklet/styles.css`, `scripts/extension-harness/run.mjs`; SPEC §10.6; docs/QA-PACK.md §8/§13; DECISIONS D86, D117, D139.

### D144 — QA pack access is assigned per user by Jira admins

**Status:** Resolved (2026-12-23)

**Question:** D49/D51 made QA tools available to every user on a QA-enabled site when each person turned on a browser preference. That left no way for an admin to say who in the organisation may use the pack, risking a broad rollout and shared QA configuration edited by anyone with a seat.

**Resolution:**
- **Site switch plus explicit allowlist.** `qaPackEnabled` stays the installation master switch (the edition stand-in). `installationConfig.qaAllowedUsers` is an admin-maintained list of `{ accountId, displayName }` (identity is `accountId`, label is for display). It defaults to `[]`; enabling the site with an empty list grants nobody. Sanitised on write (valid account id shape, dedupe, max 200 entries) and deliberately not part of `configVersion`.
- **Effective access.** `qaAvailable` is true only when the site switch is on **and** the signed-in account id is on the list. Guests always get `false`. Allocated users see the QA panel in the extension by default; the per-browser checkbox only hides it when explicitly turned off (`jiratackQaTools === false`).
- **Admin allocation page.** The JiraTack admin page (Jira admins only) shows the allowed users with **Remove**, a Jira user search (**searchQaUsers**, admin-only resolver) with **Add**, and the site switch. Admins must add themselves too — there is no implicit admin grant.
- **Enforcement everywhere.** `exchangeToken` user/login/canvas branches and `generateCanvasToken` mint the account-specific claim; `dashboardAggregate` computes it per account and invalidates a cached summary when the effective answer changes; `requireQaOrAdmin` allows Jira admins or allocated seat holders; every QA webtrigger action (including `getStyleGuide`) re-checks the current allowlist at dispatch, so a removed user's existing session is refused with `UPGRADE_REQUIRED` on the next call (config cache ≤30 s). Visibility catches up on the next session exchange or dashboard refresh.
- **Pricing unchanged.** QA remains a site edition under D50, not per-user billing; this decision only controls which users on the enabled site receive it. Reverses D49 resolution 3–4 and D51's "no per-user admin grant" for QA access; amends D89/D91 shared-QA-config permissions accordingly.

**Rejected alternatives:** granting automatically to everyone on the site (the problem being fixed); implicit access for Jira admins (the admin should appear in the same explicit list, one click to add self); a per-user billing seat (D50 pricing stays an edition); client-only hiding (the server must refuse QA writes and reads).

**Applies to:** SPEC §8.1, §10.6; CONTRACTS §1.1, §3.1, §3.1b, §3.12–3.18, §4.9, §5.1b; docs/QA-PACK.md; `src/lib/qaAccess.js`, `src/lib/config.js`, `src/resolvers/index.js`, `src/resolvers/actions/{admin,dashboard}.js`, `src/webtrigger/actions/exchangeToken.js`, `src/webtrigger/api.js`, `src/ui-kit/admin/index.jsx`, `src/extension/{background,connect,options}.js`, `src/extension/options.html`; TEST_PLAN §3.12b, §5.4b.

## How to update this file

When a decision is resolved:

1. Move it under `## Resolved` (keep its ID).
2. Change `**Status:** Open` to `**Status:** Resolved (YYYY-MM-DD)`.
3. Add `**Resolution:**` stating the chosen option.
4. Add `**Rejected alternatives:**`.
5. Commit as: `docs: resolve decision D<N>`.
6. Update the downstream document(s) in a separate commit.

When a new decision is identified:

1. Add it under the appropriate `## Open — blocking Sprint N` section.
2. Assign the next unused ID.
3. Commit as: `docs: add decision D<N>`.
