# ARCHITECTURE.md — v2.1

**Audience:** OpenCode, first read. Context document; precedes `CONTRACTS.md`.
**Status:** Current. Describes shipped code only.
**Verified against:** development deploy **5.340.0** (`docs/BASELINE.md`), SDK `cef032aa2d6a`.
**Supersedes:** ARCHITECTURE.md v2.0 and v1.x (four custom fields, description marker, two web triggers).

Decisions referenced here are authoritative in `DECISIONS.md`. Wire-level shapes are authoritative in `CONTRACTS.md`.

---

## 1. System overview

```text
┌────────────────────────────────────────────────────────────────────────┐
│  FORGE APP (single deployable, nodejs24.x)                             │
│                                                                        │
│  Surfaces                                                              │
│    jira:globalPage            → Canvas dashboard (Custom UI)           │
│    jira:issuePanel (Epic)     → Epic panel (UI Kit)                    │
│    jira:issuePanel (any)      → Issue panel (UI Kit)                   │
│    jira:projectSettingsPage   → Project configuration (UI Kit)         │
│    jira:adminPage             → Installation configuration (UI Kit)    │
│  Module                                                                │
│    jira:entityProperty        → pin.canvasId indexed as `jiratackCanvas`│
│                                                                        │
│  Functions                                                             │
│    resolver                   → 49 in-Jira resolvers                  │
│    webtrigger-api             → POST /api, 33 client actions          │
│    webtrigger-sdk             → GET  /, minified SDK bundle            │
│    webtrigger-install         → GET  /?code=…, guest installer (HTML)   │
│                                                                        │
│  Storage (@forge/kvs)                                                  │
│    installationConfig                                                  │
│    canvasTokens:<token>       canvas and guest records                 │
│    userTokens:<token>         personal-token records                   │
│    jiratack_licensed_users:<accountId>                                 │
│    screenshot:<uploadId>[:NNN]  15-minute TTL                          │
│  Secret store (kvs.getSecret/setSecret)                                │
│    sessionSigningSecret, bindingSecret                                 │
└────────────────────────────────────────────────────────────────────────┘
                    ▲                              ▲
                    │ HTTPS, Bearer <sessionJwt>   │ GET installer page
                    │                              │
┌───────────────────────────────┐      ┌───────────────────────────────┐
│  BOOKMARKLET SDK              │      │  GUEST (no Jira session)      │
│  runs in the target page      │      │  opens install URL, drags     │
│  • overlay, pins, sidebar     │      │  bookmarklet, then behaves    │
│  • auth, capture, form, edit  │      │  as the SDK in guest scope    │
│  • console + screenshot       │      └───────────────────────────────┘
└───────────────────────────────┘
                    ▲
                    │ user clicks bookmarklet
┌────────────────────────────────────────────────────────────────────────┐
│  TARGET WEB PAGE (any site; host CSP applies — §11)                    │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. The single core principle

**Jira tickets are the pin store.** Every pin is a ticket: create a pin = create issue, query pins = search + property filter, update = update issue, retire = filter.

Two artefacts carry the data:

- **`com.jiratack.metadata`** (issue property) — canvas, URL, position, selector, guest identity, and the screenshot supersession counter. Machine-readable truth (D18, D33).

- **`jiratack` label** (plus `jiratack-guest`) — the query index. Every read is `labels = "jiratack"` followed by an in-memory property match.

The description is human-readable only: a bold header, the user body, an optional console block, and a page link. There is no marker and no second copy of the data.

There are no Jira custom fields. Nothing is provisioned at install time; the app writes one property and two labels per ticket.

---

## 3. Client channels

All three run the same SDK; only the embedded token and `canvasId` differ.

| Channel | Resolver | TTL | `canvasId` | Behaviour |
| --- | --- | --- | --- | --- |
| Canvas bookmarklet | `generateCanvasToken` | 30 d | canvas key | Bound to one canvas |
| Personal bookmarklet | `generateUserToken` | 90 d | `universal` | Launcher: pick a canvas, optionally create one |
| Guest link | `generateGuestToken` | 90 d | first permitted key | Dropdown limited to `canvasAccess` (`permittedCanvasKeys`) |

The personal channel is not a scope. It mints `create` or `view` — whichever the user's seat allows — and the SDK branches on `canvasId === 'universal'`. The guest channel is a scope (`guest_create`) *and* a claim set (`issuer`, `permittedCanvasKeys`, `canvasAccess`, `isAdmin: false`). A guest `canvasId` is never the literal `guest`; the client picks a real key.

`universal` also appears as a *scope* string in some web-trigger allowlists and SDK checks. No generator ever mints it; treat it as vestigial and remove it during the next cleanup pass.

---

## 4. Token classes and enforcement points

| Class | Issued where | Gate | Enforced where |
| --- | --- | --- | --- |
| Canvas token — create | `generateCanvasToken` | Seat + canvas browse access | KVS record, then JWT scope |
| Canvas token — view | `generateCanvasToken` | Canvas browse access | JWT scope |
| Personal token | `generateUserToken` | Seat (else downgraded to `view`) | JWT scope |
| Guest token | `generateGuestToken` | Seat + 1–50 canvas keys | JWT scope, `permittedCanvasKeys`, `permittedProjects` |
| Session JWT | `exchangeToken` | Record valid + installation licensed | Every call (8 h) |

Web triggers never call `userAccess` and never call `api.asUser()` — they have no user identity. That single fact drives the whole token design: the authoritative permission check happens once, at issuance, in resolver context, and the result travels in the JWT.

---

## 5. Data flow — pin creation

```text
User clicks the bookmarklet on a target page
  → bootstrap injects <sdkUrl>?v=<sdkVersion>
  → __jiratackInit({ token, apiUrl, sdkUrl, canvasId, canvasName, sdkVersion })
  → no cached JWT? → exchangeToken
  → JWT carries scope, permittedProjects, isAdmin
  → getPinsForCanvasAndUrl({ canvasId, url, all: true })
      server: labels="jiratack", properties=[com.jiratack.metadata]
      filter: canvas, permittedProjects, status rule (D38)
  → client filters by URL with the selected match mode (smart | exact | path)
  → render overlay
