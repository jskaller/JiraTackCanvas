# SPEC.md — v3.2

**Status:** Current. Behaviour of shipped code only.
**Verified against:** development deploy **5.340.0** (`docs/BASELINE.md`), SDK `cef032aa2d6a`; supersedes the 2026-10-30 v3.1 snapshot.
**Supersedes:** SPEC.md v2.3 in full; v3.1 added D23 (page identity and match modes); v3.2 re-verifies the shipped tree after the QA wizard, extension, QA access allowlist and code-review remediation batches.

**Precedence.** `CONTRACTS.md` wins on wire-level details (shapes, signatures, error codes, manifest, `package.json`). `DECISIONS.md` wins on any question, open or closed. This document wins on product behaviour.

**Scope.** This document describes the Forge app, the bookmarklet SDK, and the browser extension as built. The extension (D22, D32, D39) is a CSP-resilient companion channel: the SDK runs in the page's MAIN world injected by the extension's background, with an isolated-world bridge for the extension APIs. Enrollment and update behaviour is described in §2.4 and D39.

**Version history.**

| Version | Date | Change |
| --- | --- | --- |
| v3.2 | 2026-12-24 | Verified against app 5.340.0: QA per-user allowlist (D144), QA scan wizard ticket flow (D125), browser extension channel (D32/D39/D40), live `createIssue` project check (S2-03), QA submit epic retry (S2-02), seed identity by key (S9-01); removed absent `qaRaiseGroup` and old retirement-cache wording; synced installation config example. |
| v3.1 | 2026-10-30 | Page identity: three-step normaliser with a keep-list, canonical URL storage, reviewer-side Smart/Exact/Whole-page match modes (D23). |
| v3.0 | 2026-10-30 | Rewritten against shipped code. Issue-property metadata (D18), per-operation authorisation (D19), chunked screenshot upload and URL allowlist (D20), issuance-bound admin claim (D21), guest links, personal bookmarklet, dual layout modes (D17), real action and error inventories. Removed: custom fields, field provisioning, mapping audit, description marker, recovery, build order, phase test plans, open decisions. |
| v2.3 | 2026-10-23 | Two-scope token model (`create` / `view`), custom-field pin index. |
| v2.2, v1.1 | — | Superseded. |

---

## 1. Product overview

JiraTack is a single-part product: an Atlassian Forge app, Marketplace listed, installed once by a Jira admin. It has no external proxy and no public-facing infrastructure beyond its own web triggers.

**What it does:**

- Lets QA and content teams drop visual pins on a web page and turn them into Jira tickets in one action.

- Uses a `javascript:` bookmarklet as the on-page client. Bookmarklets are generated inside Jira and dragged to the bookmarks bar once.

- Stores every pin as a Jira ticket. Machine-readable pin data lives in the Jira issue property `com.jiratack.metadata`; the `jiratack` label is the query index. There is no separate pin store.

- Exposes five in-Jira surfaces — a **canvas dashboard**, an **epic panel**, an **issue panel**, an **admin page**, and a **project settings page** — so the whole team can browse reviews without installing anything.

- Offers three client channels from the same SDK:

  | Channel | Minted by | Bound to | Lifetime |
  | --- | --- | --- | --- |
  | Canvas bookmarklet | `generateCanvasToken` | One canvas | 30 days |
  | Personal bookmarklet | `generateUserToken` | The issuing user, launcher picks a canvas | 90 days |
  | Guest link | `generateGuestToken` | One named reviewer, delegated by the issuer | link 90 days; access until revoked |

**What it explicitly is not:**

- Not a proxy. It does not fetch, rewrite, or render arbitrary web pages server-side.

- Not a seat-sharing loophole. Every write carries a scope; guest tokens are confined to their permitted canvases and projects, and are always non-admin.

- Not dependent on any backend other than the Forge app.

---

## 2. Tech stack

**Forge app:**

- Atlassian Forge, `nodejs24.x` runtime (24 is active LTS; 22 is maintenance LTS).

- JavaScript only — no TypeScript, no Python.

- Forge UI Kit (JSX/React) for the admin page, project settings page, epic panel, and issue panel.

- Forge Custom UI (React + Vite) for the canvas dashboard only.

- Forge functions: one resolver function and three web trigger functions (`webtrigger-api`, `webtrigger-sdk`, `webtrigger-install`).

- `@forge/kvs` for all storage.

- `jsonwebtoken` for HS256 session signing.

- No scheduled trigger. Visibility is a status rule applied in `getPins`, not a job (D38).

**Bookmarklet SDK:**

- Vanilla JavaScript, no framework.

- Vite produces one minified `.js` bundle, embedded into `src/lib/sdk-bundle.js` at build time by `scripts/embed-sdk.js`.

- `html2canvas` bundled for screenshot capture (bookmarklet path; inert on pages enforcing `require-trusted-types-for 'script'` — D54).

- Inline CSS (no Tailwind in the bookmarklet).

- No persistent state except `sessionStorage` (session JWT, layout mode, navigation state).

**Not used:** Python, external CDN, a second deployable, Forge Containers, `external.fetch.backend` (removed — see D16).

---

## 3. Architecture

### 3.1 One deployable, four functions, three web triggers

```text
FORGE APP (single deployable, nodejs24.x)
  Surfaces
    jira:globalPage            → Canvas dashboard (Custom UI)
    jira:issuePanel (Epic)     → Epic panel (UI Kit)
    jira:issuePanel (any)      → Issue panel (UI Kit)
    jira:projectSettingsPage   → Project configuration (UI Kit)
    jira:adminPage             → Installation configuration (UI Kit)
  Modules
    jira:entityProperty        → indexes com.jiratack.metadata.pin.canvasId as `jiratackCanvas`
  Functions
    resolver                   → all in-Jira resolvers
    webtrigger-api             → POST <wt>/api, all client actions
    webtrigger-sdk             → GET  <wt>/*, minified SDK bundle
    webtrigger-install         → GET  <wt>/*?code=…, public guest installer page (HTML)
  Storage (@forge/kvs)
    installationConfig
    canvasTokens:<token>       (canvas + guest records)
    userTokens:<token>
    jiratack_licensed_users:<accountId>
    sessionSigningSecret       (Forge secret store, not plain KVS)
    screenshot:<uploadId>[:NNN]
```

### 3.2 The single core principle

**Jira tickets are the pin store.** Every pin is a ticket. Creating a pin = create issue. Querying pins = search on `labels = "jiratack"` plus the issue property. Updating = update issue. Retiring = filtering. There is no parallel store to synchronise.

The property is the machine-readable truth; the description is for humans.

### 3.3 Channels, scopes, and where each is enforced

| Token | Scope value | Issued where | Gate at issuance | Enforced where |
| --- | --- | --- | --- | --- |
| Canvas token (`create`) | `create` | `generateCanvasToken` resolver | Seat (`userAccess.hasAccess !== false`) and browse access to the canvas | Token existence, then JWT `scope` |
| Canvas token (`view`) | `view` | `generateCanvasToken` resolver | Browse access to ≥1 canvas ticket (`NO_CANVAS_ACCESS` otherwise) | JWT `scope` |
| Personal token | `create` or `view` | `generateUserToken` resolver | Seat; `view` when the user has no seat | JWT `scope` |
| Guest token | `guest_create` | `generateGuestToken` resolver | Seat + 1–50 canvas keys | JWT `scope`, `permittedCanvasKeys`, `permittedProjects` |
| Session JWT | inherits | `exchangeToken` web trigger | Token record valid + installation licensed | Every API call |

Web triggers have no user identity and never call `userAccess` or `api.asUser()`. They enforce the JWT `scope`, the `permittedProjects`/`permittedCanvasKeys` claims, and for admin-only actions the `isAdmin` claim.

**`universal` is vestigial.** `src/webtrigger/api.js` still lists `universal` in several action allowlists, and the SDK treats `scope === 'universal'` as write-capable, but no token generator ever mints it. The string `universal` also appears as `canvasId` to mark the personal launcher; that is a different thing. Cleanup is tracked in the security review ledger; this document does not describe `universal` as a scope.

### 3.4 Removed since v1.1

Extension-era client code, `jiratack://` protocol, pairing flow, config-bundle encryption (AES-GCM, PBKDF2), KVS pin records, KVS URL index, the retirement scheduler and `retirementDays` (replaced by the status rule, D38), `doneAt` timestamps, message-passing handler map. Also removed after v2.3: Jira custom fields, field provisioning, the field mapping audit, the description marker, and recovery from descriptions (D18).

### 3.5 What survives

Canvas-token model (extended), Jira API conventions, admin configuration, license gating, visual pin design, `jiratack` label on every created ticket.

---

## 4. Pin metadata and labels

### 4.1 Issue property

Machine data lives in the issue property `com.jiratack.metadata`:

```json
{
  "bindingId": "9f2c…64 hex…",
  "guest": { "name": "Ada Lovelace", "email": "ada@example.com" },
  "pin": {
    "canvas": "Q3 Marketing",
    "url": "https://example.com/pricing?variant=b",
    "position": "45.2,32.8",
    "selector": "#hero-image"
  },
  "version": 1
}
```

- `bindingId` is present on guest tickets once the reviewer binding exists (D27). It is the HMAC of the normalised email, so it can be recomputed; absence means a legacy ticket.

- `guest` is present only on guest-created tickets.

- `selector` is `null` when no stable selector was found.

- `version` is `1` in this release.

**Validation on write.** An object is treated as JiraTack metadata only if `pin.canvas`, `pin.url`, and `pin.position` are all non-empty strings. Anything else is ignored on read; writes are rejected with `VALIDATION_ERROR`.

### 4.2 Labels

- `jiratack` — applied to every ticket JiraTack creates. It is the query index, not decoration.

- `jiratack-guest` — applied additionally to guest tickets. Additive; it never replaces `jiratack`.

Every read path searches `labels = "jiratack"` and filters on the property in memory.

### 4.3 Search alias

`manifest.yml` declares a `jira:entityProperty` module that indexes `pin.canvasId` as the search alias `jiratackCanvas`. This is the only property indexed for JQL. Indexing is not retroactive: tickets created before the property existed, or before the module was deployed, may not be indexed.

### 4.4 No migration, no marker

There is no backfill and no description marker. Tickets without `com.jiratack.metadata` are simply not JiraTack tickets, and do not appear in the dashboard, panels, or overlay. Descriptions contain no machine-readable payload.

---

## 5. Authentication

### 5.1 Tokens and sessions

| Token | Lifetime | Scope(s) | Stored | Issued by |
| --- | --- | --- | --- | --- |
| Canvas token | 30 days | `create`, `view` | Embedded in the bookmarklet URL | `generateCanvasToken` |
| Personal token | 90 days | `create`, `view` | Embedded in the bookmarklet URL | `generateUserToken` |
| Guest token | Link 90 days; pairings until revoked | `guest_create` | A short typed code; the invite token stays server-side | `generateGuestToken` |
| Session JWT | 8 hours | Inherited | `sessionStorage` | `exchangeToken` web trigger |

### 5.2 Issuance rules

**`generateCanvasToken(canvasKey, scope)`**

1. `canvasKey` must name an existing canvas record (`NOT_FOUND` otherwise); `scope` must be `create` or `view` (else `BAD_REQUEST`).

2. For `create`: `context.userAccess.hasAccess === false` → `LICENSE_INACTIVE`, no token.

3. `permittedProjects` is the viewer's browse-accessible projects (or `*` in open mode). The browse search is paged to completion; a full page is never collapsed to `*` (S3-03). If the canvas has tickets, their projects (matched by `pin.canvasId`) must intersect that list, or the mint is refused with `NO_CANVAS_ACCESS`; an empty canvas issues the token. A ticket without `pin.canvasId` contributes nothing to the intersection.

4. The record stores `isAdmin` (D21), `permittedProjectsJson`, `scope`, `userId`, `installationId`, `issuedAt`, `expiresAt`.

5. Returns `{ token, sessionJwt, apiUrl, sdkUrl, sdkVersion, canvasId, canvasName, scope, permittedProjects }`; `canvasId` is the key, `canvasName` the record's label.

**`generateUserToken()`**

1. Seat check is *not* a hard gate: `userAccess.hasAccess === false` mints a `view` token instead of `create`.

2. `permittedProjects` is computed across all canvases (no canvas intersection).

3. 90-day TTL. Returns `{ token, apiUrl, sdkUrl, sdkVersion }` with no canvas binding; the bookmarklet opens the launcher.

**`generateGuestToken(permittedCanvasKeys, guestName, guestEmail)`**

1. Requires a seat (`hasAccess !== false`) → else `LICENSE_INACTIVE`. Guest links are seat-gated, **not** admin-gated (D19).

   `guestName` and `guestEmail` are required: the sponsor names the reviewer at issuance, and the binding is created then in state `issued` (D29). The guest never enters identity in the sidebar.

2. `permittedCanvasKeys` must be 1–50 distinct keys, each resolving to a canvas record (`NOT_FOUND` otherwise). The record also stores `canvasAccess`: each entry is `{ key, name, targetUrl?, urls? }` where the names are labels for the picker and the optional URL fields are the canvas's stored target (root first) and represented page URLs (D126).

3. Record is `scope: 'guest_create'`, `issuer`, `isAdmin: false`, `permittedCanvasKeys`, `canvasAccess`, `permittedProjectsJson`, 90-day link expiry (D43).

4. Returns `{ token, code, installerUrl, scope, permittedCanvasKeys, canvasAccess, permittedProjects, expiresAt }`. `code` is a short typed credential (`JT-4F9K-2XQ7`) and only its SHA-256 is stored (D46); `installerUrl` is the install web trigger with `?code=…`. The full invite token is never shown to the guest.

### 5.3 Exchange flow

1. The bookmarklet carries `{ token, apiUrl, sdkUrl, canvasId, canvasName, sdkVersion }`.

2. The SDK checks `sessionStorage` for a JWT for this canvas; it is used only when it is unexpired, matches the current session schema, and its `tokenKey` matches the digest of the configured token — SHA-256, or 128-bit FNV-1a where `crypto.subtle` cannot run (an insecure context) — so a different token, e.g. a new guest invitation, never reuses the previous session.

3. Otherwise `POST /api { action: 'exchangeToken', payload: { canvasToken } }`.

4. The web trigger looks up `userTokens:<token>`, then `canvasTokens:<token>`; rejects missing (`TOKEN_INVALID`), revoked (`TOKEN_INVALID`), or expired (`TOKEN_EXPIRED`) records.

5. It mints an HS256 JWT and returns `{ sessionJwt, expiresAt, canvasId, canvasName, scope, permittedProjects, isAdmin, displayName, apiUrl, sdkUrl, jiraBaseUrl, configVersion, qaAvailable }`, plus `issuer`, `permittedCanvasKeys` and `canvasAccess` for guest tokens (each `canvasAccess` entry may include `targetUrl` and `urls`, D126). For a canvas token, `canvasId` is the canvas **key**. `qaAvailable` reflects `installationConfig.qaPackEnabled` plus the caller's account id in `qaAllowedUsers` (D51, D144): the client hides the QA UI without it, and the server re-checks every QA action against the current allowlist. Guests are always false. A guest device that redeemed a newer code exchanges through that latest invitation (D126).

6. The SDK stores the JWT in `sessionStorage` and retries once with a forced exchange on `TOKEN_EXPIRED`/`TOKEN_INVALID`.

### 5.4 Claims

| Claim | Meaning |
| --- | --- |
| `iss` | `jiratack` |
| `sub` | Issuing user's `accountId` (for guests, the issuer's) |
| `aud` | Installation id — **required**; a session without one cannot call a web trigger (D99) |
| `scope` | `create`, `view`, or `guest_create` |
| `canvasId`, `canvasName` | Canvas binding when the token is canvas-bound: `canvasId` is the key, `canvasName` the label (display only) |
| `permittedProjects` | Array of project keys, or `"*"` under `viewPermissionMode: "open"` |
| `permittedCanvasKeys` | Guest tokens: the canvas keys the session may read and write; personal tokens: the selected-canvas keys or `"all"` (D43). Required by `listCanvasesForUser` |
| `issuer` | Guest tokens only |
| `isAdmin` | Resolved at issuance; **guests are always `false`** |
| `iat`, `exp` | 8-hour session |

**Fail closed.** A missing `isAdmin` claim is treated as `false`, so tokens issued before D21 cannot perform admin-only actions until re-issued. A missing `aud`, an unknown installation audience, or an `aud` that differs from the current installation ARI/context is `TOKEN_INVALID` before any action runs (CONTRACTS §2.2, D99).

### 5.5 Revocation and listing