User activates pin mode and clicks an element
  → compute selector + position
  → snapshot console buffer
  → html2canvas → 800 px webp crop (in memory)
User submits the form
  → beginScreenshotUpload → uploadScreenshotChunk × N
  → createIssue({ …, screenshotUploadId })
      validate scope/claims, canvas access, project access, project enabled, http(s) URL
      POST /rest/api/3/issue
      PUT  /rest/api/3/issue/{key}/properties/com.jiratack.metadata   (retry once)
      assemble chunks → POST attachments → delete upload
  → optimistic pin + single canvas re-fetch to hydrate the real record
```

Failure ordering is deliberate:

- A failed metadata write does **not** delete the ticket; it returns `warning: "metadata-not-stored"` and the UI says the pin could not be saved.

- A failed attachment or an expired upload does **not** fail creation.

- A failed screenshot capture does **not** block the form.

---

## 6. Data flow — guest review

```text
Seat holder, in the dashboard
  → generateGuestToken({ permittedCanvasKeys })
  → server: seat check, 1–50 canvases, permittedProjects from the ISSUER's access
  → returns installerUrl = <install>?code=<guestCode> (bare <install> opens the code form)
Guest receives the link and code
  → install page prefills the code; guest clicks Connect → exchangeGuestCode → token flow
  → install page renders a draggable bookmarklet / extension enrollment (public HTML, no Jira session)
  → exchangeToken → JWT scope=guest_create, issuer, permittedCanvasKeys, canvasAccess, isAdmin=false
  → canvasAccess entries carry optional targetUrl/urls; first open lands on the canvas root
    unless already on a represented page (D126)
  → SDK shows a Guest code field and a canvas dropdown limited to canvasAccess, sending the key
  → getPinsForCanvasAndUrl → pins filtered by permittedProjects and canvas
  → an existing guest can enter a newer code in the sidebar; exchangeGuestCode updates
    their session/config and the device's latest-invitation pointer (D126)
Guest creates a ticket
  → the invitation already supplies the named guest identity and licensed
    assignee default; the form requires a licensed assignee (guests never name themselves)
  → labels: ["jiratack", "jiratack-guest"]
  → description header: [JiraTack Guest: <invited name>]
  → metadata.guest: { name, email } + bindingId/pairingId links
  → server sets reporter = claims.sub (the issuing sponsor), retrying without
    reporter on a 400/422 with warning "reporter-not-set" (P-03, D29)
```

**The delegation is real and recorded.** A guest link carries the issuer's browse access for the chosen canvases. A seat holder can expose projects they can see to someone with no Jira account. Canvas scoping plus the 90-day link expiry bound it; D19 records the trade-off rather than leaving it implicit (D43 amended D26's 72 h).

---

## 7. Data flow — personal launcher

```text
Licensed user clicks their personal bookmarklet
  → exchangeToken → scope create (or view)
  → canvasId === 'universal' → SDK enters launcher mode
  → listCanvasesForUser (excluded for guest scope)
  → auto-select if exactly one canvas contains the current URL
  → otherwise show the canvas list; "Create canvas" when scope is not view
  → selecting a canvas stays on any represented page, else navigates to its root
    (targetUrl, else first URL) with jiratack_canvas=<key>; the extension re-injects
    on that canvas (D97, D126)
```

`createCanvas` is admin-only on both paths (resolver `requireAdmin`, web trigger `requireAdminClaims`). The launcher showing a button is a convenience; the claim is the control (D21).

---

## 8. Runtime environment

- **Node.js 24.x** — Forge-supported active LTS. Not 18 (EOL), not 22 (maintenance LTS).

- **JavaScript only** — no TypeScript, no Python.

- Forge functions use static `import` at file top; no dynamic `import()`.

- UI Kit for the four panel/config surfaces; Custom UI (React + Vite) for the dashboard only.

- The SDK is a Vite build, embedded as a string in `src/lib/sdk-bundle.js` by `scripts/embed-sdk.js`, and served by the SDK web trigger.

- `npm run build` regenerates the bundle and `src/lib/version.js` (`SDK_VERSION` = first 12 hex of the bundle hash, D13). Bookmarks embed the version at generation time, so an SDK change means re-dragging the bookmarklet.

---

## 9. Authorization boundaries

Two enforcement mechanisms, because two execution contexts exist.

| Context | Can it know the user? | Mechanism |
| --- | --- | --- |
| Resolver (`jira:*` module) | Yes — `context.userAccess`, `asUser()` | `requireAdmin(context)` per operation |
| Web trigger | No | `requireAdminClaims(claims)` on the `isAdmin` claim |

Admin-only: installation and project configuration, token listing and revocation, canvas delete/archive, canvas create.

Seat-only (any user holding a JiraTack seat): canvas, personal, and guest token minting; dashboard aggregation; panel reads.

The dashboard and panels are open to every logged-in site user by design — they are read surfaces scoped by Jira's own permissions via `asUser()`. Page-level `access` scopes therefore cannot be the control, which is why every privileged resolver re-checks (D19).

Admin status is resolved at issuance and frozen in the token. A demotion takes effect at the next issuance or session expiry (≤8 h), the same window as token revocation (D11).

---

## 10. Storage inventory

| Key | Contents | TTL |
| --- | --- | --- |
| `installationConfig` | `viewPermissionMode`, `projects`, `deletedCanvasKeys`, `canvasTicketProject`, `chromeStoreUrl`, `firefoxXpiUrl`, `qaPackEnabled`, `qaAllowedUsers`, `qaInstalledLanguages`, `configVersion`, `updatedAt`, `schemaVersion` | none |
| `canvas:<key>` | Canvas registry record: `key`, current `name`/`names`, `folder`, `targetUrl`, `createdAt`, `createdBy`, `archived`, optional `styleGuideId`, `qaIgnore`, dashboard card `thumbnail` preview and note | none |
| `canvasAux:<hash>` | Per-canvas field pre-fill values `{ fieldId, fieldName, value }` | none |
| `canvasFolders` | Folder registry names | none |
| `canvasRegistryStamp`, `canvasRegistryCache`, `canvasPreviewCache` | Launcher/dashboard snapshots and preview map (`at` checked on read) | 60 min (preview) |
| `canvasTokens:<token>` | Canvas records (`canvasKey`, `canvasName` label, `userId`, `scope`, `isAdmin`, `permittedProjectsJson`, `permittedCanvasKeysJson`, `expiresAt`) and guest invite records (`issuer`, guest name/email, `permittedCanvasKeys`, `canvasAccess`, `linkExpiresAt`, `bindingId`, state/revocation) | 30 d (canvas) / none (invite; link expiry is the field) |
| `userTokens:<token>` | `userId`, `scope`, `isAdmin`, `permittedProjectsJson`, `permittedCanvasKeysJson`, `expiresAt` | 90 d |
| `bindings:<bindingId>` | Named reviewer binding: email identity, issuer, canvases, state, counts/timestamps, `pairingId` | none |
| `pairings:<pairingId>`, `pairingIndex:<inviteRef>:*` | Browser-profile pairing: `installId`, `userAgent`, state, seen timestamps | none (until revoked) |
| `guestCodeHashes:<sha256>` | `inviteToken`, `installationId`, `expiresAt` — hash of a typed guest code (D46) | 90 d |
| `guestDeviceInvite:<sha256(bindingId)>:<sha256(installId)>` | `{ inviteToken, updatedAt }` — newest invitation a device redeemed (D126/S1-03) | none |
| `extensionLoginCodes:<code>` | One-time extension sign-in code: `accountId`, `installationId`, `isAdmin`, `permittedProjectsJson`, `scope`, `issuedAt`, `expiresAt` (D46) | 2 min (120 s, D108) |
| `meterActive:<user\|guest>:<id>` | `{ kind, id, lastSeenAt }` — usage meter, one row per active identity (D47, D48) | 1 h |
| `jiratack_licensed_users:<accountId>` | `true` — written whenever a seat holder uses a resolver | none |
| Forge secret store (`kvs.getSecret`/`setSecret`): `sessionSigningSecret`, `bindingSecret` | Server secrets; never sent to clients | none |
| `qaDecisions:<hashes>` | Per-reviewer Keep/Stet decisions (`{ state, reason, by, at }`) for canvas+page+tool | 90 d |
| `qaDraft:<hashes>`, `qaWizard:<hashes>` | Per-reviewer scan-wizard drafts (30 d) and submitted ticket records; `qaWork`, `qaWorkItem`, `qaEpic`, `qaSubmitEpic` bookkeeping | 30 d (draft); none (submitted) |
| `qaCanvas:<hash>`, `qaDictionary:words`, `qaStyleGuides`, `qaGloss:<id>:*`, `qaGloss:index` | Shared canvas QA settings, Custom Terms, style guides and glossaries | none |
| `canvasSummary:<account>`, `dashboardMeterCache`, `dashboardCreateProjects:<account>:<configVersion>`, `epicCanvasTotals:<account>`, `jiraBaseUrlCache` | Derived dashboard/panel caches with read-time freshness checks (D108/D109) | 5 min–24 h |
| `pinDedupe:<hash>`, `uploadQuota:<identity>:<bucket>`, `guestCodeMisses:<hour>` | Duplicate-create claims, upload rate buckets, guest-code miss counter | 1 h / 60 s / 2 h |
| `screenshot:<uploadId>` + `:NNN` | Upload manifest and base64 chunks | 15 min |
| lock keys (`canvasRecord:`, `canvasName:`, `pinMeta:`, `qaEpicIndex:`, `canvasPreviewCacheLock`, `canvasFoldersLock`, `qaStyleGuidesLock`, `qaGlossaryIndexLock`, `qaCanvasConfig:`, `extensionLoginCode:`, `qaToggleFinding:`, `binding:`, `jiratackLock:*`, etc.) | `{ token, expiresAt }` leases (D106) | lease length |

Notes:

- KVS values are capped at 240 KiB; a web-trigger body is community-measured at ~5 MiB and undocumented. That combination is why screenshots are chunked (D20).
- **A TTL is a requested residency, not a guarantee.** Forge removes expired data asynchronously (deletion may lag by up to 48 hours, and a read may still return an expired value), so every short-lived credential carries its own expiry field (`expiresAt`, or `linkExpiresAt` on guest invites) and is checked on read rather than relying on the key disappearing (D108). Short-lived non-credential rows — screenshot chunks, quota buckets, lock keys and the caches listed above — rely on the TTL or their own freshness field; access to them is owner-, id- or server-gated.
- The detailed wire inventory, including QA/Custom Terms and lock names, lives in CONTRACTS Part 5 and §12.3. See `docs/PRIVACY.md` for the customer-facing description of stored personal data.
- Display scans surface truncation rather than implying completeness: `dashboardAggregate` returns `truncated`, `canvasTickets` folds the site-scan cap into `truncated`, `issuePanelData` returns `relatedTicketsTruncated`, and `epicPanelData` paginates its epic queries and warns when either (or the totals scan) hits the 2,000-ticket cap (S3-06).
- `installationConfig` reads throw on failure rather than returning defaults; writes go through `mutateInstallationConfig` (read and write in one window, 3 attempts). `kvs.transact()` is available for true compare-and-set; adopting it is follow-up work.

- There is no pin storage, no URL index, and no per-canvas table. Everything derives from Jira search.

---

## 11. Delivery constraints of the shipped client

The bookmarklet loads the SDK as `<script src="{sdkUrl}?v=…">`. That request is governed by the **host page's** `script-src`, and the browser is the arbiter — nothing the app does can override it.

CSP decides **two** questions, and they have different answers (D22 amendment, D31). Re-measured 2026-11-02 in Chromium by navigating to a `javascript:` URL on each site:

| Site | CSP shape | Bookmarklet runs? | External SDK |
| --- | --- | --- | --- |
| github.com | `script-src <assets> 'sha256-…'` | **No** — violation logged | n/a |
| developer.mozilla.org | `script-src-elem 'self' …` | **No** | n/a |
| mail.google.com, outlook.office.com, app.asana.com, linkedin.com, x.com, stripe.com, paypal.com, wellsfargo.com, discord.com, linear.app, airbnb.com | nonce and/or hash, no effective `'unsafe-inline'` | **No** | n/a |
| montefioreeinstein.org | `script-src 'self' 'unsafe-inline' 'unsafe-eval' …` | **Yes** | Blocked → inlined fallback |
| en.wikipedia.org | `'unsafe-inline'` + `default-src` allowlist | **Yes** | Blocked, and `fetch` blocked too → no code channel |
| apple.com, bankofamerica.com, youtube.com, asana.com, hubspot.com | allowlist, `fetch` permitted | **Yes** | Blocked → inlined fallback |
| example.com, shopify.com, login.salesforce.com, theguardian.com, w3.org | none, or `https:`/`frame-ancestors` only | **Yes** | Loads |

Consequences for this architecture:

- **Two-stage delivery (D31).** The bootstrap tries the external script, then fetches the bundle and injects it as an inline `<script>`. The inline step needs only `'unsafe-inline'`, which the bookmarklet itself already needed, and no `'unsafe-eval'`, so it adds no new requirement and keeps `eval` out of the product. The SDK endpoint returns `Access-Control-Allow-Origin: *` for that fetch.

- **Screenshots and the overlay are unaffected** by the fallback: the code runs in the page's own context. No popup window, no iframe.

- **Failure is explained in-page** and names the step: download refused, inline refused, loaded-without-init, or timeout.

- **Inlining the whole SDK in the bookmarklet does not help** — the bundle is 290 KB at this build; Firefox caps bookmark URLs around 64 KB and refuses `javascript:` URLs under CSP outright.

- **An iframe fallback does not help** — the web trigger sends `X-Frame-Options: deny`, strict sites block the frame with `frame-src`, and `srcdoc` inherits the parent policy.

- **Where the bookmarklet itself is refused, the extension works** — its isolated world is not subject to the page's `script-src`; the built extension lives in `src/extension` and `dist/extension-*` (D22, D32, D39, `docs/EXTENSION.md`).

Any change to the delivery mechanism must preserve the property that the SDK talks to the web trigger with a JWT and never to Jira directly.

---

## 12. Known constraints

1. **Console capture begins at activation, not page load.** Documented in the sidebar. Accepted.

2. **`html2canvas` fails on some pages** (CORS, tainted canvas, very large documents). The form warns and proceeds without an image. Accepted.

3. **`asUser()` is unavailable in web triggers.** All web-trigger Jira calls run as the app; identity comes from JWT claims. This is why reporter, permissions, and admin rights are all resolved at issuance.

4. **Tickets without `com.jiratack.metadata` are invisible.** There is no backfill and no recovery path (D18). Pre-existing tickets created before the property existed simply do not appear.

5. **The `jiratackCanvas` alias is not retroactive.** Property indexing applies from deployment forward; the app therefore treats in-memory filtering as the primary path and the alias as an optimisation.

6. **Search is capped.** Overlay and panel queries scan up to 2,000 issues; `getPinsForCanvasAndUrl` reports `truncated` when the cap is hit. A canvas larger than the cap will render partially, and must say so rather than imply completeness.

7. **Revocation and admin status are eventual.** Both are bounded by the 8-hour session lifetime (D11, D21).

8. **Guest links delegate the issuer's access.** Bounded by canvas scope and the 90-day invite-link expiry (D43, amended from D26's 72 h); recorded in D19.

9. **Sites whose CSP requires a nonce or hash cannot run the bookmarklet at all.** §11. The `javascript:` URL itself is refused, so there is no code to explain it; the extension channel (D22) is the only path. Where the bookmarklet *does* run but the external script is refused, the loader inlines the bundle (D31). A locked `connect-src` defeats that too.

10. **Page identity is inferred, so it can be wrong.** Pins store the URL as captured and identity is derived at read time; the reviewer can switch between Smart, Exact and Whole page when the inference misleads (D23). The heuristic still has edge cases in both directions.

---

## 13. What is not in scope

- No Java or Python.

- No external proxy or CDN.

- No second deployable, no Forge Containers.

- No `external.fetch.backend` egress (removed, D16).

- No persistent client state beyond `sessionStorage` (JWT, layout mode, navigation state).

- No `asUser()` in web triggers.

- No pin scheduler of any kind; visibility is the per-project status rule applied in `getPins` (D38).

- No `doneAt` field (`statusCategoryChangedDate` is authoritative).

- No Jira custom fields, provisioning, mapping audit, description marker, or recovery (D18).

- No separate server or external proxy; the browser extension is an optional client channel, not a second deployable.

---

**End of ARCHITECTURE.md v2.1.**