- `listCanvasTokens` returns `{ tokenRef, canvasName, userId, scope, issuedAt, expiresAt, revoked }` for up to 1000 `canvasTokens:*` records.

- `tokenRef` is a SHA-256 prefix (12 hex characters). Raw bearer tokens are never returned by any resolver.

- `revokeCanvasToken` deletes the record, accepting `tokenRef` or a raw `token` for programmatic callers.

- Guest records have no `canvasName` or `userId`; they appear with those fields undefined and carry `scope: "guest_create"`.
- A canvas token record written before canvas keys were introduced is refused at exchange with `TOKEN_INVALID`: it has no key, so there is nothing to authorise against. Re-issue the link.

- **Revocation lag:** a live session JWT stays valid until `exp` (≤8 h). This is accepted (D11) and mitigated by automatic re-exchange.

### 5.6 KVS record shapes

```text
canvasTokens:<token> → {
  canvasKey?, canvasName?, userId? | issuer, installationId,
  scope: "create"|"view"|"guest_create", isAdmin, permittedProjectsJson,
  permittedCanvasKeysJson? | permittedCanvasKeys?, canvasAccess?,
  issuedAt, expiresAt, revoked
}
userTokens:<token>  → { userId, installationId, scope, isAdmin, permittedProjectsJson,
                        permittedCanvasKeysJson, issuedAt, expiresAt, revoked }
jiratack_licensed_users:<accountId> → true
sessionSigningSecret → string              // Forge secret store (kvs.getSecret/setSecret)
canvas:<key> → { key, name, names, folder, archived, styleGuideId?, thumbnail?, thumbnailAt?, thumbnailVersion?, thumbnailNote? }
canvasPreviewCache → { at, previews: { <key>: dataUrl } }   // ≤ 120k chars; 60 min; patched on write
canvasRegistryStamp → string               // unique per record write/delete
canvasRegistryCache → { stamp, records }   // launcher snapshot, no preview data
```

The signing secret is created with `keyPolicy: 'FAIL_IF_EXISTS'` through the Forge KVS **secret store** (`kvsGetSecret` / `kvsSetSecretIfAbsent`), not as a plain KVS value (S1-06). No fallback reads the old plain key: an installation upgrading from the old value mints a new secret, and clients re-exchange on their next contact (live sessions ≤8 h expire naturally).

---

## 6. Bookmarklet SDK

### 6.1 Delivery and bootstrap

```text
GET <sdkUrl>?v=<sdkVersion>
  → 200 text/javascript
  → body: minified SDK bundle (284,164 bytes at this build)
```

`<sdkUrl>` and `<apiUrl>` are separate web triggers and are never derived from one another (D10).

The `javascript:` bookmarklet body is roughly 3,500 characters (3,495 measured with a 64-character token), most of it the bootstrap's failure card, and it is a bootstrap that:

1. Embeds `{ token, apiUrl, sdkUrl, canvasId, canvasName, sdkVersion }`.

2. If `window.__jiratackActiveCanvas === canvasId`, calls `window.__jiratackClose()` and exits (toggle).

3. Appends a centred "JiraTack is opening…" spinner.

4. Injects `<script src="{sdkUrl}?v={sdkVersion}">`.

5. On `load`, verifies `window.__jiratackInit` is a function, clears the bootstrap, and calls it.

6. If the external script fails, **falls back to fetching the bundle and injecting it as an inline `<script>`** (D31). This succeeds wherever the page allowed the bookmarklet itself to run — it needs `'unsafe-inline'`, which that already required — and needs no `'unsafe-eval'`. No popup, no iframe, no `eval`; screenshots and the overlay are unaffected because the code runs in the page's own context.

7. If both deliveries fail — a refused download, inline scripts refused by the page, a synchronous throw on `s.src` or `script.textContent` (Trusted Types), a bundle that loaded without `__jiratackInit`, or a 15-second timeout — replaces the spinner with an in-page card: "JiraTack could not start here", a reason, and a Dismiss button. The reason names the step that failed rather than assuming CSP. Every failure is also logged as `[JiraTack] …` for diagnosis.

The exchange response carries the live `currentSdkVersion` and the installer `installUrl`. When the bookmark's baked-in `sdkVersion` differs, the sidebar shows "This bookmarklet is out of date" plus a refresh link that rebuilds the installer URL from the composite token, preserving the invitation and pairing.

What each layer covers, measured 2026-11-02 (D22 amendment):

- **External script refused, fallback works** — `montefioreeinstein.org` and the enterprise-CMS class: the bookmarklet runs and the page sets no `default-src`/`connect-src`, so the bundle can be fetched and inlined (verified live, 290 KB bundle).
- **Bookmarklet itself refused** — `github.com`, `developer.mozilla.org`, `mail.google.com`, `outlook.office.com`, `app.asana.com`, `linkedin.com`, `x.com`, `stripe.com`, `paypal.com`, `wellsfargo.com`, `discord.com`, `linear.app`, `airbnb.com`. `script-src` with a nonce or hash makes the `javascript:` URL illegal, so none of our code exists. Only the extension channel (D22) covers these.
- **Fetch refused while inline is allowed** — a locked `default-src`/`connect-src` leaves no way to obtain the code, and `eval` would not help because there is nothing to evaluate. `en.wikipedia.org` (article pages) and `epic.com` are examples.

**Version coupling.** `sdkVersion` is a content hash (D13). Bookmarks embed the version at generation time, so an SDK change requires re-dragging the bookmarklet; an old bookmark keeps requesting the old hash.

### 6.2 SDK responsibilities

1. Wrap `console.error` and `console.warn` immediately on init, before any `await`.

2. Exchange the token for a session JWT if none is cached.

3. Load pins for the canvas (whole-canvas fetch), then match them to the current page client-side using the selected match mode, or list canvases in launcher mode.

4. Render the fixed overlay, pins, sidebar, and toast container.

5. Apply scope-aware rendering: `create` and `guest_create` get pin mode and inline edit; `view` is read-only.

6. Handle pin capture, ticket creation, and inline edits.

7. Toggle closed when the bookmarklet is clicked again.

8. Listen for `pushState`, `replaceState`, and `popstate`, debounced 300 ms, and re-query for the new URL.

9. On close, remove all `jiratack-*` elements, restore console functions, remove listeners, and clear module state.

No `localStorage`. Persisted values are `sessionStorage` only: the JWT, the layout mode, and the navigation state.

### 6.3 Overlay structure

```text
#jiratack-overlay              position:fixed; inset:0; pointer-events:none; z-index:2147483647
  #jiratack-pins               absolute inset:0
    .jiratack-pin[data-key]    absolute, pointer-events:auto
    .jiratack-detached-cluster pins whose position could not be restored
  #jiratack-sidebar            fixed right:0; width:320px; height:100vh
    .jiratack-sidebar-header   title, badges, layout switch, close
    .jiratack-filter-toggle    All / This page
    .jiratack-ticket-list
      .jiratack-ticket-card[data-key]
    .jiratack-new-ticket-form
  #jiratack-toast-container
```

The overlay is fixed so pins are immune to CSS transforms on `body` or ancestors.

### 6.4 Layout modes (D17)

- **Actual size (push, default):** sets `<html>` `margin-right: 320px`, shifts viewport-anchored `position: fixed` elements left by 320 px, and observes mutations to catch new ones.

- **The page makes room for the panel that is actually open**: the ticket sidebar (320 px) or the QA dock while it is open (its own dragged width). Push reserves that width on `<html>`; Fit scales to it; the fixed-element shifter clears that width. A fixed widget that cleared the sidebar but sat under a 480 px dock was the remaining gap. JiraTack logs each shift (`[JiraTack] fixed-shift + div#id [x,y w×h]`) and each layout change, so a misbehaving site widget can be diagnosed from the console.
- **Fit page:** preserves the page's layout width and shrinks it to sit beside the panel. It reserves the panel on `<html>` (`margin-right: <panel>px`, so the body's containing block is `viewport − panel`) and sets `zoom` on `<body>` to `(viewport − panel) / viewport`, floor `0.5`. The two together mean the body still **lays out at exactly the viewport width** — the same breakpoints and the same layout the reviewer is trying to observe — while painting at `viewport − panel`, clear of the panel. Zoom alone would do neither: `width: 100%` would paint across the whole window *and* lay out at `viewport / zoom`, a wider width that moves breakpoints. The overlay is mounted on `<html>` so the sidebar stays 1:1. `zoom` is used rather than `transform: scale()` because a transformed body becomes the containing block for the page's own `position: fixed` elements — a site's chat bubble is laid out against the scaled body and lands at the bottom of the document, off-screen. `zoom` keeps fixed elements viewport-anchored; the fixed-element shifter moves them out from under the sidebar with its length divided by the scale, so they clear it on screen. Engines without `zoom` fall back to the transform and accept that fixed widgets move with the page.
- **Third-party fixed widgets stay put and stay visible.** The push-mode shifter moves a fixed element out from under the sidebar once and keeps it there: it used to measure its own shifted rectangle, decide it no longer overlapped, remove the shift and re-apply it on the next mutation — a chat bubble animating on a timer flashed on and off. It now shifts only the **outermost** fixed element (chat tools nest container/bubble/badge layers; shifting each compounded the offset and hid the widget), via a class and a stylesheet rule with no `!important` — a site's own inline `translate` wins over ours, so we never overwrite its positioning. A fixed layer covering the viewport in both width and height is page chrome rather than a right-anchored widget — a menu wrapper, modal backdrop or overlay drawer — and is never shifted; a right-anchored widget inside such a wrapper is still shifted on its own. A full-width fixed bar that is shorter than the viewport (a cookie banner or fixed header) still shifts clear of the sidebar so its right-side controls stay reachable (D121, amended 2026-12-18). The scan runs at least once a second even on a page that mutates continuously, and queued work is retried when a hidden tab becomes visible.

- Below the floor, Fit falls back to Actual size with a toast.

- The choice is persisted in `sessionStorage` under `jiratack_layout_mode`.

### 6.4b Extension enrollment and config currency (D39)

- While the SDK runs, it exposes a safe, token-bearing view of its config at `window.__jiratackConfig` (`token`, `apiUrl`, `sdkUrl`, `canvasId`, `canvasName`, `sdkVersion`). The same token already crossed the page via the bootstrap, so nothing new is exposed.

- **Enrolling is one click:** clicking the JiraTack toolbar button on a page where an overlay is live makes the background read that view, **verify it against the real API first** (a real `exchangeToken` call must return `ok: true`), store it, and open the overlay — no bookmarks bar, no paste.

- **Web-origin enrollment is dashboard-verified (D39 amendment).** The dashboard's **Connect this browser** relay accepts a code only when it came from the JiraTack Forge dashboard iframe on the sending Jira tab and the exchange response names that site; a verified connect stores or replaces the config in one click without leaving Jira. A child frame that cannot be verified gets an in-page confirmation modal rendered by the extension (Connect / Cancel) and still never opens the options page. `jiratack-open-canvas` accepts only the connected site. The installer's `jiratack-enroll` message requires the page's origin to match the candidate API origin, validates the token, and stages confirmation on the extension options page (the hook stays disabled until publication). The options paste box remains an explicit local action, and the options status is a human sentence such as `Connected to JiraTack on <site> (launcher).`

- **Stale-config repair is the same click.** When the stored config's `apiUrl` or token differs from the page's, the page's config wins after verification; a config whose exchange fails keeps the stored one. Malicious or mistaken page configs are rejected by that verification, so the extension can only hold a config the real API accepted.

- Nothing stored and no live overlay → the options page opens: the paste path remains as the repair fallback, labelled "Canvas link (repair path)".

- A failed token exchange that receives non-JSON (typically a stale `apiUrl` answering HTML or JavaScript) reports the URL and the response type it reached, not a bare "invalid response".

- **Overlay continuity across one navigation (D40).** When the reviewer clicks a ticket that lives on another URL, the extension asks the background to carry the overlay to that page: after the navigation completes, the background re-injects the bridge and SDK and re-initialises with the stored config, so the overlay comes back on the new page with the ticket selected. This needs `host_permissions` (`<all_urls>`), because Chrome revokes `activeTab` on navigation. The carry flag is one-shot: it is cleared when used, when the toolbar closes the overlay, or when the tab closes, so ordinary browsing never carries the overlay along. Both the carry and the viewport resize are probe-gated (S5-02): the bridge attaches the per-tab `window.__jiratackProbeToken` injected only into the isolated world, the worker accepts them only while the token matches and the overlay is open, and closing the overlay clears the token and drops any pending carry (CONTRACTS Part 5).

- **API transport through the bridge (extension, D43).** Page `connect-src` CSP applies to scripts in the page's world, so the SDK's own `fetch` could be blocked even while the overlay works ("Failed to fetch"). Extension API calls are relayed through the isolated-world bridge to the background, which fetches only the configured `apiUrl`. The bookmarklet posts directly and reports the URL when the network refuses.

- **Viewport presets (extension only).** The bar at the bottom-left sets a real window width (preset + browser chrome + 320 px sidebar) through the bridge; **Fit** restores the previous width *and* the previous window state. A maximised or full-screen window is normalised to `normal` before resizing, because Chrome ignores width changes otherwise. When Chrome still refuses the size, the change is reported back and the sidebar shows a toast rather than failing silently.

### 6.5 Personal (launcher) bookmarklet

When `canvasId` is `universal`, the SDK does not bind to a canvas. It calls `listCanvasesForUser` and shows a "JiraTack Launcher" sidebar. **The launcher requires a session minted with `permittedProjects` and `permittedCanvasKeys`** — a session without those claims is refused rather than treated as unrestricted (CONTRACTS §3.8). The sidebar:

- Auto-selects the single canvas that contains the current URL, if exactly one does.

- **Selecting a canvas opens its root unless the reviewer is already on a represented page (D97, amended by D126).** The root is the canvas's stored target URL (D43), else its first recorded URL. If the current page is the target or any other page URL recorded in that canvas, the canvas loads its pins in place without a reload; otherwise the tab navigates to the root with `jiratack_canvas` set: the extension re-injects the overlay on that canvas, and the bookmarklet's next run consumes the parameter. A canvas with no page stays on the current page. Resumed overlays after ordinary navigation never relocate the reviewer, so review remains free to browse elsewhere.

- Otherwise lists canvases to choose from. The chosen value is the canvas **key**; the name is the label. Opening the chooser from an existing canvas keeps a **Cancel** action at the top, which returns to that canvas without selecting a new one.

- Lists every accessible canvas with **name and key**, grouped by the canvas's folder: a compact collapsible folder header (open/closed icon, name, count) with indented canvas rows, and a *No folder* group when folders exist. Folder groups start expanded, remember collapse state for the overlay session, and a search filters canvases and folders. A filter box appears once there are more than six canvases (D43).

- Offers "Create canvas" when the session scope is not `view` (the server still enforces admin rights).

### 6.6 Guest bookmarklet

A guest session renders only its `canvasAccess` entries (`{ key, name, targetUrl?, urls? }`) in a dropdown, sends the key on every request, and defaults to the first. If the list is empty the sidebar shows "No canvases are available for this link." The guest cannot create a canvas.

- **Config icon and information popup (D126, D127, D129).** The guest sidebar header carries a small **settings icon** button (`title`/`aria-label` "Guest code and access", `aria-haspopup="dialog"`, `aria-expanded`) in the top-right beside the close button, instead of a wide text control. Clicking it opens a **Guest code & access** popup anchored under the icon: it explains that the invite link has already given this browser access to the sponsor's canvases (no code is needed for the session), and that to add or change canvases later the guest should ask their sponsor for a new guest code and enter it. The popup holds a visible **New guest code** label, an input (placeholder `JT-4F9K-2XQ7`, not an X-filled template), an **Apply** button, an inline status/error line, and a close button; opening focuses the input, Escape/close hides it, and a successful apply leaves the popup open with `Guest code applied — N canvas(s) available.` An empty submit says "Enter a guest code." A submitted code calls `exchangeGuestCode` with the device's installId (the composite token suffix, else the browser's stored installId), updates the session, config and canvas list, and keeps the selected canvas when it is still permitted (else selects the first). The extension stores the verified new credential through the bridge/background; the bookmarklet stores it for this origin and the server-side device mapping updates older bookmarks. That mapping is keyed by the guest's `bindingId` plus installId, so another guest on the same profile cannot inherit it (S1-03). A bad code shows the server's message and leaves the current access unchanged.
- **Canvas opening matches the launcher (D126, amended by D127 and D130).** Selecting a canvas opens its root (stored target, else first recorded page) unless the current page is represented in that canvas; a canvas without a URL stays put. A fresh guest open (bookmark or toolbar) on a page not represented in the canvas also lands on its root **every time** — there is no per-origin opened marker that suppresses it, so reopening the bookmark while still on the installer/wrong page still redirects. Only re-injection after navigation (`resumed`) stays on the current page so the reviewer can browse freely while the overlay is open. For the **extension**, the redirect shows `Opening <canvas>. JiraTack will reopen there.` and the background re-injects the sidebar. For the **bookmarklet**, which cannot re-open itself after navigation, a centred confirmation prompt first names the destination and warns that the sidebar closes and must be reopened from the JiraTack bookmark, with **Stay here** (keeps the sidebar and current page) and **Open canvas** (navigates); no redirect silently drops the sidebar.
- **Sponsor handoff.** The dashboard's guest-link success modal has no email button: it shows the link and guest code with **Copy to Clipboard** / **Copy code** and copy explaining that the guest opens the link and it connects automatically using the code in the link, then shows the install options. To give an existing guest more or different canvases, the sponsor invites them again with the same name and email and the new canvases, then sends just the new guest code (the link is only needed for a fresh install); the guest clicks the settings icon in the sidebar and enters it under **Guest code & access**, and the existing bookmarklet/extension updates without reinstalling. The admin guest list states the same guidance.

### 6.7 Navigation, filters, deep links

- The filter toggle switches between all pins in the canvas and pins for the current page only.

- Selection and filter survive cross-page navigation in `sessionStorage` under `jiratack_nav_state`, and are cleared once consumed.

- **Selecting a ticket in the sidebar (click or ↑/↓) scrolls the page so the pin sits in the middle of the viewport**, and the card is scrolled into view in the list. Hovering a card only highlights the pin. Clicking a pin on the page never scrolls. The scroll is derived from the pin's anchor (selector + percentages, or stored pixels); a detached pin has no page position, so only the card moves.

- Clicking a ticket on another page:
  - **bookmarklet:** a 3-second notice, then the tab navigates and the user must re-open the bookmarklet;
  - **extension (D40):** a 400 ms notice, then the tab navigates and the background re-injects the overlay on the new page automatically — the carry applies to that one navigation only. Plain navigation in a tab that happens to have had the overlay does not reopen it.

- `jiratack_ticket` and `jiratack_canvas` URL parameters are consumed and stripped before querying (§12.3).

---

## 7. Web trigger API

**Base:** `POST <apiUrl>`, JSON body `{ action, payload }`. Non-POST → `BAD_REQUEST`.

### 7.1 Envelope and errors

```text
{ ok: true,  data: <shape> }
{ ok: false, error: { code, message, details? } }
```

| Code | HTTP | Meaning |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | Malformed request |
| `PAYLOAD_TOO_LARGE` | 413 | Request body over 5 MiB, refused before parsing (D102) |
| `TOKEN_INVALID` | 401 | Token missing, revoked, or unknown |
| `TOKEN_EXPIRED` | 401 | Token past `expiresAt` |
| `INSUFFICIENT_SCOPE` | 403 | Scope, canvas, project, or admin claim denies the call |
| `LICENSE_INACTIVE` | 403 | Installation or seat not licensed |
| `NO_CANVAS_ACCESS` | 403 | No browse access to any canvas ticket |
| `NOT_FOUND` | 404 | Record not found |
| `CANVAS_NOT_EMPTY` | 409 | Delete refused: open tickets remain |
| `PROJECT_DISABLED` | 422 | JiraTack disabled for the project |
| `VALIDATION_ERROR` | 422 | Invalid input or Jira rejected the payload |
| `INTERNAL` | 500 | Unexpected failure: generic copy plus a correlation id (CONTRACTS §9.1, D98) |

### 7.2 Actions

| Action | Allowed scopes | Extra gate |
| --- | --- | --- |
| `exchangeToken` | none (token in payload) | Token record valid |
| `getPinsForCanvasAndUrl` | `create`, `view`, `guest_create` | `canAccessCanvas` |
| `createIssue` | `create`, `guest_create` | `canAccessCanvas`, `canAccessProject` |
| `updateIssue` | `create`, `guest_create` | `canAccessCanvas`, `canAccessProject` |
| `updatePinPosition` | `create`, `universal`, `guest_create` | `canAccessCanvas`, `canAccessProject` |
| `getTransitions` | `create`, `view`, `guest_create` | `canAccessCanvas` |
| `searchUsers` | `create`, `guest_create` | `canAccessProject` |
| `getPriorities` | `create`, `guest_create` | — |
| `getIssueTypes` | `create`, `guest_create` | `canAccessProject` |
| `listCanvasesForUser` | `create`, `view` | **valid minted claims** (`sub`, `scope`, `permittedProjects`, `permittedCanvasKeys`); a missing claim is `INSUFFICIENT_SCOPE` |
| `createCanvas` | `create` | **`isAdmin` claim** (D21) |
| `beginScreenshotUpload` | `create`, `guest_create` | — |
| `uploadScreenshotChunk` | `create`, `guest_create` | Upload owner must match `sub` |

Guests are excluded from `listCanvasesForUser`: their canvas list comes from the JWT. Guest reads and writes are confined to `permittedCanvasKeys`; a request for any other key is `INSUFFICIENT_SCOPE` before anything is read. Helper actions that enumerate Jira data (`searchUsers`, `getIssueTypes`, and the QA pack's `qaContainer` epic list) are confined to `permittedProjects` in the same way, so neither a guest link nor a seat can browse assignable users, issue types or epic titles in a project outside its snapshot (CONTRACTS §3.6, §3.7, §3.16).

### 7.3 Pin record

```json
{
  "key": "MM-1234",
  "summary": "[JiraTack] Hero image misaligned",
  "projectKey": "MM",
  "status": { "name": "In Progress", "category": "indeterminate", "colorName": "yellow" },
  "priority": { "id": "3", "name": "Medium" },
  "priorityId": "3",
  "issueTypeId": "10001",
  "assignee": { "accountId": "...", "displayName": "Sam", "avatarUrl": "..." },
  "reporter": { "accountId": "...", "displayName": "Kim", "avatarUrl": "..." },
  "pinPosition": "45.2,32.8",
  "selector": "#hero-image",
  "issueType": { "name": "Bug" },
  "createdAt": "2026-01-15T10:30:00.000Z",
  "url": "https://example.com/pricing",
  "guest": null
}
```

`priority`, `assignee`, and `reporter` are `null` when unset. `guest` carries `{ name, email }` on guest tickets.

### 7.4 `getPinsForCanvasAndUrl`

```text
jql: labels = "jiratack"
     ORDER BY created ASC
properties: ["com.jiratack.metadata"]
fields: summary, status, priority, assignee, reporter, issuetype, created, project
```

Filtering happens in memory: canvas match, `permittedProjects`, and the status rule (§17). Issues whose status is literally named `Removed` are never returned. Remaining issues are returned with `filtered: true/false` computed from that issue's own project's rule. URL matching is applied by the client at render time; the server only matches URLs when `all` is false.

- Scans up to 2,000 issues across pages of 100.

- `canvasId` is the canvas key. Returns `{ pins, canvasKey, canvasName, configVersion, truncated }`, where `canvasName` is the record's current label; a key with no record is `NOT_FOUND`. Tickets match only when their `pin.canvasId` equals the key.

- `truncated` is `true` when the list may be partial — the scan cap stopped early, the repair budget was spent, or Jira rate-limited the read. The client shows a partial-list notice rather than implying completeness.

### 7.5 `createIssue`

Client payload:

```text
{ canvasId, url, pinPosition, selector, summary, descriptionAdf, screenshotUploadId,
  consoleLog, issueTypeId, projectKey, priorityId, assigneeAccountId, parentKey }
```

Server:

1. Validates required fields (`canvasId`, `url`, `pinPosition`, `summary`, `issueTypeId`, `projectKey`). `pinPosition` must be a bounded `x,y` pair (regex + ≤40 chars, `S2-01`). `canvasId` must be a key with a record (`NOT_FOUND` otherwise): a name is not resolved and a deleted canvas is not recreated.

2. Guest branch: identity is resolved from the `pairingId` claim → invitation, never from the payload. The pairing and invitation must both be active. `assigneeAccountId` is required and must belong to a licensed JiraTack user (`jiratack_licensed_users:*`).

3. `projectIsAllowed(projectKey, claims, { requireLive: true })` for a `create`-scope token: `"*"` allows any project and a missing/non-array claim fails closed, but otherwise Jira is asked live (`CREATE_ISSUES` for `claims.sub`) even when the project is in the snapshot; a revoked project is refused with `INSUFFICIENT_SCOPE`. If the permission service is unavailable, snapshot membership is the fallback (S2-03). A `view` token stays claim-held (`canAccessProject`).

4. Project config `enabled === false` → `PROJECT_DISABLED`.

5. Normalises the URL and rejects anything not `http(s)` after normalisation.

6. Prefixes the summary with `[JiraTack]` (idempotent).

7. Builds the description.

8. Sets `labels: ["jiratack"]` plus `jiratack-guest` for guests; sets `reporter` from `claims.sub` for every create, guests included (P-03) — a guest create that Jira refuses (400/422) is retried without the reporter; adds `priority`, `assignee`, `parent` when supplied.

9. Creates the issue with `overrideScreenSecurity=true&overrideEditableFlag=true`.

10. Writes `com.jiratack.metadata` with one retry. On persistent failure the ticket still exists and is returned with `warning: "metadata-not-stored"` — surfaced to the user, never silent.

11. Assembles and attaches the screenshot if `screenshotUploadId` is present; upload records are deleted either way.

12. Returns `{ key, id, configVersion, warning? }`.

Jira 400/422 is mapped to `VALIDATION_ERROR` with Jira's `errorMessages` and `errors` in `details`. There is no field-dropping retry: no JiraTack-created field exists to drop.

### 7.6 Screenshot upload (D20)

| Action | Payload | Result |
| --- | --- | --- |
| `beginScreenshotUpload` | `{ mimeType, size }` | `{ uploadId, chunkSize }` |
| `uploadScreenshotChunk` | `{ uploadId, index, data }` | `{ received }` |

- `chunkSize` is 200 KiB of base64 characters (~150 KiB raw); maximum 72 chunks (`MAX_CHUNKS`), so a file is at most ~14.7 MB of base64 (~10 MB binary).

- `uploadId` is 32 hex characters; the manifest and chunks are KVS values with a 15-minute TTL, bound to the JWT `sub`.

- `size` must be a positive integer no larger than both `MAX_CHUNKS` × chunk size (14,745,600 base64 characters) and the 10 MiB product ceiling `MAX_UPLOAD_BASE64_CHARS` (13,981,016 base64 characters), enforced server-side. The form's per-file ceiling is `min(Jira's uploadLimit, MAX_UPLOAD_BYTES)` (or `MAX_UPLOAD_BYTES` when Jira reports none), where `MAX_UPLOAD_BYTES` is 10,485,760 (10 MiB) and sits inside the derived transport cap of 11,059,200 bytes — so a file larger than the path can carry is refused before it is uploaded, not after, and the 10 MB it advertises is exact.

- **Upload starts are throttled**: 60 starts per identity per fixed 60-second window; beyond that the start is `RATE_LIMITED` with `retryAfterSec` and the reviewer waits. Validation runs first, so a malformed request does not spend the quota.

- Uploads are sequential from the client; the server assembles the chunks concurrently when the ticket reads them back.

### 7.7 Other actions

- `updateIssue` — status via transitions, plus priority, assignee, summary, description. Guest assignees must be licensed users. Description edits replace only the user body (§15).

- `getTransitions` — allowed transitions for an issue.

- `searchUsers` — `{ projectKey, query }`; marks which results hold a seat.

- `getPriorities` — allowed priorities for the context.

- `getIssueTypes` — creatable, non-subtask types for a project.

- `listCanvasesForUser` — canvases with ticket and URL counts, excluding archived and deleted.

- `createCanvas` — creates a seed ticket ("Canvas created") that establishes the canvas; requires the `isAdmin` claim.

- `getStyleGuide` — the canvas's configured style tokens, if any.

- `qaGetDecisions` / `qaSaveDecisions` — the reviewer's own Keep/Stet triage for one canvas+page+tool. **Per reviewer, never shared:** the store is keyed by the calling account, so decisions follow a person between browsers and a second reviewer sees nothing of the first. The ticket is the shared audit trail. Gated on `qaAvailable`; guests refused. See CONTRACTS §3.12 for the shape and the key.

---

## 8. In-Jira surfaces

### 8.1 Canvas dashboard (`jira:globalPage`, Custom UI)

The header has three pills — **Get started**, **Canvases** and **QA settings** — and they are one model: each is a route (`#/install`, `#/canvases`, `#/qa`) that shows its own view, with the active pill marked. A canvas detail lives inside Canvases (`#/canvas/<key>`), and an empty or unknown hash lands on Canvases.

**Get started** explains the product in two sentences with a diagram (a pin on a page → a ticket with the evidence → the team's board), then splits into the two audiences:

- **Use JiraTack yourself** — anyone with a Jira account. The **extension is offered first and recommended**: it adds screencast recording and the QA tools pack (spelling, links, accessibility and the rest) and keeps working where a page's security policy blocks the bookmarklet. The **bookmarklet** is the fallback, for an IT-managed browser, no store access, a browser with no extension build, or a preference not to install one; it needs nothing and works anywhere bookmarks do. A browser note states that the extension ships for Chrome and Firefox, that other Chromium browsers can usually install the Chrome build, and that **Safari has no extension build and must use the bookmarklet**.
- **Invite a guest reviewer** — for people **not in Jira**: clients, agencies or stakeholders with no Jira account and no JiraTack seat. They receive a link limited to the canvases the inviter chooses, and the inviter chooses whether they add the extension (recommended) or the bookmarklet. One **Invite a guest** action replaces the old per-route guest buttons.

**Install JiraTack (`#install`)** — two cards, each with its own actions (D43):
- **Use JiraTack yourself:** the **extension** is offered first (*Get Chrome extension*, *Get Firefox add-on*, **Connect this browser**), because it adds screencast recording and the QA tools and survives a site's CSP; the **bookmarklet** (*Get bookmark* — a scope drawer: selected canvases, or all canvases always current) is the fallback for an IT-managed browser, no store access, a browser with no extension build, or a preference not to install one. A browser note names Safari as bookmarklet-only. Until a listing exists the extension step shows the unpacked Developer-mode instructions under a *Temporary* heading that goes away when the listings go live.
- **Invite a guest reviewer:** one action for people **not in Jira** — they get a link, not a seat, limited to the canvases chosen; the modal also chooses whether they add the extension (recommended) or the bookmarklet.
- **Connecting the extension (D46, D39 amendment).** *Connect this browser* calls the resolver, which mints a single-use 120-second code bound to the signed-in user and returns it with `apiUrl`/`sdkUrl`. The dashboard posts that to the parent window; a content script declared for Jira origins verifies the sender is the JiraTack Forge dashboard iframe on the page, then relays the code to the extension's background, which exchanges it (§CONTRACTS 3.1b) and checks the response's Jira site matches the page. The stored credential follows immediately and the card reads **Connected as …**, or **extension not detected** when nothing answers within the timeout. Nothing is typed or pasted, and the toolbar is not involved. An unverified Atlassian frame gets an in-page confirmation modal (never an options-page detour).
- **One Jira site at a time.** The extension stores one connection. To switch, open this same JiraTack page on the new Jira site and click **Connect this browser**; the verified dashboard replaces the old connection in one click. No reinstall and no separate password — the Jira session supplies identity. The extension options repeat the instruction and label the paste box as the fallback for when the button does not work.
Admin-only actions are hidden for non-admins **and** every privileged resolver re-checks server-side; hiding is not authorisation (D19).

**Usage meter (D47).** Admins see *“N people active in the last 20 minutes”* under the page title, counting **distinct identities** — Jira users by account, guests by reviewer binding (D48) — whose credential was exchanged inside the window. Measurement only: no limit is enforced, and a failed count renders as unavailable rather than as zero.

**Canvases (`#canvases`)**
- **The list paints immediately from the last successful summary** kept in the browser, then refreshes behind it; a small `Updated N min ago` / **Refresh** control sits beside the view toggle. The server summary lives for 10 minutes and is patched on create/rename/archive/delete rather than thrown away, so routine edits do not trigger a full Jira scan. Coming back to the tab after the window refreshes counts in the background. If the canvas registry cannot be read, the dashboard and the launcher report **registry unavailable** instead of an empty list (CONTRACTS §3.8, §4.2; `REGISTRY_UNAVAILABLE`, D42). The resolver requires a JiraTack seat (`userAccess.hasAccess === false` → `LICENSE_INACTIVE`, S3-05); if the 2,000-ticket scan stops with more results, the dashboard shows a banner that counts and lists may be incomplete (S3-06).
- **New canvas** is a primary action in its own row above the list, not inside the filter toolbar; the empty state points at it.
- A collapsible **How to create and work with canvases** tutorial sits under that action: three steps (create, review, run) with inline diagrams, and a *Create a canvas* button. It opens by default only when there are no canvases; the reviewer's own toggle wins afterwards.
- Search matches the canvas name **or key**, and a project dropdown filters by the canvas's seed-ticket project, read from KVS rather than from the pin scan. Search, project, and *View archived* share the toolbar below the tutorial.
- A **folder rail on the left** (All canvases, No folder, each folder) filters the list; it scrolls independently and sticks while the list scrolls, with a *Filter folders* box once there are more than eight. Folders are a **registry, not a label** (D90): *+ New folder* creates an empty one before any canvas belongs to it, and an empty folder stays until it is deleted. Names merge the registry with any label a record still carries, so older records keep working; counts follow the current view. A folder can be deleted only when it is **empty in the live view**; a refusal names how many canvases are still in it and asks for them to be moved or archived first. **Archived canvases are separate**: they keep their folder label, never block a live delete, and are untouched by it, so the archived view keeps its own grouping. The delete control appears in the live view only; archived folders are changed by moving their canvases. The empty-folder state offers *Delete folder* and *Show all canvases*.
- **Move** on a card or row opens a small dialog: choose a folder, *No folder*, or type a new one, which is created and used in one step.
- Every card and table row shows its **folder chip** (*No folder* when empty); clicking it applies that folder filter. *Unfiled* is renamed **No folder**.
- A cards/list toggle (remembered in `localStorage`) switches between a card grid and a table; both show the name, folder, stable key, open/total counts, URL count, last updated and participants.
- The **archived view mirrors the live one** — same action row, tutorial, folder rail and layout — with archive-specific actions and wording.
- Each canvas links its **seed ticket** (`KAN-123 ↗`) from the KVS record; the section header links the **canvas index ticket** when a canvas-ticket project is configured. Both links are display only — no Jira lookup runs to render them.
- **New canvas** opens an inline panel: name, target URL (optional), project (the canvas-ticket project first, then every project you can create in; projects disabled in settings are hidden, Jira enforces the admin's own access), **folder** and the **Pre-filled fields** rows (field from the installation catalogue + value, add/remove). The folder defaults to the folder currently selected in the rail (or No folder on All/Unfiled); it suggests existing folders and accepts a new name, which is registered so the rail shows it. After creation the reviewer stays in that folder with the new canvas first. Without a configured project the seed falls back to the installation's default project. The seed is a flat `Task` where the project offers one (never picked as Epic when any other non-subtask type exists); it is transitioned toward Done on creation so bookkeeping stays off boards. The type preference and the transition are best-effort and never fail creation by themselves (no usable issue type at all is still `BAD_REQUEST`). No modal. Creating returns to the **Canvases** landing page with the new canvas first in the list and a confirmation — not straight into a blank details tab — because a new canvas has no review to show yet.
- Each canvas opens a **dedicated page** (`#/canvas/<key>`) with tabs:
  - **Pages** — the URLs with ticket counts, an *Open* action, and a **Default** marker on the canvas's target URL;
  - **Tickets** — the canvas's tickets (key, summary, status, assignee), fetched for the tab and capped at 100 with a note when there are more;
  - **Canvas** — rename the canvas (the key never changes), set its folder, the card-preview state, and the per-canvas pre-fills. Opening the tab loads its stored config (pre-fill rows, preview state, field catalogue) once; a failure is reported instead of an endless "Loading fields…";
  - **QA pack** — language, Custom Terms switch, glossaries and the attached style guide. **The tab is hidden unless the QA pack is enabled for the installation and the person holds a seat and is on the admin's QA allowlist (D144)**, so a standard reviewer sees only Pages, Tickets, Canvas and Access;
  - **Access** — open the canvas in Jira, invite a guest.
- Archive and delete are confirmed in a modal; delete is refused while any non-seed ticket is not Done, or when the 2,000-ticket scan cannot prove the canvas empty (truncated) — the scan runs as the app so an admin's personal project visibility cannot hide another project's tickets (S3-02). The canvas's own seed ticket goes with the canvas (deleted, or marker-labelled when Jira refuses) and never blocks deletion. Deleted and archived canvases are tracked in `installationConfig` and reflected on the registry record.

**Canvas keys (D42, D93).** A canvas is identified by its key: the seed ticket key (`KAN-123`), or `c-xxxxxxxx` when no seed exists. The name is an editable label: it is shown, and two live canvases may not share one, but it never resolves a record. Every request, JWT claim and selector carries the key — `canvasId` on the wire, `permittedCanvasKeys` in a guest session, `canvasAccess` pairs for the picker. A ticket records the **label at capture** in `pin.canvas` and the **key** in `pin.canvasId`; reads match only the key, so a rename never moves a ticket and a deleted canvas is never recreated by writing to it. The launcher and every picker show one entry per key with its current label.

**A canvas exists when its record does.** The list is records-first for an admin: a canvas just created appears immediately with zero counts, even while Jira's property index is still catching up with its seed ticket. Non-admins see a canvas once a ticket they can read carries its key. **Counts are review tickets.** A canvas's ticket counts, URL list and participants come from tickets whose metadata names it. The **seed ticket** — the "Canvas created" bookkeeping ticket that establishes a canvas — is how the canvas is discovered but is **not counted and not listed**: a new canvas reads `0 open / 0 total`, its target page is listed at zero, the Tickets tab omits it, and the *View tickets* JQL link excludes it by key. A canvas name can be created only once; a second create with the same name is refused before any ticket exists, so a failed attempt leaves nothing behind.

**Card preview (D43).** The card image is a screenshot of the **top of the page**, captured locally by the reviewer's browser at the first ticket. The page is laid out narrower than the window while the sidebar reserves its width, so the clone used for the render has that reservation removed (`html` margin, body width/zoom, the fixed-widget shift) and is rendered at the full window width: the card shows the page where the sidebar was, not a strip beside it, and the live page never reflows. The capture never hides the reviewer's UI: in-page rendering omits JiraTack's chrome from the raster, and a tab capture keeps the sidebar on screen and crops or masks it out of the result. A render that exceeds ~2.5 s is abandoned in favour of the ticket's screenshot so a save is never held for a preview; the card fills its width and clips the bottom of a tall shot rather than cropping the sides; no third-party image service is used and JiraTack's own pins and overlay are excluded. It is stored on the canvas record (`thumbnail`, `thumbnailVersion: 2`) so **Clear preview** removes exactly what the card reads. If the page capture yields nothing, the ticket's own screenshot is downscaled and used instead; encoding steps down in size and quality until the data URL fits the storage cap. The canvas page shows the preview state (stored / not captured) under the title and at the top of **Fields**, with the reason recorded when an attempt produced no image.

### 8.2 Epic panel (`jira:issuePanel`, Epic condition)

- Canvases referenced by the epic, grouped by `pin.canvasId` and labelled with the record's current name, with the epic ticket count, the canvas total ticket count, and the URL count per canvas.

  The total is counted in a separate `labels = "jiratack"` scan as the viewing user, so it reflects what that user can see. That scan is cached per viewer for ten minutes, the same window as the dashboard summary: reopening or re-rendering the panel does not repeat it, so a ticket created in the last ten minutes shows in the epic count straight away but in the canvas total only once the cache expires. The total is never shown below the epic count, so a stale cache cannot render "6 of 5 tickets". If the scan fails, the panel falls back to the epic count and reports a warning; if it hits the 2,000-issue cap, the panel reports that totals may be incomplete. Warnings are shown in the panel as a warning message.

- Merges a paginated company-managed query (`"Epic Link" = <key>`) and a paginated team-managed query (`parent = <key>`), deduplicating by key. If either query hits the shared 2,000-ticket scan cap the panel warns that epic tickets may be incomplete (S3-06).

- If one query fails the other still renders, with a warning; if both fail, `INTERNAL`.

### 8.3 Issue panel (`jira:issuePanel`, all types)

- Reads the issue with `asUser()` first; a 404 or 403 means the viewer cannot browse it, so the resolver returns `NOT_FOUND`. Only after that permission check does it read `com.jiratack.metadata` via an app-identity search on `key = "<key>"` with `properties`.

- Unindexed or non-JiraTack tickets show a minimal "Not a JiraTack ticket" state.

- Otherwise: canvas name, page URL, guest identity when present, pin position and selector, the suggested text change as `Text change: Original → Suggested` when present, the newest screenshot (highest filename timestamp, falling back to the newest image) rendered from a base64 `data:` URL (fetched with `asUser()` because UI Kit cannot authenticate a raw attachment URL), "copy link to this pin", "copy review bookmarklet", and related tickets (cap 20).

### 8.4 Admin page (`jira:adminPage`)

- License status, `viewPermissionMode` (`per_user_projects` | `open`), **QA pack** availability (D51/D144 — the site switch plus the explicit **People with QA access** allowlist with Jira user search, Add/Remove and an empty default list; each allowed person still opts in per browser), **guest invitations** (reviewer, email, sponsor, status, pairings, pin count, link expiry, with Deactivate/Activate, New link, Revoke, and **Revoke guest** — every invitation for the same reviewer binding, D48), archived/deleted canvas lists. The listing tells sponsors that giving an existing guest more or different canvases means inviting them again with the same name and email and sending the new guest code for the sidebar's settings icon / **Guest code & access** popup (D126, D127, D129). **New link** creates the replacement before revoking the old invitation; a failed revoke shows a non-fatal warning while the new link remains usable (CONTRACTS §4.5f).
- **Canvas tickets setup**: an admin chooses the Jira project that hosts the canvas index ticket and seed tickets. Saving verifies Jira create metadata, creates or verifies the master index ticket, and confirms its centered pin branding before writing the setting. The master is transitioned toward Done on creation (best-effort; a missing transition or refused write keeps the create status). Failures name the master key or permission; clearing the setting performs no Jira write (D55, D56).

- Admin-only via `requireAdmin`.

### 8.5 Project settings (`jira:projectSettingsPage`)

- Enable JiraTack for the project, default issue type / priority / assignee, the hidden-status rule, console capture settings.

- Admin-only via `requireAdmin`. Per-project admin delegation is deferred; the page is site-admin-gated.

### 8.6 Guest installer page (`webtrigger-install`, public HTML)

- The guest link carries a **short code** (`?code=JT-4F9K-2XQ7`), not the invite token (D46). The page exchanges the code once and continues through the token flow, so no visible token is ever shared.
- **Code entry (D126, amended by D128).** A bare installer URL with neither `token` nor `code` opens a real code-entry page (200), not a 404: a labelled **Guest code** input (focused, monospace/uppercase), a **Connect** button, and inline status. A `?code=…` link exchanges its code automatically and hides the form behind **Connecting your invite…**, going straight to the install page with no interstitial click; only if the exchange fails does the code form appear prefilled with the server's error so the guest can correct it. A sessionless `?token=…` link with a malformed token still returns 404 (C-1).
- Two cards after the code: **Connect the extension** (install links, then *click the bookmarklet once → click the toolbar icon*; the page shows a 🟢 **Connected** dot when `window.__jiratackActiveCanvas` appears) and **Use the bookmarklet** (drag to the bookmarks bar).
- `?mode=extension` puts the extension card first and survives the code exchange. `mode=bookmark` (default) puts the bookmarklet first.
- The link is valid for **90 days**; pause, revoke and deactivation take effect immediately. Capacity is capped at 10 devices per invite.
- Safari is told the extension is unavailable and the bookmarklet may be blocked on strict sites.

---

## 9. Configuration

### 9.1 `installationConfig`

```json
{
  "viewPermissionMode": "per_user_projects",
  "projects": {
    "MM": {
      "enabled": true,
      "defaultIssueTypeId": null,
      "defaultPriorityId": null,
      "defaultAssigneeAccountId": null,
      "filteredStatusIds": null,
      "captureConsoleLogs": false,
      "consoleLogsDefaultChecked": false
    }
  },
  "deletedCanvasKeys": [],
  "canvasTicketProject": "",
  "chromeStoreUrl": "",
  "firefoxXpiUrl": "",
  "qaPackEnabled": false,
  "qaAllowedUsers": [],
  "qaInstalledLanguages": [],
  "configVersion": "sha256-hex",
  "updatedAt": 0,
  "schemaVersion": 1
}
```

- `configVersion` = SHA-256 of canonical `JSON.stringify({ projects, viewPermissionMode })`. There is no `fieldRegistry`.

- `qaPackEnabled` (D51) makes the QA pack available to the installation and is surfaced to clients as the `qaAvailable` claim together with the account's entry in `qaAllowedUsers` (D144). It stands in for the App Editions check until editions exist, and neither field is part of `configVersion` — toggling them must not invalidate client config caches; the dashboard cache checks the effective per-account answer instead.

- Project entries are merged over `PROJECT_DEFAULTS` on read, so a missing project has `enabled: true` and `filteredStatusIds: null` (the Done default, §17).

### 9.2 Read and write semantics

- A KVS read error **throws**; it does not return defaults. Returning defaults once let a transient failure be persisted back over real configuration.

- Writes go through `mutateInstallationConfig`, which reads and writes in one narrow window with up to 3 attempts. `kvs.transact()` exists and would give true compare-and-set; that remains follow-up work rather than a missing capability.

- `setInstallationConfig` merges `payload.projects` rather than replacing the map.

---

## 10. Bookmarklet UI

### 10.1 Activation

```text
click bookmarklet
  if window.__jiratackActiveCanvas === canvasId → close, exit
  else → ensure session, load pins or canvases, render
```

### 10.2 Sidebar

- Header: canvas name (or "JiraTack Launcher"), ticket count, scope badge (`View only`), **New Pin** control for write scopes, layout switch, close.

- Guest sessions show the settings icon (with the **Guest code & access** popup) and a canvas dropdown instead of the title; the form shows the invited name and email read-only, and defaults the assignee to the sponsor.

- Filter toggle: All / This page.

- **Status row (D38, amended):** below the filter toggle, `View All` and `Filter By Status ▾`. The caret opens the per-status checklist (see §17); the row stays visible whenever the canvas has tickets with statuses. In View All mode the filter button reads "(N hidden)", where N is what the stored rule holds back. See §17.

- **Compose mode** (a ticket form is open): the filter and match rows are replaced by a compact page-URL line, the ticket list collapses to one line (`N other tickets on this page`, expandable), Pin mode is removed, pin dragging is disabled, and Switch Canvas / the guest canvas dropdown are disabled until the draft is created or cancelled. The form owns the sidebar; cancelling restores the list and filters.

- The canvas seed ticket (`Canvas created`, the ticket whose key is the canvas key) is hidden from the overlay: it is bookkeeping with position `0,0`, not a pin. Identity is the key, not the summary label (S9-01): a renamed seed stays hidden, and a reviewer pin titled `Canvas created` is shown normally.

- **Match row** (only with `This page` selected, and only when the modes disagree): `Smart`, `Exact`, `Whole page`, each labelled with the number of pins it would show. The counts make the trade-off visible — "Smart 2 / Whole page 5" means four sibling URLs were merged. Default `Smart`; the choice resets on each activation and is never persisted.

- When the selected mode shows nothing but a wider one would show pins, the empty state offers a rescue button: "Show all N on this page".

- When the status rule leaves nothing on the page (§17), the empty state offers "Show N filtered tickets".

- Tickets are listed **newest first** (D45): the ticket just created is at the top of the sidebar, and within a URL group the same order holds.
- Ticket card collapsed: key, summary (truncated), status chip, priority, assignee, reporter. A ticket created with a text change also shows `Original → Suggested` with a preview switch (D35).

- Clicking a card selects the pin/card pair and scrolls both into view. Exactly one pair is selected at a time. **Selection is blue** (`#0052CC` border and ring) while the hover linkage between a pin and its card stays **red** in both directions (D76) — with both red, the card you were pointing at looked the same as the one you had picked.

- Empty state: "No pins for this canvas on this page." Write scopes add a hint about pin mode.

### 10.3 Pins

| State | Appearance |
| --- | --- |
| Default | `#FF6B6B` dot, key badge |
| Selected | white fill, `#E63946` ring, 1.3× |
| Hover | scale 1.3 with ring, and a `#172B4D` key pill above the pin naming the ticket key (D76); pending pins read `Saving…`. The pill is pointer-transparent and hides when the pin is outside the viewport |
| Pending (pin mode) | dashed, pulsing |
| Done (filtered) | `#2ECC71`, opacity 0.5; hidden unless **View All** is selected |
| Detached | cluster top-right, tooltip "Pin location lost" |

Move mode (write scopes): hold ~400 ms, **or move while held**, then drag to reposition, release → a confirmation bar beside the pin. Nothing is written until the reviewer confirms. Moving the pointer more than a few pixels while the button is down arms the drag immediately — a press that slides while grabbing a small target is a drag, not a dead click; a click remains the no-motion press (which keeps selecting the pin).

- The pin renders at the drop point immediately. The screenshot is captured at drop time and held in memory; no upload happens before confirmation.
- The bar reads `Move <KEY> here?` with **Confirm** and **Cancel**. It is anchored beside the pin (above or below, whichever fits), follows scrolling, and never slides under the sidebar. It appears once the capture finishes, so it is never invisible while clickable.
- **Confirm** uploads the screenshot, then calls `updatePinPosition`. Failure reverts the pin with a toast.
- **Cancel**, `Esc`, closing the overlay, switching canvas, or starting a new ticket discards the pending move: the previous selector and position are restored, the screenshot is dropped, and no request is sent. There is no timer and no auto-commit.
- While a move awaits confirmation, no pin can be dragged — one move at a time.
- The ghost is visual only. It lives **inside JiraTack's own overlay**, never in `document.body`: the push-mode fixed-shift pass moves *page* `position: fixed` elements that overlap the sidebar, and a body-parented ghost was treated as one and shoved 320 px away from the cursor. The drop resolves the element under the cursor using the same capture rules as pin mode (§10.4, §12.2) — a move can never anchor to `body`/`html`, an oversized box, or a JiraTack class.
- The dragged pin **keeps its presence and changes colour** (yellow, the move colour, with a ring): it is picked up, not faded out. Fading an 18 px dot to 35% opacity read as "the pin disappeared", so the reviewer lost the pin, its location and any colour change until the drop landed.
- Releasing over JiraTack's own UI (sidebar, viewport bar, a pin) abandons the move; it never reinterprets the overlay as the page.
- A confirmed move supersedes the screenshot: a new `jiratack-<key>-<timestamp>.png` is attached and the old files are kept. `com.jiratack.metadata.screenshotVersion` increments.
- When the pointer travelled more than 4 px and the screenshot attached, the app posts a comment naming the mover and time. No comment for an accidental nudge, and none when the screenshot could not be captured or attached.

### 10.4 Capture (write scopes)

**New Pin** is the only capture control. The button and helper share one shaded row: **"Pin an element, or select text to suggest an edit."** A keyboard-focusable **?** beside them opens a tooltip covering click/Enter, `Esc`, the paused page, opening a custom menu before arming, and the native `<select>` limit. Pressing New Pin arms element capture; the button fills blue, the row tints, the helper changes to "Click an element, or press Enter, to pin it. Esc cancels.", and `Esc` exits. There is no second mode (D96).

- **Pin** — cursor becomes crosshair; hovering an element draws a 2 px dashed `#1869DB` outline with a tag/id/class tooltip. While armed, one transparent shield covers the viewport above the page — ads, iframes, full-bleed layers — and below the JiraTack sidebar. No page element receives a pointer event, so no link, frame or background handler can navigate. The element under the pointer is recovered with `elementsFromPoint`. Click **or Enter** places the pin; Enter uses the last pointer position and does not click, so a custom menu opened before arming stays open. The wheel still scrolls the page; the sidebar and `Esc` stay live. A click or Enter computes selector and position, snapshots the console buffer, captures a screenshot, and opens an anchored composer at the point (D36). The composer asks for **Summary** and **Description**; **Create ticket** hands them to the sidebar and **Cancel** removes the pending pin. Nothing is written from the composer. Native `<select>` options are browser UI and cannot be pinned: pin the field and name the option in the ticket.

- **Text suggestion** — selection is a New Pin-off gesture: with the shield up the page cannot be selected. A non-collapsed selection outside JiraTack and form controls shows a small **Suggest edit** pill at the selection once the mouse is released. The precise node path of the selection is stored with the suggestion, so the post-creation preview resolves it even when the same phrase appears more than once on the page. The preview never matches text inside JiraTack's own UI, and prefers an inline match so the replacement is shown in place rather than as a box-only outline. The pill keeps the cloned range even if the page collapses the native selection, so it stays interactive until the reviewer clicks away or presses `Esc`. Clicking it opens a composer with the selected quote, the **Suggested text**, and **View on page**. The composer never auto-opens and a selection alone never marks a pin as a text change. Selections over the overlay, a form control, an `input`/`textarea`, or beyond 2,000 characters are ignored.

- The composer is anchored to the click or the whole selection rectangle (not its last line), flips above the anchor when it would overflow the viewport, and clamps to an 8px edge margin. A multi-line selection is therefore kept clear of the card. `Esc` cancels; `Cmd/Ctrl+Enter` adds to the ticket.

### 10.5 New ticket form

Compact vertical layout with a sticky top bar (`New ticket` / **Cancel**), a sticky footer (**Create ticket** / **Cancel**), and the Jira details first. The content was captured in the popover; the form carries it in and lets the reviewer complete the ticket.
**Attachment ceiling (D101).** One create carries at most ten uploaded files (`attachmentUploadIds`), plus the screenshot's own id; the recording counts as one of the ten. The form enforces the same ceiling before upload: an eleventh selection is not added and a **red `role="alert"` line** above the note names how many were skipped and the form scrolls it into view (a grey hint is a rule; skipping files is a refusal), **Attach files** disables at the limit, and starting a recording at the limit is refused with the reason (re-recording replaces the clip and needs no second slot). Every selected file and the recording can be **removed** before saving. An eleventh id that still reaches the server is refused with `VALIDATION_ERROR` before the create request reads or writes anything (the client's uploads already exist; they expire if unused). The cap exists because every id costs a chunked KVS read and a Jira attachment, all issued concurrently.

A validation failure is shown in a `role="alert"` box that the form scrolls into view — clear of the sticky action bar at the foot, not merely inside the scrollport — including when a failed save reopens the draft; the form scrolls (72vh), so an error at the bottom was otherwise invisible.

**Saving (D44).** Creating closes the form immediately: the pin becomes a **pending card** labelled *Saving…*, and the screenshot, attachments and recording upload concurrently while the Jira create runs. On success the pending card is replaced by the real ticket (key, status, links) and the reviewer carries on. On failure the overlay first checks whether the ticket actually landed (a create whose reply was lost), and otherwise reopens the form with the draft intact — summary, description, text change, captured screenshot, attached files and recording. Switching canvases waits while a save is in flight; closing the overlay does not cancel it. **An identical capture is never filed twice**: if the same canvas, page, summary and text change arrive again within 30 minutes, the existing ticket is returned and the sidebar says *Already on KEY — no second ticket was filed*. Changing the summary (or the element) files a second ticket on purpose.

1. **Assignee / Priority** — share a row when it fits; Priority wraps below Assignee when the sidebar is narrow. Assignee is the typeahead and first key field, focused when the form opens. Fallback: previous ticket's assignee → current licensed user → sponsor for guests. Priority is always visible (never inside **Additional fields**) and defaults to the last-used priority → `Medium` → first. If no project is resolved, the project control is focused instead.

2. **Reporter line** — muted `Reporting as …`, not an input; not rendered for guests.

3. **Project / Issue type** — share a row. Both default from the previous ticket (D36).

4. **Summary** — carried from the composer, editable, full-width, required marker, `0/215` counter, `aria-required`. For a text change it starts as `Text change: <original>` and stays editable.

5. **Text change** — only when the composer captured a text change (D35, D36). Its own card between **Ticket** and **Description**, with a top line of `TEXT CHANGE`, a large centered **View on page** toggle, and **Edit**; the next line wraps the red strikethrough original into the green suggested text. Edit reopens the same composer with **Save**; the form never duplicates the suggested-text editor. The original is never editable.

6. **Description** — carried from the composer, editable, full-width textarea, five rows. Optional: always present, never blocks creation, no asterisk.

7. **Attach files / Record screen** — two side-by-side buttons under the **Evidence** heading. The native file picker is triggered by the button; the input itself is hidden. In the extension, Record screen captures the current tab directly through `chrome.tabCapture` and shows **no picker**; the bookmarklet uses the browser's display picker with the current tab preselected (D37). The silent capture records **video only** — requesting tab audio kills the renderer in Chromium, so it is never asked for (D70); the display picker still offers audio because the browser asks the reviewer. If the tab path proves broken — start timeout, or the worker reporting it unavailable — the page fails fast for the rest of the session and later tickets go straight to the display picker instead of hanging per attempt (D63). `?jiratack_record=picker` forces the picker inside the extension; `?jiratack_record=probe` stops after obtaining the stream id, for diagnosis. The button becomes **Stop recording** while armed, and the recording stops automatically at 60 seconds. Captured evidence lists below the buttons: the screenshot thumbnail with Remove, selected file names and sizes, and the recorded video.

8. **Advanced** — `Additional fields` (parent `MM-123`, console output) collapsed. Parent defaults from the previous ticket and stays editable.

9. **Actions** — sticky Create/Cancel; `Cmd/Ctrl+Enter` submits from anywhere in the form.

**Defaults (D36).** For each metadata field, the newest non-empty value across the canvas's non-seed pins wins: project, issue type, assignee, priority, parent. Project falls back to the only permitted project; issue type to the last used → `Task` → first non-Epic; priority to the last used → `Medium` → first. Every default remains visible and editable; there is no silent inheritance the reviewer cannot see.

**View on page (D35, D80).** A switch in both the composer and the form, not a button. Preview only; the page is never permanently edited. The original is **replaced** by the suggested text, which carries a green background and a dotted green underline — removed words are not rendered at all, so the paragraph reads at roughly its final length instead of growing past both versions (D80). This applies whether the selection sits inside one text node or spans inline elements and line breaks: a multi-node range is extracted and replaced as a whole, so the page still shows only the proposed text and never a struck original. The page is restored exactly on hide. While a preview is on, the pin at the capture point is hidden so it cannot cover the changed words; it returns when the preview is off. The non-destructive marker plus the `old → new` bubble remains only when a range cannot be replaced safely (a stale or unusable range, or several overlapping changes). Each show re-resolves the selection from its captured anchor (path + text), so repeated previews survive a page re-render; if the phrase can no longer be found uniquely, the switch turns off with a hint instead of highlighting the wrong text.

**After creation (D35).** Tickets created with a text change store `textChange { original, suggested }` in the property. Their sidebar card shows a switch labelled with the actual `Original → Suggested`; toggling it re-previews the stored pair (scoped to the pin's selector; document-wide only for a unique phrase) and never edits the page. The issue panel shows `Text change: Original → Suggested` on one line. Absent on tickets created before this field existed.

The **Description** field is its own card; there is no separate CONTENT wrapper.

**Screenshot timing (D36, D37, D54, D61).** Both channels open the capture popover immediately and capture only after the composer's **Create ticket** is pressed. While the capture runs the sidebar shows a skeleton ticket with a live **"Preparing ticket…"** status; the composer's inputs are frozen and Cancel/Escape stay live. The skeleton lives in the sidebar because the extension hides the composer for the tab capture's clean bitmap. The form replaces the skeleton once the bitmap lands, with the screenshot already resolved or the no-screenshot warning. The extension hides JiraTack's small chrome for two frames, uses `chrome.tabs.captureVisibleTab`, and crops around the click. If that capture is slow or refused, it retries with the in-page raster on ordinary pages. The bookmarklet uses the raster directly. Pin-move screenshots follow the same rule: the extension re-captures the tab at drop time, with the raster as fallback, and the bookmarklet re-renders with html2canvas. On pages enforcing `require-trusted-types-for 'script'` the in-page rasterizer cannot run (its iframe `document.write` has no TrustedHTML), so the bookmarklet files the ticket without a screenshot and says so. The extension's tab-capture path is unaffected because it never touches the DOM; if that capture also fails on such a page, the fallback raster fails closed and the same no-screenshot warning remains. No Trusted Types policy is installed in the host page.

| Field | Notes |
| --- | --- |
| Project | Home project first (the canvas's seed project when you may create there), then the last-used project, then the only permitted project; free text when the list is `"*"` |
| Issue type | Loaded per project; default = last-used → `Task` → first non-Epic type |
| Assignee | Typeahead; defaults to the previous ticket's assignee → the current licensed user → the sponsor for guests; guest tickets must target a licensed user |
| Priority | Always visible beside Assignee when the row fits, wrapping below when narrow; defaults to the previous ticket's priority → `Medium` → first |
| Reporter | Muted line, not an input; not rendered for guests |
| Summary | Carried from the composer; 215-character input limit with counter; `[JiraTack]` prefix added by the server |
| Description | Carried from the composer; plain textarea, converted to ADF — not a rich-text editor; optional |
| Text change | Conditional on the composer capturing one; standalone card with `TEXT CHANGE`, a large **View on page** toggle, **Edit**, and a wrapping `Original → Suggested` line; preview only; stored in metadata for the card switch |
| Additional fields | Collapsible: optional parent key (`MM-123`) and console output; parent defaults from the previous ticket |
| Your Name, Your Email | Guest sessions only; **read-only**, prefilled from the invitation |
| Attachments | Screenshot thumbnail, selected files, recorded video below the two buttons |
| Screenshot | Visible thumbnail with remove (pre-existing control) |

- Validation is inline where it belongs: a short Summary shows an error under the field and returns focus; a missing project/issue type or a malformed parent shows the error above the actions and focuses the offending control. Description is never required.

- `Esc` cancels from anywhere in the form. Cancelling while a preview or composer is visible restores the page first.

- Parent key is validated against `^[A-Z][A-Z0-9_]+-\d+$`.

- On success the pin renders optimistically and the canvas is re-fetched once to hydrate the real record.

- If the ticket was created without metadata, the toast says the pin could not be saved.

- While the form is open the sidebar is in compose mode (§10.2): Pin mode, pin dragging, Switch Canvas and canvas switching are disabled, so a draft cannot be replaced without an explicit Cancel.

---

### 10.6 QA panel (D51)

A workspace docked to the right-hand edge (D53), available only when `qaAvailable` is true — the site QA pack is enabled and the person is on the admin's explicit allowlist (D144). Allocated users see it by default in this browser and may hide it in extension options; guests never see it. A removed user's UI hides on the next session exchange/refresh, while the server refuses their next QA action immediately (config cache ≤30s). Each tool row's primary action is **Scan** (becoming **Open ticket** once submitted), not Run; it opens the wizard, where ticket details are defined before scanning (D141). Every row uses one consistent geometry: the tool name top-left, **Scan / Open ticket** top-right, and wizard-state/finding-count badges with the ticket key on a status line directly under the name (hidden when there is nothing to show). A small state badge shows **Draft**, **Reviewed** (scan run without a ticket) or **Submitted**, and only a submitted row is tinted (light success wash) with its ticket key link. Selecting a tool or its button gives it the whole panel as its workspace with **← All tools** returning to the list (D82/D125). The wizard inside the workspace has two slim toggleable accordions with one-line inline summaries — **1. Ticket** (reopening as **Review ticket** in review mode) and **2. Scan** — and a text-style **← Back** at the top that returns one step without losing the draft; focus lands on the scan heading after a scan and on the summary when Review opens. At the top of the wizard, under **← Back**, a helper paragraph starting **Create a QA ticket in three steps:** walks through the flow: **1)** fill in the ticket details and choose **Continue to scan**; **2)** run the scan, then use **Add to ticket** on findings to include (**Leave as is** keeps the rest out); **3)** open **Review ticket** to check the description and attachments, then **Send to Jira** (or **Update ticket**). **Ticket** is a form like the pin ticket tool: Project (selected from the user's projects; selecting it queries Jira once per session/project for issue types and the epic type), Parent epic (`None` / `Existing epic` / `Create new epic` — only offered when the epic type needs nothing beyond summary/assignee, otherwise the panel tells the reviewer to create the epic in Jira first), Ticket type, Summary, Assign to (assignable-user picker), Priority and the selected type's other common required fields (text, number, date, single/multi select, labels, user), all cached per session per project/type. A required field JiraTack cannot set is named in plain language and blocks **Send** with an explanation rather than failing at submit. **Continue to scan** validates the definition, saves the draft and closes Ticket to open **Scan**; no Jira issue exists yet. **Scan** has **Run scan / Rerun scan** (and Cancel while running); the findings UI is unchanged — severity tinted rule-group boxes with sticky informational headers, outlined issue cards, `Locate on Page`, `Hide Sidebar`, filter chips, `More below ↓`, and the detail bar — and **Add to ticket / Remove from ticket** and **Leave as is** remain exactly as before but now stage findings into the draft instead of writing to Jira. The decision line pre-submit reads `N findings staged for this ticket`; post-submit unchanged reads `N findings on KEY`, and changed staged set/fields reads `N findings staged for update on KEY`. A sticky **Review ticket (N staged)** (or **Review changes**) button sits at the foot of the scan accordion; with nothing staged the scan shows the simple message `Reviewed for <tool name> — no findings` (or `— no findings to send` when findings exist but none are staged), an optional **Create a review ticket** link and the row's **Reviewed** badge, with no Submit or tint. **Review ticket** closes Scan and reopens Ticket in review mode: the ticket fields, an auto-generated **Description** (rule/section statement first, then individual elements, grouped as the ticket body will be) rendered in an editable textarea, and **Attachments** (page screenshot auto-captured plus a file picker). Editing the description marks it `Edited by you`; if staging changes afterwards an explicit prompt asks `Findings changed after you edited this description. Regenerate from findings?` with a **Regenerate from findings** control, never a silent overwrite. **Send to Jira** creates the ticket once and clears the draft; **Update ticket** updates the same recorded ticket (including reopening a submitted tool, whose fields are loaded back from the saved wizard state) instead of filing a duplicate. Attachments upload **after** the ticket exists: a failed upload shows a warning with **Retry** and never blocks submission. On submit the row is tinted and shows **Submitted**, the key link and **Open ticket**. Drafts (ticket definition, staged set, edited description, scan time) persist server-side per account+canvas+page+tool so closing the panel or reloading restores Draft/Reviewed/Submitted state and the form itself. The workspace's primary **View Ticket** button beside the tool title opens the read-only overlay showing the actual Jira ticket from `qaGetTicket` (summary, status, assignee, reporter, priority, type, project, labels, updated, plain-text description, *Open in Jira ↗*, loading/error/retry) and the staged/on-ticket findings grouped by rule/section; a **← Back** text control sits at the top of the overlay header (no bottom Done), and its old destination controls are gone. Copy-diff shows one ticket tab per comparison ticket. The header carries the **QA tools / Tickets** switch, **Wide / Restore** and close only — not a pixel-size readout — and a summary strip at the foot counts tools and findings in both modes; the tool list keeps quiet count badges (`5 findings`, `Clean`, `Failed`) separate from the wizard state badge. When the gate is closed for a reason the reviewer can act on, the sidebar shows a **QA tools — open settings** hint in the same place as the switch, with the reason as its tooltip; clicking it opens the extension's options page, because the extension's ID differs per install and cannot be named in a URL (D77). Opening it replaces the ticket sidebar; the **QA tools / Tickets** switch sits at the top of both views, so switching never means hunting for a button, and there is no floating launcher. In a tool's workspace the bar carries **← All tools**, the tool title, its meta line (`14:32 on example.com/pricing`), **Hide Sidebar** and the single primary **View Ticket** control; the scan headline remains its first claim (`24 misspellings`) with **Details** holding provenance (places, blocks, skipped names, Custom Terms count, dictionary and word counts; D86). Findings sit under `FINDINGS · n`; **filter chips appear only when they narrow something** — more than one severity, or a decision that makes a second list. A finding is a wrapped outlined card inside its rule group (D140), carrying its number where the tool numbers page findings (spelling), the finding and its full context, with accessible names from row label/selector and actions on their own row below; spelling's context now wraps in full instead of truncating to one line (amending D86). **Add to ticket / Remove from ticket** and **Leave as is** are always visible; spelling also has **Not a problem** naming *Ignore on this canvas* and *Add to Custom Terms*. **Locate on Page** is a pressed toggle: it scrolls and outlines an accessibility element or large-asset image (drawing just outside the element with no fill, and the label clear of it); a second click on the same row clears the outline, and clicking another row moves it. **Esc** clears the highlight first and closes the detail bar second (D143). The dock is never hidden for an ordinary in-flow element: only when the post-scroll measurement shows the element genuinely cannot sit beside the dock does it auto-hide behind **Show Sidebar**, with a top-centre status toast explaining the hide and a visible bottom-right **Show Sidebar** restore. **Hide Sidebar** manually releases the reserved page width and fixed-widget shift. **Selecting a spelling finding starts the review**: its row is outlined in the list and its mark strongest on the page, `←`/`→` move, `A` adds, `I` ignores and `Esc` ends. The **detail bar** at the foot shows the selected finding in full (sentence, position) and carries movement, not row actions; it belongs only to a tool workspace, and returning to **← All tools** clears the selection and hides it (D141). In a workspace the result column fills the height left between the workspace bar and the detail bar and scrolls as one block: the headline, Details, coverage note, decision line and FINDINGS/filter strip scroll away, while each accessibility rule header sticks to the top within its rule group; the detail bar can shrink and scroll on a short window, and the footer stays fixed without clipping or overlapping. **Tickets** returns, and closing restores the sidebar. The dock overlays the page and never reflows it; closing/re-initialising removes only JiraTack nodes and classes, leaving `<html>` and `<body>` in place.

- **Tools are listed alphabetically** (Q9), all eleven implemented tools, each with its own wizard state: *Draft* (definition saved, no scan yet), *Reviewed* (scan run without a submitted ticket) or *Submitted* (tinted row with key). An untouched tool says nothing beyond its **Scan** button and is never shown as clean; a tool running shows *Running… n s* and can be cancelled.
- **Run per tool**, with a **Cancel** that stops waiting immediately: the scan may finish in the background, but its result is ignored and never rendered.
- **Results are rows, not a blob.** Each row carries its severity, and the panel offers filters derived from what actually came back (All, errors, warnings, suggestions, unverified). Rows are capped at 50 per filter with an explicit "…and N more".
- **Add to ticket and Leave as is stage the finding into the wizard draft** (D125). Add to ticket puts the finding in the staged set and becomes Remove from ticket; flipping it off removes it. Leave as is accepts it as-is (stet) and removes it from the staged set; flipping Leave as is off reopens it. Neither toggled is open/undecided, and toggling Add on a stetted row clears the stet. No Jira write happens until **Send to Jira** in review. Decisions remain the reviewer's own (`kept`/`stet` semantics, per-account storage) and survive re-runs because findings have stable keys. When no canvas is open the panel shows an "Open a canvas first" notice explaining that QA tickets and decisions are tied to a canvas and page, disables **Scan** (and opening a tool wizard), and disables triage, because decisions are keyed by canvas and page. A decision that fails to save says **not saved** with the reason. The decision line states staged findings (or on KEY after submit), left as is, and hidden by rule.
- **Review queue:** batch tools offer a quiet *Review* control in the decision line that walks the open findings one at a time with `K` staging into/out of the ticket, `S` Leave as is, `M` mute the rule, arrow keys to move, `Escape` to stop; it does not repeat the open count already in the headline. Only one queue runs at a time, so a key never lands on a tool the reviewer is not looking at. The decision line itself omits `N open` while nothing has been decided, because the headline and findings label already carry the total.
- **Muted rules** are a reviewer-level decision: the rule's rows hide, the decision line says how many, and *Unmute* restores them.
- **Shared ignore list (Q17).** Stetting the same term twice offers to add it to the canvas ignore list — a shared write, so it asks first and says who it affects. Ignored terms are filtered out of later scans, and the tool reports how many were ignored rather than silently returning fewer findings.
- **Each result records when and where it ran** (`14:32 on example.com/pricing`), and says "another page" when the page has changed since, rather than passing stale findings off as current.
- **Accessibility (WCAG 2.2, D115/D117/D119).** axe-core runs WCAG 2.2 A/AA in the extension's isolated world. The headline counts **elements across rules** (`5 elements across 2 rules`; clean: `No automated accessibility issues found`, with a manual-review caveat) so it matches the rows. Each rule is one **group box**: an informational header strip sits flush inside the top of the box, and every affected element is its own outlined **issue card** below it, separated by a small gap. The box is colour-coded by the rule's status: the header carries a light severity wash (red for error/serious, amber for warning/moderate), the box interior a fainter tint of the same family, and the outer border is a darker severity-coloured line; the white issue cards sit above the tint with a stronger neutral border. The severity text label remains the precise level, so colour is redundant rather than the only signal. The header states the plain-language title with the element count (`Text contrast too low · 3 elements`, plus current on-ticket/left-as-is counts when decided), a text-only impact marker (Critical/Serious/Moderate/Minor over the error/warning mapping), aggregated shared evidence for the rule (e.g. `Contrast 4.38:1 and 3.34:1 · needs 4.5:1`), and the WCAG success criterion and level with a *Learn more ↗* link (`aria-label` says it opens axe documentation in a new tab). It is informational only — there is no group action; ticket changes are on the issue cards. Severity is stated once per rule. Each issue card leads with a human label (visible text / aria-label / alt / title, or a plain explanation when a name-required rule has no usable name), a wrapped reason line with colour swatches beside hex codes (contrast ratio, expected ratio, colours and text size; for label-in-name rules the visible text vs. accessible name; otherwise axe's failure summary), a single muted truncated monospaced selector, and per-node **Locate on Page / Add to ticket (Remove from ticket) / Leave as is** actions with distinct accessible names from the row label, selector and rule. Facts are never hidden behind native `title` tooltips; the reason wraps in full, and the full selector remains in the detail bar, the accessible name and the ticket. **Locate on Page** (or clicking the row) toggles a post-scroll outline and scroll to the element; it auto-hides the sidebar with a floating *Show Sidebar* control and status toast only when the settled element genuinely cannot fit beside the dock (D143, amending D117), preserving the workspace and run; a selector that cannot be located says so instead of failing silently. **Hide Sidebar** is also available directly in the workspace bar; hiding releases the reserved page width and fixed-widget shift so the page uses the full width again, and *Show Sidebar* restores the same workspace and layout. Per-node decisions are preserved (Q15), with stable keys of rule + selector + occurrence. **Details** holds axe-core version, rules run, tags scanned, `Manual review: N elements (not counted above)` and any truncation note; the warning line under the header is a single muted coverage sentence (`Coverage: N elements need manual review (not counted above).`), never a list of rule descriptions, and **incomplete** axe results are reported as elements needing manual review, never as violations. The accessibility subtask body groups by rule title with rule id, WCAG, impact, help and fix, and lists each element's label, selector and reason. The QA dock itself is part of the page scan and must not be reported as a finding. When the findings list has more rows below the fold, a `More below ↓` scroll cue appears at its foot; row buttons meet the 24 px minimum target size (28 px here).
- **Copy diff compares copy against a reference document.** The reference is pasted or loaded from `.txt`/`.md`; a page selection narrows the target, otherwise the whole page is used. **"+" adds another comparison and Run diffs all of them**, so several revisions land in one result set; each comparison keeps its own label-separated staged findings and ticket (D125), so each stays separately ticketable. Comparisons live for the page session only.
  - **Sections align by word overlap, not document order**, because a briefing document's section order is not the rendered order. Sentences inside a pair align in order, and each changed sentence is one row.
  - Like Accessibility and Common grammar (D135), findings are grouped by rule (**Wording differs** / **Capitalisation only**) in a severity-tinted box with a sticky header (rule label, difference count, severity chip and rule description) and wrapped outlined issue cards. Each card carries **Current** and **Proposed** lines with changed words marked; the lines sit side by side when the panel is wide enough and stack full-width when narrow, wrap in full without a squeezed text column, and **Add to ticket (Remove from ticket) / Leave as is** sit on their own row below. The comparison section is shown as subtext when a result spans more than one section, and the headline reads `N difference(s)`.
  - Identity is (sentence on the page, expected sentence), so a re-run or a second comparison proposing the same change keeps its decision, and two references that disagree about a sentence produce two rows rather than one arbitrary answer.
  - Comparison is **case-sensitive** with a casing-only difference reported as its own muteable rule; whitespace is always normalised. A section that does not closely match the page, or is much longer than it, is reported as a warning instead of being diffed as if it were valid.
  - A reference section with no page counterpart becomes a **not on this page** row. Extra page blocks are counted in a note, never raised: navigation and footer copy legitimately omit themselves from a briefing document.
  - **View on page** draws **every** difference that is not left as is, word by word, and collapses the panel so the page is visible. A paragraph with three changed sentences shows all three. Leaving a difference as is removes its marks immediately; clicking a row scrolls to that difference. The filter chips above the rows read `All (n)`, `Warnings (n)`, `To add (n)` and so on, and narrow the list to that status or decision.
  - The copy diff task for each comparison groups its **ticket findings** by document section — current sentence to proposed sentence, changed words marked, with the comparison label in the summary — states how many were left as is, and says the expected copy came from the reviewer and was not verified by JiraTack.
- **Large assets (D138).** Each loaded image is checked for dimensions and weight; each `(image, rule)` pair is its own finding, so one file can appear under both rules and be triaged independently. Findings are grouped by rule — **Oversized image** (Dimensions) and **Heavy image file** (File weight) — in severity-tinted boxes with sticky headers (rule label, asset count, Warning chip, category and rule explanation) and wrapped outlined issue cards. Each card leads with the **filename**, then the full reason and named fix, with the asset URL as its truncated selector (the full URL is in the detail bar and ticket), and **Locate on Page / Add to ticket (Remove from ticket) / Leave as is** on their own row below the text. **Locate on Page**, or clicking the card, toggles the outline and scroll to the actual `<img>` on the page (with the filename as its label), and auto-hides the sidebar only in the genuine post-scroll covered case with the toast and **Show Sidebar** restore (D139, D143). The headline reads `N issues across R rules`.
- **Remaining QA tools findings UI (D140).** Network failures, Link checker, Page hygiene, Style guide, Readability, Missing assets and Spelling use the same severity-tinted rule boxes with sticky headers (rule label · count, severity chip, category and explanation) and wrapped outlined cards as Accessibility (D135/D137/D138), with actions on their own row and full context wrapping. Each tool keeps its existing headline wording and groups by its own rules: Network by **Client error (4xx)** / **Server error (5xx)**; Links by classification (**Broken link**, **Server error**, **Rate-limited link**, **Unreachable link**, **Timed-out link**, **Unverified link**); Hygiene by each rule (Missing page language, Duplicate id, Skipped heading level, Deprecated element, Inline event handler, javascript: link, Unlabelled form field, Broken in-page anchor); Style guide by **Colour / Font / Font size outside the style guide**; Readability in one **Hard-to-read block** group; Missing assets by **Missing image / Missing media / Missing stylesheet**; Spelling in one **Misspelling** group. Cards lead with the asset filename (assets), URL (network, links), token value (style guide), message (hygiene, readability, spelling) or href, with the reason/worst sentence and selector where one exists; the detail bar, review queue, marks, Not a problem menu and ticket staging are unchanged.
- **The workspace survives a navigation** (extension). While the QA dock is open the extension re-injects the overlay after each page load, **on the canvas it was opened with** — the page's own config, kept per tab, and in launcher mode the canvas the reviewer selected (a choice, not part of the enrolled config), so a resumed review never falls back to *Select a canvas to start*; and reopens the dock; the most recent run is kept with the URL it came from, so returning to that page shows it again with its original time. Rows never cross URLs: on a different page the dock is open but the tools are `Not run`. Only the latest run per tab is kept, so running a second tool replaces the first. If a ticket was created in the five minutes before the page changed, the resumed overlay names it, because a lost confirmation otherwise reads as a failure and gets filed twice. Closing the dock — or the overlay — ends this.
- **Width** opens at 480 px in the QA dock and 320 px in the ticket sidebar; each drags between 320 and 90% of the viewport and is remembered separately. A **Wide / Restore** button switches to the widest size in one click for a side-by-side diff; the maximised width is not persisted, so the next visit does not open over the page. The panel floats; it does not reflow the host page.
- The panel collapses to a **corner icon** in the lower right, offset left of the sidebar when it is open, carrying the number of findings to add. Closing the panel **keeps an on-page preview running** — closing is how the reviewer gets the page back — and turning a preview on collapses the panel to that icon.
- **Tickets are defined per tool in the wizard, not in a canvas-wide container** (D125). Each tool's draft holds its own Project, ticket type, required fields, Parent epic and Assign to, so Accessibility can target an accessibility project and Spelling a content project without sharing a destination. The definition is saved with the draft per account+canvas+page+tool and is not sent to Jira until a finished, reviewed scan is submitted. The legacy canvas container/round endpoints remain server-side contracts for existing tests only; the UI no longer shows a container sheet or container/round/bind/destination language.
- **Style guide scan (D91).** The tool compares a page's colours and font families with the **one style guide attached to the canvas**. Guides are installation-wide objects, created and edited in **QA settings** (name, colours, fonts) by an admin or a QA seat holder, and attached to a canvas from its QA pack tab; a guide shows how many canvases use it, and edits apply to all of them. A guide in use cannot be deleted. There is one guide shape; a canvas either has a `styleGuideId` or it has none. The extension is unchanged — `getStyleGuide` still answers `{ colours, fonts }`.
- **Spelling follows the same wizard.** One row is one finding: *Add to ticket* stages it into the spell-check draft and becomes *Remove from ticket*; *Leave as is* is the opposite review state and removes it from the staged set if present; *Not a problem* keeps Ignore on this canvas and Add to Custom Terms. The first Add stages a finding (the row then shows the draft/Reviewed state); Jira is written once at **Send to Jira**, and reopening a submitted ticket updates that same key.
  - Staged findings are stored server-side in the wizard draft; the ticket body is built from that staged set at submit. Removing the last staged finding before submit still allows the reviewed ticket to be sent (empty body/`No spelling suggestions at this time.` on an explicit review ticket), and submitting a submitted ticket with no staged findings keeps the ticket with the empty body rather than deleting it.
- **Common grammar (D134).** 24 high-confidence rules grouped by kind (spacing/punctuation, repeated words, capitalisation, contractions, homophones, articles, word choice), each naming a suggestion where one exists. `compromise` supplies part-of-speech context only for the homophone rules: “Their car is red” stays clean while “Their going home” suggests “They're”, and “They're booking process” suggests “Their booking process”; `its`/`it's` and `your`/`you're` follow the same context rule. A structural dotted-token guard keeps credentials, degrees and initialisms out of the punctuation rules (`M.D.`, `Ph.D.`, `B.A.`, `U.S.News`, `J.K.`, `Dr.`, `e.g.`, `p.m.`, `One.Two` still flags); URLs and domains (`example.com`) are not treated as sentence breaks or missing spaces, and a/an agreement handles silent-h (“an hour”) and consonant-sound vowel exceptions (“a user”). Findings carry the matched phrase, sentence and suggestions, keyed by sentence plus phrase. Like Accessibility, grammar findings are grouped by rule in severity-tinted sticky-header boxes (with the rule label, count, severity chip, category and description) and rendered as wrapped, outlined issue cards with full sentences and actions on their own row, rather than flat squeezed rows; the headline reads `N issues across R rules`. Curated style rules (passive voice, weasel words, clichés, wordiness, adverbs; passive off by default) and per-canvas rule toggles remain to be built. `lintText(text, { rules })` already accepts per-rule boolean overrides.
- **Custom Terms**: words the site treats as correct, installation-wide. Add one from a finding's menu, by typing it into the dock's **Custom Terms** box (a word the page never flagged — a product name known in advance), or from **QA settings** (dashboard → QA settings), where the list is also imported from CSV and managed; each entry records who added it and when. **Adding is open to any QA-seat holder; removing or bulk-importing is admin-only**, because those are the writes that change what everyone sees and can bring a hidden flag back (D89). A canvas only switches the list on or off. The canvas page also holds the switch and the list; the dock shows a read-only `Custom Terms (n) · off` summary, so there is exactly one place to change them. A canvas **switches the list on or off** (default on); the list itself is shared, so switching it off for a run shows every flag and deletes nothing.
- **Language** is per canvas: `Auto` follows the page's `lang` attribute and uses English only when the page declares none. An explicit language can be chosen on the canvas page. **English (US), English (UK) and Spanish are bundled** (D79, D88); other free dictionaries — French, German, Italian, Portuguese, Dutch, Polish, Swedish, Danish, Norwegian, Czech, Romanian, Catalan, Hungarian and Turkish — are available from the pinned catalogue (D94). `en-GB` keeps its region; other `en-*` locales use the US list.
  - **A missing dictionary is offered, not faked.** When `Auto` resolves a language the installation does not have, the QA dock states `Language: French (detected) · no dictionary` and offers **Download French dictionary** for the current page. The extension fetches the pinned `.aff`/`.dic`, checks its size and SHA-256, parses it off the page thread, proves it knows twelve everyday French words, and runs the scan. The pack is temporary: it lives for that page/session and is not written to installation state.
  - **Permanent dictionaries live in QA settings.** An admin can install any catalogue language for the whole installation; pages then fetch it automatically on first use, with no prompt. Removing one is refused while a canvas explicitly selects it. Bundled languages need no installation.
  - **No uploads, no paid service.** There is no customer dictionary upload. Dictionaries are data, fetched from their free published source at the moment they are needed and cached by the extension; Forge stores only the catalogue and the installed codes, never the megabytes. A page in a language with no dictionary and no download is **not checked** and says so — it is never run through English.
  - The English list is the official SCOWL `en_US` plus a small build-time **supplement** of modern vocabulary the base lacks (its per-stem affix flags leave words such as `transformative`, `scalable` and `onboarding` unknown); the supplement is plain words, so it cannot make a misspelling correct, and `scripts/lexicon-score.mjs` keeps that claim measured against a fixed typo list. Spelling runs in one dictionary at a time, parsed in the extension's offscreen document (never the page's main thread, which a large dictionary would freeze) and built on first use; accented Latin letters are words (so `España` and `niño` are checked, not skipped).
  - **Suggestions are bounded, the scan is not.** `suggest` is far slower than `correct` (320 unknown words took 83 seconds in a benchmark), so a run stops computing suggestions after 1.5 seconds or 500 words and carries on checking every word. The finding still names the word; only the "→ …" list may be absent on a page with hundreds of unknown words. The scan itself is never cut short by this.
  - **Only prose is checked.** The text tools read text nodes, not `textContent`, so a `<script>` body, a `<style>` block, a `<noscript>` lazy-image fallback (raw markup once scripting is on) and code samples are not prose. Addresses are removed before scanning: URLs, e-mail addresses, bare domains (`Einsteinmed.edu`), file paths and filenames are not words a dictionary can judge. Text is read as **boxes, not as a character stream**: a block boundary or a line break separates words, so a link label and the headline beneath it are two words rather than one, while a word split across inline markup stays whole. This is why a `<picture><source srcset="/static/…">` fallback no longer produces findings for `srcset`, `picture` or the path segments; a visible typo in the same paragraph is still found.
  - **The whole page is checked, in batches.** Text is extracted up to 10,000 blocks (the summary says `rest of page not checked` if the page is longer) and scanned 150 at a time, with the row showing `Running… 450 of 812 blocks · 9,120 words · 12s` and a 30-second timeout per batch. A batch that fails stops the run with how far it got (`checked 450 of 812 blocks`), because a short result must not look like a complete one. Findings from later batches are marked and numbered exactly like the first, and the summary states the coverage (`6 misspellings · 608 blocks`).
  - **A dictionary that does not match the page is named, not used.** Before any text is checked, the pack must know most of twelve everyday words for its code (`que`, `les`, `des`, `une`, `est`…). If it does not, the run **stops** with the words it does not know (`This French dictionary does not know "les", "des", "pour", "une" — it looks incomplete or mismatched. Re-upload a full French dictionary`). That is the difference between a mis-set language, a mismatched `.aff`/`.dic` pair and a page full of typos. After the first batch, more than 40% of the page's distinct words missing from the dictionary stops it too (`This page does not look like it is written in English: 74%…`), with *Dictionaries…* as the remedy.
  - **One row per word, every place marked.** `des` appearing in fifty blocks is one row — `"des" → das, dés, dis · 50 places` — and fifty numbered marks. The list is what a reviewer works through; the page is where they see it. The summary says `12 misspellings · 403 places · 326 blocks`.
  - **Names are not findings.** A capitalised word in the middle of a sentence (`Bart De Wever`) is a proper noun, not a misspelling, and so is a sentence-initial capital followed by another capital (`Gérard Depardieu renonce`). The summary says how many were skipped (`· 2 names skipped`). A lone sentence-initial capital (`Teh cat`) is still checked, because that is where typos hide — but a name followed by a credential (`Lisa Y. Follett, DO`, `Hertzberg, MD`) is a name, because `DO` and `MD` are shorter than the tokeniser's three-letter minimum and would otherwise make the name look like the only capital in its sentence.
  - **Elisions and compounds are checked part by part.** `l'une`, `n'est`, `s'impose` and `France-Turquie` are several words to a dictionary; the token is correct when each part is. A capitalised unknown part makes it a name (`d'Olechky`), not a misspelling.
  - **The row states the dictionary and the coverage after the run**: `13:41 · / · French · 84,172 words · 3,204 blocks · 41,920 words checked · 1,204 names · 8% unrecognised`. Above 15% unrecognised the tool also warns that the dictionary may not cover the page, with *Dictionaries…* as the remedy. A long headline link outside navigation (a news teaser) is prose and is checked.
  - **Marking is capped, scanning is not.** The page is read to the end whatever it finds; up to 800 places are drawn on it and the panel says `Showing the first 800 of 2,000 marks`. A mark that cannot be located (a word split by inline markup, a block re-rendered mid-run) is counted in the note rather than dropped silently.
- **Per-page override.** In the dock, *Dictionaries…* lets the reviewer choose the language and the glossaries for **this page** without changing the canvas: the chip then says `(manual)`, and *Canvas defaults* resets it. It is reviewing, not configuring — the canvas setting is untouched and the override ends with the page.
- **Glossaries** are word lists with a per-canvas switch, checked before the dictionary: provided ones (Medical, Legal) and **custom glossaries** uploaded in QA settings (one word per line, or a `word` CSV; 5,000 words and 1 MB). The dock shows `Glossaries: Medical` when one is on. The packs shipping now are **samples** that prove the pipeline; a release pack needs a licensed, versioned source.
- **A term Custom Terms lists is suppressed, not silently forgotten.** The tool row says `N skipped by Custom Terms · show`; `show` lists the word, who added it and when, with **Remove** to bring the finding back immediately. While the audit is open, those words are drawn on the page in **neutral grey**, never red: grey means suppressed, red means defect. The task body also records `Skipped by Custom Terms: …`, so the exclusion is visible to whoever reads the ticket.
- **Every spelling finding is on the page while the tool is open**, marked with a light red box, a dotted outline and a number matching its row. The marks follow the filter, and the numbers are the run's: filtering hides a row and its mark without renumbering what is left. If a page re-render invalidates a stored position, the mark is found from its sentence and then the word, so the finding is not silently lost.
- **Clicking a row reviews it in place**: the dock's footer shows the finding's number, word, sentence and position (`2 of 6`), with `Add to ticket`, `Ignore word`, prev/next and `Done`. `A` adds, `I` ignores the word, the arrow keys move, `Esc` leaves. The tool's name carries the same keys as a tooltip. The row under review is drawn strongest on the page.
- Rows carry **what to look for, not a selector**: the suggestion, `62% down this page`, and the sentence around the word. Blocks nobody can see — `display:none`, `visibility:hidden`, zero opacity, no layout box — are not scanned, and the summary says how many were skipped.
- **QA settings** (dashboard) is where the installation-wide things live: Custom Terms, languages (including uploads) and glossaries (provided and custom). The canvas Words tab only chooses: language, Custom Terms on/off, which packs. A language upload is checked before it is stored: the browser parses the pair, and the pack must know most of a dozen everyday words of the language its code claims (a French pack knows `que`, `les`, `des`…), so a mislabelled or truncated dictionary is refused at upload instead of surfacing as English suggestions on a French page. The files are decoded using the encoding the `.aff` declares (`SET ISO8859-1` is common in older packs) and stored as UTF-8; reading them as UTF-8 regardless corrupts every accented word, which reads as a bad dictionary.
- The **filter has its own boxed panel**, and the open tool is tinted, so the current selection is obvious among eleven rows.
- **Ticket hierarchy.** Each QA tool creates its own ticket (Task by default, or whatever ticket type the reviewer selects / the project requires) from its reviewed wizard definition; copy diff creates/updates one ticket per comparison label, with the label in the summary/body per ticket. There is no sub-task hierarchy and no automatic canvas-wide epic: the optional Parent epic is `None`, an existing open epic of the same project (listed without completed epics) or `Create new epic` only when that project's epic type requires nothing beyond summary/assignee (otherwise the reviewer is told to create the epic in Jira first). Assignee, priority, labels, dates and other required options are set on the ticket itself.
  - The Jira ticket is **created once on first Send to Jira** and **updated in place** when the same submitted tool is reopened and changed (including on update from the same key); nothing is written during staging or scanning. Required fields are validated before Jira is called; unsupported required fields are named and block Send. The response and saved wizard state resolve a newly created epic to the existing-epic key for subsequent updates. A created parent epic is recorded before the task loop so a retry after a mid-loop failure reuses it instead of creating a duplicate; a Jira 429 during the group loop surfaces as `RATE_LIMITED` with its wait so the reviewer can retry, and the epic record is cleared once the submit succeeds (S2-02). A single submit may touch at most 30 ticket groups (one per tool, or one per copy-diff comparison label); more is refused before any Jira write (S2-09).
  - Summaries carry the page and tool, never a count: `[/cancer-center] [Copy diff]: Marketing brief` (`qaTaskSummary` default, editable by the reviewer). Generated descriptions put the global rule or section statement first, then individual elements as `qaTaskBody`/`qaBodies`; a hand-edited description is submitted verbatim.
  - The **View Ticket** overlay reads the current ticket from Jira through `qaGetTicket` and shows its actual summary, status, people, priority, type, project, labels, update time and plain-text description with an *Open in Jira* link, then the ticket link(s) — one per work item, one selected by default with a switcher for copy-diff comparisons — and the staged/on-ticket findings grouped by rule or section. A ticket not recorded for this page is refused before Jira is read. Its header has a **← Back** text control at the top and no bottom Done; destination controls are not shown (the wizard owns the definition). After a reload the panel restores drafts and submitted ticket states from `wizard` in `qaGetTickets` (including each work item's label), so Draft/Reviewed/Submitted rows and the form reflect the server rather than local memory.
- **The QA scan wizard state and draft are server-side** (D125). Drafts are keyed per reviewer account+canvas+page+tool and hold the ticket definition, staged findings, skipped words, reviewed description/edited flag and scan time; submitting clears the draft. Submitted state is keyed canvas+page+tool+label and records the real ticket key, definition, staged set and reviewed description. Attachments are captured in review (auto page screenshot + file picker) and uploaded to the ticket through `qaAttach` only after the ticket exists; failures warn with Retry and never block submission.
---

## 11. Authorization model

Per-operation, server-side. Hiding a control is never the control (D19, D21).

| Operation | Authority | Enforced by |
| --- | --- | --- |
| `get/setInstallationConfig` | Jira site admin | `requireAdmin(context)` |
| `get/setProjectConfig` | Jira site admin | `requireAdmin(context)` |
| `list/revokeCanvasToken` | Jira site admin | `requireAdmin(context)` |
| `deleteCanvas`, `archiveCanvas` | Jira site admin | `requireAdmin(context)` |
| `createCanvas` (resolver) | Jira site admin | `requireAdmin(context)` |
| `createCanvas` (web trigger) | Jira site admin | `requireAdminClaims(claims)` — `isAdmin` claim |
| `generateCanvasToken` | Seat holder | Seat check at issuance |
| `generateUserToken` | Licensed user, else `view` | Seat check at issuance |
| `generateGuestToken` | Seat holder | Seat check at issuance |
| Dashboard | JiraTack seat holder | `LICENSE_INACTIVE` without a seat (S3-05); Jira's own permissions via `asUser()` for tickets |
| Epic panel, issue panel | Any Jira user with project access | Jira's own permissions via `asUser()` |

**Why the split.** The dashboard and panels are legitimately open to every logged-in user, so page-level `access` scopes cannot be the control. Web triggers have no user identity, so admin rights are resolved at issuance and carried as a claim.

**Accepted trade-offs and gaps:**

- Guest links carry the **issuer's** browse access for the selected canvases. A seat holder can hand an external reviewer visibility into projects that holder can see. Mitigated by canvas scoping and a 90-day link expiry (D43, amended from D26's 72 h); recorded in D19 rather than left implicit.

- Revocation is eventual: a deleted token blocks new exchanges, but a live JWT remains valid up to 8 hours.

- Admin status is a point-in-time claim; demotion takes effect at the next issuance or session expiry.

- `isAdmin` is resolved with `userAccess.isAdmin` and falls back to `mypermissions?permissions=ADMINISTER`.

---

## 12. Pin model

### 12.1 URL normalisation

`src/shared/urlNormalize.js` is bundled into both the SDK and the server; there is one implementation, not two (D23).

```text
canonicalUrl(url):
  lowercase scheme and host
  drop the fragment
  drop jiratack_ticket / jiratack_canvas
  strip a trailing slash unless path === "/"
  sort query parameters

normalizeUrl(url):            # "Smart" identity
  start from canonicalUrl
  drop utm_* and named trackers (fbclid, gclid, msclkid, ttclid, li_fat_id, …)
  drop cache-busters (t, ts, timestamp, cb, cachebust, nocache, rnd, random)
            when the value is numeric or random-looking
  drop version stamps (v, ver, version) when semver or hash-shaped
  KEEP anything named in the keep-list, regardless of value shape:
       id, page, q, query, search, filter, sort, view, tab, lang, locale,
       sku, product, slug, path, file, doc, issue, key, project
  otherwise drop values shaped like a UUID, 32/40/64-char hex, a 10–13
       digit epoch, or >=16 chars of mixed alphanumerics
  sort the survivors

pathOnlyUrl(url):             # "Whole page" identity
  scheme + host + path, no query
```

- Query parameters are sorted by deterministic UTF-16 code-unit order (never locale collation), so the shared normaliser is byte-identical across runtimes (S9-04).
- The keep-list exists because a hash-shaped value under `sku` or `product` identifies content, not a session. Dropping it would merge two real pages.

- Protocol is not coerced: `http://` and `https://` are different pages.

- **Pins store `canonicalUrl`**, not the normalised form — the query survives in the ticket, so identity can be re-derived later. Older tickets stored a stripped URL and cannot be recovered; Smart and Whole page still match them.

- All stored or user-supplied URLs that reach an `href` or `location.href` are validated to `http(s)` by `src/shared/safeUrl.js` (D20).

### 12.2 Position format

| Case | Stored value | Meaning |
| --- | --- | --- |
| Selector resolved | `relX,relY` (e.g. `45.2,32.8`) | Percentage offset inside the element's box |
| No selector | `absX,absY` (e.g. `840,620`) | Pixel offset from the document origin |

Restoration order: selector → detached cluster, with absolute used only when no selector was recorded. A pin is never silently dropped.

An unresolvable selector means the stored numbers are element percentages, so they must not be read as document pixels — doing so placed pins near the origin. Such pins appear in the detached cluster instead.

Capture never anchors to `body`/`html` or to a box covering more than 80% of the viewport, and never builds a selector from JiraTack's own `jiratack-*` classes (they exist only while pin mode is active): both degrade to document pixels at capture time.

### 12.3 Deep links

`<pageUrl>?jiratack_ticket=<key>` highlights and scrolls to a pin. `jiratack_canvas=<canvasKey>` opens the launcher directly on a canvas; selecting a canvas opens its root unless the current page is a represented page of that canvas (D97, amended by D126). Both are consumed and stripped before querying, and are hints only.

### 12.4 Selector generation

In order, each accepted only if unique: `#id`; `[data-testid="…"]`; `tag.class1.class2`; `tag[role="…"]`; a `tag:nth-of-type(n)` path from the nearest stable ancestor (≤5 levels); otherwise none.

---

## 13. Capture flows

### 13.1 Screenshot

1. Hide JiraTack's own chrome: the overlay (pins, sidebar, form) and the extension's viewport bar. The crop contains page content only — the resize bar is not part of the page and must never appear in evidence.

2. `html2canvas` over the viewport at `devicePixelRatio`.

3. Crop an 800 px square centred on the pin, clipped to bounds.

4. Encode `image/webp` at quality 0.85, falling back to PNG.

5. Restore the hidden chrome to its previous visibility.

6. Keep the data URL in memory only.

On failure (CORS, tainted canvas, oversized page) the capture is skipped, the form shows "Screenshot could not be captured due to site security", and creation proceeds.

Upload happens at submit: chunked to the web trigger, then attached server-side (§7.6). The 800 px crop is deliberate — it keeps the upload inside the chunk budget.

**Pin moves (D33)** reuse steps 1–6 from the drop point, but request PNG instead of WebP because the superseding file is named `jiratack-<key>-<timestamp>.png`. The image is held in memory while the reviewer confirms the move; only then does it travel through the same chunked pipeline and attach to the issue. The original screenshot is never deleted. Cancelling discards the image, and a failed capture still allows the move — with no comment.

### 13.2 Console capture

- `console.error` and `console.warn` are wrapped at init, before any `await`; the buffer holds the last 50 entries.

- Entry format: `[level] message (source)` when a source is known, `[level] message` otherwise.

- On close, the originals are restored and the buffer cleared.

- **Limitation:** capture starts at activation, not page load. Activating then reloading does not re-activate; the user must click again.

### 13.3 Close

Removes all `jiratack-*` elements and the injected style, restores console functions, removes listeners, clears `window.__jiratackActiveCanvas`, and is idempotent.

---

## 14. Ticket creation

### 14.1 Description (ADF, human-readable only)

```text
[ JiraTack ]                      (bold)
     or [ JiraTack Guest: <name> ]
<user body>
<auxiliary field>: <value>        (bold label; D41, one line per canvas field)
Console output:                   (bold, when a log is included; capped, with a truncation line)
<codeBlock with the console text>
Page: <link to the canonical URL>
```

No JSON, no marker, no machine payload. The property holds all machine data (D18). The body, console log, capture line and page URL a request supplies are **bounded server-side** (CONTRACTS §8.5, D100): a URL over 2,048 characters is refused with `VALIDATION_ERROR`; a body edit over 20,000 characters is refused the same way; a clipped body or log ends with a `[JiraTack] … was truncated…` line rather than losing text silently; and unknown ADF node types or `attrs` are dropped. Inline unknown nodes (mention, emoji, inline card) flatten to their `text` (or are omitted) instead of nesting a paragraph in a paragraph (S9-05). The console block and capture line are server-owned and survive a description edit (CONTRACTS §8.5).

### 14.1b Canvas field pre-fills (D41)

A canvas can pre-fill Jira text fields on every ticket it creates — the classic case is "every URL on this canvas references a Figma link".

- **Where fields come from:** the admin page's **Available text fields** (`installationConfig.textFields`), chosen by an admin from text/URL fields. Canvas creators can only pick from that list; they cannot invent a field.
- **Where values are set:** the create-canvas modal (project + **Additional fields** accordion), and afterwards from the dashboard row action **Fields**, which opens the same editor. Rows are `field` + `value`; removing a row stops that pre-fill.
- **What happens on create:** for each pre-fill, the server checks the Create screen for that ticket's project + issue type (`GET /rest/api/3/issue/createmeta`). On-screen → `fields[fieldId] = value`. Anything else (off-screen, no screen information, a managed field) → `Field: value` in the description, with a bare URL rendered as a link. A pinned ticket is never blocked or failed by a pre-fill.

Known limitation: whether a field is on the project's **View** screen cannot be checked through the REST API. A pre-filled value can be written yet not visible on the issue view unless the field is also added to that screen; the creation UI says so.

### 14.2 Validation

- Client: project, issue type, summary ≥3 characters after prefix handling, parent format, guest name/email/assignee when applicable.

- Server: required fields, canvas and project access, project enabled, URL scheme, guest rules, licensed guest assignee.

- Field-level errors name the offending fields; Jira's rejection details are passed through.

### 14.3 Attachment

Server-side, after creation: decode the assembled chunks, POST multipart to `/rest/api/3/issue/{key}/attachments` with `X-Atlassian-Token: no-check`. Filename `jiratack-<key>.<ext>`; a superseding screenshot from a pin move is `jiratack-<key>-<epoch-ms>.png`. Any number of screenshots may accumulate (D33).

Attachment failure never fails ticket creation or a pin move, and never rolls back the metadata write.

### 14.4 Cancel

Discard the form, remove the pending pin, clear the screenshot, return to the list. No server call. Reachable via Cancel button or `Esc`.

---

## 15. Inline editing

| Field | Control | Backend |
| --- | --- | --- |
| Status | Select from allowed transitions | `updateIssue { statusId }` |
| Priority | Select from allowed priorities | `updateIssue { priorityId }` |
| Assignee | Typeahead | `updateIssue { assigneeAccountId }` |
| Summary | Text input; `[JiraTack]` prefix preserved | `updateIssue { summary }` |
| Description | Textarea; replaces the user body only | `updateIssue { description }` |

- Available to `create` and `guest_create`; `view` sessions get no controls and clicking a card opens Jira.

- Server-side description edits rebuild the ADF from the parts, preserving the guest header, console block, and page link. The client never submits whole-document ADF (D15).

- Optimistic: apply, render, revert with a toast on failure.

- Done animation: pin flashes green, card flashes, 1.5 s later the card greys with a Done badge and the pin drops under the status rule (§17).

- A changed `configVersion` in a response triggers a config refresh before the next render, never blocking the UI.

---

## 16. Queries

### 16.1 Overlay

§7.4. The client fetches the whole canvas (`all: true`) and filters by URL at render time using the selected match mode (§10.2). Server-side filtering remains for callers that do not pass `all`, and `truncated` still reports a capped scan.

### 16.2 Dashboard

`labels = "jiratack" ORDER BY created DESC`, pages of 100, cap 2,000, aggregated in `asUser()` context so Jira enforces project permissions. Per canvas: ticket count, open count (status category ≠ done), distinct URLs, last updated, project keys, participants (max 5).

### 16.3 Epic panel

Two searches merged by key: company-managed `"Epic Link" = <epic>`, team-managed `parent = <epic>`; the property is fetched and matched in memory.

### 16.4 Issue panel

Canvas key and URL come from the property; related tickets are all `labels = "jiratack"` issues whose `pin.canvasId` matches and whose URL matches (cap 20, this issue excluded), scanned up to 2,000; when the result or scan cap stops the list the panel says related tickets may be incomplete (`relatedTicketsTruncated`, S3-06). The screenshot shown is the newest superseding file by filename timestamp; older attachments stay on the issue.

### 16.5 Search alias

`jiratackCanvas` (the `jira:entityProperty` alias) indexes `pin.canvasId` and permits canvas-exact JQL where Jira has indexed it. In-memory filtering remains the primary path because indexing is not guaranteed for every ticket.

---

## 17. Status rule (D38, amended)

The project's hidden-status list is the **default** show/hide rule; the reviewer owns a per-canvas override; retirement was removed with it.

- `filteredStatusIds` `null` (default): the **Done** status category is hidden by default.

- An explicit list: exactly those status IDs are hidden by default.

- `[]`: nothing is hidden by default.

- `getPins` never returns issues whose status is literally named `Removed`, whatever the rule says; deletion happens in Jira only.

- `filtered` is computed per issue from that issue's own project's rule, so canvases spanning projects stay correct. The client uses that flag only to seed the default set of hidden **status names**.

- **The reviewer's choice (D38 amendment).** The status row reads `View All | Filter By Status ▾`. The caret opens a checklist with `All` / `None` / `Reset` and one row per status present on the canvas, with the number of tickets it holds (`☐ Done 4`) and the count including currently hidden tickets. A tick means *show*. Edits apply immediately to the pin layer and the ticket list, and are stored per canvas in `localStorage` under `jiratack:statusFilter:<canvas name>` as the array of hidden status names:
  - key absent → the project default;
  - `[]` → nothing hidden;
  - a list → exactly those names hidden.

- **View All** is a temporary peek that changes nothing; **Filter By Status** returns to the stored/default rule. In View All mode the button reads `Filter By Status (N hidden)`, where N is what the rule is holding back. Statuses without a name are never listed and never hidden.

- Filtered tickets revealed by **View All** render green at 0.5 opacity and stay read-only; when the filtered tickets are the only ones missing, the empty state offers "Show N filtered tickets". The project setting is renamed **Default filter setting**: it seeds the checklist, it does not lock it.

- Dashboard and epic panel never apply the rule.

---

## 18. License gating

**Seat enforcement happens at issuance, not on every API call.**

| Path | Seat check |
| --- | --- |
| `generateCanvasToken(scope: "create")` | Required; otherwise `LICENSE_INACTIVE` |
| `generateCanvasToken(scope: "view")` | Not checked; browse access only |
| `generateUserToken` | Downgrades to `view` without a seat |
| `generateGuestToken` | Required; guest links are seat-gated |
| `createExtensionLogin` | Required; otherwise `LICENSE_INACTIVE` (H-2) |
| `exchangeLoginCode` | Mints the code record's stamped `scope`; missing scope → `view` |
| `exchangeToken` | Installation `license.active` only |
| `dashboardAggregate` resolver | Required; otherwise `LICENSE_INACTIVE` (S3-05) |
| Every API action | Scope only, no seat re-check |

**Guest links are the sharing flow.** Any seat holder can mint one; a site admin is not required. That is deliberate (D19): the seat is the authorisation boundary, and the alternative — admin-only minting — blocks the everyday stakeholder review.

**Revocation lifecycle.** Removing a user's seat does not retroactively invalidate their tokens. An admin revokes the relevant `tokenRef` records; live sessions expire within 8 hours.

**Development.** `license === undefined` is treated as active and `userAccess.hasAccess === undefined` is not treated as false, so local testing works unmocked.

---

## 19. Error states

| Condition | Behaviour |
| --- | --- |
| SDK script blocked by host CSP | Bootstrap retries by fetching the bundle and inlining it (D31). Only if that also fails: in-page card "JiraTack could not start here" naming the failed step (download refused, inline refused, failed init, or timeout), with a Dismiss button |
| Bookmarklet refused by host CSP | Nothing runs — `script-src` with a nonce or hash makes the `javascript:` URL illegal (D22). Requires the extension channel |
| Session JWT expired | Silent re-exchange; if that fails, "Bookmarklet expired. Generate a new one from Jira." with a dashboard link |
| Canvas/guest token revoked | Same as above |
| Installation license inactive | Persistent red banner in the sidebar |
| `getPinsForCanvasAndUrl` failure | Inline error with retry; already-rendered pins stay visible |
| Result set truncated at the scan cap | Client is told via `truncated` (or the panel's own `…Truncated` field/warning); partial lists must not be presented as complete |
| Guest link with no canvases | "No canvases are available for this link. Ask the person who sent it for a new one." |
| No pins match the selected mode, but a wider mode has pins | Empty list plus "Show all N on this page", which switches to Whole page |
| `createIssue` validation failure | Field errors plus Jira's messages |
| Metadata write failure | `warning: "metadata-not-stored"`; the toast says the pin could not be saved |
| Screenshot attach failure, or a sent screenshot the server cannot assemble | `warning: "screenshot-not-attached"`; the toast says the ticket was created but its screenshot was lost |
| Screenshot upload expired (15 min) | Same as above — the expired id is a sent screenshot the server cannot assemble |
| No screenshot sent (capture failed, or the reviewer removed it) | No warning; the composer already said the ticket would have no image |
| `updateIssue` failure | Revert plus toast. Field updates are applied before the status transition; if the transition then fails, the error says the other changes were already applied and carries `partialUpdate` details (CONTRACTS §3.5) |
| Selector miss, absolute mismatch | Detached cluster; never silently skipped |
| Console buffer empty | Console checkbox not rendered |
| View scope attempts a write | Controls absent; server returns `INSUFFICIENT_SCOPE` |
| Non-admin attempts an admin action | `INSUFFICIENT_SCOPE`, including when the UI hid the button |

---

## 20. Jira API reference

| Purpose | Endpoint |
| --- | --- |
| Search | `POST /rest/api/3/search/jql` — with `properties`, `nextPageToken` |
| Create issue | `POST /rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true` |
| Issue property | `PUT /rest/api/3/issue/{key}/properties/com.jiratack.metadata` |
| Transitions | `GET`/`POST /rest/api/3/issue/{key}/transitions` |
| Update | `PUT /rest/api/3/issue/{key}` |
| Attachments | `POST /rest/api/3/issue/{key}/attachments` with `X-Atlassian-Token: no-check` |
| Attachment content | `GET /rest/api/3/attachment/content/{id}` (as app, base64 for UI Kit) |
| User search | `GET /rest/api/3/user/assignable/search?project=<key>&query=<q>` |
| Create meta | `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes` |
| Permissions | `GET /rest/api/3/mypermissions?permissions=ADMINISTER` |
| Server info | `GET /rest/api/3/serverInfo` (Jira base URL for panel links) |

Not used any more: `/rest/api/3/field`, `/rest/api/3/screens`, screen-tab field APIs. There are no custom fields to create or audit.

---

**End of SPEC.md v3.2.**
