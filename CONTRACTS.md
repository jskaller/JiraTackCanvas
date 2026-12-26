# CONTRACTS.md

**Audience:** OpenCode. Every function signature, request/response shape, JQL template, error code, URL normalisation rule, and ADF node shape.
**Precedence:** Where this document disagrees with SPEC.md or ARCHITECTURE.md on wire-level details, this document wins. Where it disagrees with DECISIONS.md, DECISIONS.md wins.
**Verified against:** tag `baseline/pre-pivot-2026-10-30` (2026-10-30), app 5.0.0, SDK `b975e80725d7`.

---

## Part 1 — Data contracts

### 1.1 Pin metadata property

Machine-readable pin data lives in the Jira issue property `com.jiratack.metadata`. There are no custom fields, no description marker, and no recovery pass (D18).

```json
{
  "bindingId": "9f2c…64 hex…",
  "guest": { "name": "Ada Lovelace", "email": "ada@example.com" },
  "pin": {
    "canvas": "Q3 Marketing",
    "canvasId": "KAN-123",
    "url": "https://example.com/pricing",
    "position": "45.2,32.8",
    "selector": "#hero-image"
  },
  "textChange": { "original": "Original headline", "suggested": "Updated headline" },
  "screenshotVersion": 2,
  "qa": {
    "role": "master",
    "canvasKey": "KAN-123",
    "pageUrl": "https://example.com/pricing",
    "cycleId": "qa-m3k2-8f1a2c",
    "reviewer": "5b10ac8d82e05b22cc7d4ef5",
    "raised": 7,
    "accepted": 3
  },
  "version": 1
}
```

| Field | Type | Rules |
| --- | --- | --- |
| `pin.canvas` | string | Required, non-empty. 1–255 chars at issuance. The label at capture time (D42). |
| `pin.canvasId` | string | **Required.** The stable canvas key (seed ticket key or `c-xxxxxxxx`). This is the ticket's canvas identity; `pin.canvas` is a label and is never matched. |
| `pin.url` | string | Required, non-empty, at most 2,048 characters (`MAX_URL_CHARS`, D102). The URL **as captured** (`canonicalUrl`): absolute `http(s)`, fragment and deep-link params removed, query preserved and sorted. A longer URL makes `normalizeMetadata()` return `null` — it is refused, never sliced, because a shortened URL would not match its page. Identity is derived at read time (D23). |
| `pin.position` | string | Required. `relX,relY` or `absX,absY` matching `^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$`, at most 40 characters (`MAX_PIN_POSITION`). Both `createIssue` and `updatePinPosition` refuse any other shape; `normalizeMetadata()` returns `null` for it (S2-01). |
| `pin.selector` | string \| null | `null` when no stable selector was found. Empty strings normalise to `null`. |
| `bindingId` | string | Optional. 64-char lowercase hex HMAC of the normalised guest email (D27/D24). Guest tickets only; absent means legacy. |
| `guest.name`, `guest.email` | string | Optional; present only on guest tickets. |
| `qa.role` | `"master"` \| `"tool"` | Optional. Present on QA group issues only. Without it a QA issue is indistinguishable from an ordinary pin. |
| `qa.tool` | string | QA tool id when `role` is `"tool"` (`spelling`, `links`, `copy-diff`…). Must match `^[a-z0-9][a-z0-9-]{0,31}$` or it is dropped. |
| `qa.canvasKey`, `qa.pageUrl`, `qa.cycleId` | string | The scope the group belongs to: canvas key, normalised page URL, and the cycle that created it. |
| `qa.reviewer` | string | Account id that raised the group. The ticket is the shared record; the reviewer's own decisions stay private (Q7). |
| `qa.raised`, `qa.accepted` | integer | Counts at raise time, so the ticket states how much was considered as well as how much is being asked for. |
| `qa.degraded` | boolean | Master only. The project has no subtask type, so the tool issues are flat tasks. |
| `textChange.original`, `textChange.suggested` | string | Optional pair; both non-empty, trimmed, max 2,000 chars each. Written on create when the composer captured a text change (D35, D36). Absent on legacy tickets. |
| `textChange.anchor` | object | Optional. The precise selection anchor captured with the suggestion: `{ start: { path: int[], offset }, end: { path, offset }, ancestorSelector }`. Lets the on-page preview resolve by node path instead of a uniqueness search. Dropped when malformed. |
| `screenshotVersion` | number | Optional positive integer. Counts superseding screenshots attached by pin moves (D33). Absent on tickets created before D33 or never moved, which reads as zero. |
| `version` | number | `1`. Defaults to `1` when absent. |

**Normalisation on write.** `normalizeMetadata()` returns `null` unless `pin.canvas`, `pin.url` and `pin.position` are valid (position format/length above, url within `MAX_URL_CHARS`). `writeMetadata` rejects a `null` result with `VALIDATION_ERROR` and retries once on transport failure.

**Labels.**

- `jiratack` — every ticket the app creates. This is the query index.
- `jiratack-guest` — additionally on guest tickets. Additive, never exclusive.
- `jiratack-canvas-index` — the one master canvas-index ticket per config project (Phase 2 of the canvas-tickets plan). Never on bug tickets, so `labels = "jiratack"` searches never see it. Carries the centered brand pin (`jiratack-pin.png` attachment + `mediaSingle` layout `center` referencing the attachment's media-service UUID, resolved through the attachment content redirect); unbranded masters are healed on next ensure.

**Search alias.** `manifest.yml` declares `jira:entityProperty` for entity `issue`, `propertyKey: com.jiratack.metadata`, path `pin.canvasId`, `searchAlias: jiratackCanvas`. It indexes the canvas key, so a JQL link keeps working after a rename and cannot mix two canvases that once shared a label. Indexing applies from deployment forward; in-memory filtering is still the primary path.

### 1.2 `installationConfig` shape (stored in KVS)

```json
{
  "viewPermissionMode": "per_user_projects",
  "projects": {
    "MM": {
      "enabled": true,
      "defaultIssueTypeId": "10001",
      "defaultPriorityId": "3",
      "defaultAssigneeAccountId": null,
      "filteredStatusIds": null,
      "captureConsoleLogs": false,
      "consoleLogsDefaultChecked": false
    }
  },
  "deletedCanvasKeys": [],
  "canvasTicketProject": "",
  "qaPackEnabled": false,
  "qaAllowedUsers": [],
  "qaInstalledLanguages": ["fr"],
  "configVersion": "sha256hex",
  "updatedAt": 1234567890,
  "schemaVersion": 1
}
```

- `viewPermissionMode`: `"per_user_projects"` (default) | `"open"` (D9).
- `canvasTicketProject`: admin-chosen host project key for canvas tickets (canvas-tickets plan). Empty means canvas tickets are not created. Saving verifies Jira create metadata, then creates or verifies the branded master before writing the setting; uppercase-normalised on write.
- `qaPackEnabled` (D51): whether the QA pack is available to this installation. It stands in for the App Editions check until editions exist; it is **not** part of `configVersion`, so toggling it does not invalidate client config caches.
- `qaAllowedUsers` (D144): `[{ accountId, displayName }]`, the explicit list of Jira users allowed to use the QA pack while `qaPackEnabled` is true. Identity is `accountId`; `displayName` is a label only. Sanitised on write (valid account-id shape, deduped, capped at 200), defaults to `[]`; enabling the site with an empty list grants nobody. Not part of `configVersion`; dashboard cache invalidation compares the effective per-account `qaAvailable`.
- `qaInstalledLanguages` (D94): codes from the free dictionary catalogue installed permanently for the installation. Codes only — dictionary bytes are fetched by the extension, never stored in Forge. Empty by default; the bundled English (US/UK) and Spanish lists need no entry.

- `configVersion` = SHA-256 hex of canonical `JSON.stringify({ projects, viewPermissionMode })`. Recomputed on every write. **`fieldRegistry` is not part of it; the key no longer exists.**

- Project entries merge over defaults on read (`PROJECT_DEFAULTS` in `src/resolvers/actions/config.js`), so an absent project has `enabled: true` and `filteredStatusIds: null` (Done default, D38).

- **`filteredStatusIds` semantics (D38, amended):** this is the project's **Default filter setting** — the starting point, not a lock. `null` = the Done status category is hidden by default; an array of status IDs = exactly those are hidden by default; `[]` = nothing is hidden by default. The client turns the per-pin `filtered` flag into the default set of hidden status *names*; a per-canvas override lives in the browser (`localStorage['jiratack:statusFilter:<canvas name>']`, an array of hidden status names). `setProjectConfig` rejects non-array/non-null values with `BAD_REQUEST` and silently drops unknown keys.

- **`getProjectStatuses(context, { projectKey })` → `{ ok, data: { statuses: [{ id, name, statusCategory }] } }`** — the project's statuses flattened and de-duplicated, admin-only, for the settings rule editor.

- **Read semantics:** a KVS read error throws (`"Installation config is unavailable."`). It never returns defaults, because a transient failure once got persisted back over real configuration.

- **Write semantics:** writes go through `mutateInstallationConfig(mutator, attempts = 3)`, which reads and writes in one window. `setInstallationConfig` merges `payload.projects` shallowly. True compare-and-set is outstanding.

### 1.3 `provisionFields` — retired (D18)

Removed with custom fields. No resolver, no field registry, no screen manipulation. Do not reintroduce a provisioning path; the app writes one property and two labels per ticket.

---

## Part 2 — Token contracts

### 2.1 Canvas and guest tokens

- Generation: `crypto.randomBytes(32).toString('hex')` → 64-char hex.

- Storage: KVS `canvasTokens:<token>`. Canvas tokens are written with `{ ttl: { value: 30, unit: 'DAYS' } }`; guest invite records carry **no KVS TTL** — their 90-day link expiry is `linkExpiresAt`, checked on read (D43), and the invitation lives until deactivated or revoked.

- **Canvas record:**

```json
{
  "canvasKey": "KAN-123 or c-xxxxxxxx",
  "canvasName": "string, 1..255 chars (the label at issuance)",
  "userId": "Atlassian accountId of issuing user",
  "installationId": "string",
  "scope": "create | view",
  "isAdmin": true,
  "permittedProjectsJson": "[\"MM\",\"QA\"] or \"*\"",
  "permittedCanvasKeysJson": "[\"KAN-1\",\"KAN-2\"] or \"all\"",
  "issuedAt": 1234567890000,
  "expiresAt": 1234567890000,
  "revoked": false
}
```

- **Guest record** (same key prefix):

```json
{
  "scope": "guest_create",
  "issuer": "accountId of the seat holder who minted it",
  "isAdmin": false,
  "permittedCanvasKeys": ["KAN-1"],
  "canvasAccess": [{ "key": "KAN-1", "name": "Q3 Marketing",
                     "targetUrl": "https://example.com/",
                     "urls": ["https://example.com/", "https://example.com/pricing"] }],
  "permittedProjectsJson": "[\"MM\"]",
  "installationId": "string",
  "issuedAt": 1234567890000,
  "expiresAt": 1234567890000,
  "revoked": false
}
```

Guest records have no `canvasName` and no `userId`. `listCanvasTokens` returns those fields as `undefined` for them. Each `canvasAccess` entry names a permitted canvas; `targetUrl` (stored root, or first recorded URL) and `urls` (ordered represented page URLs, root first) are populated at issuance/exchange when known (D126) and are display/navigation data only — identity is always `key`.

**Guest code index (Flow 2/4, D46).** `guestCodeHashes:<sha256(code)>` → `{ inviteToken, installationId, expiresAt }`, 90-day TTL. Only the hash is stored — the typed code never appears in the store. The invite record carries `codeHash` so revocation can delete the index row; a stale row is still refused because every exchange re-reads the invitation.

**Guest device invitation pointer (D126, amended S1-03).** `guestDeviceInvite:<sha256(bindingId) first 32 hex>:<sha256(installId) first 32 hex>` → `{ inviteToken, bindingId, updatedAt }`. Written by `exchangeGuestCode` when a device redeems a code; read by `exchangeToken` for a composite guest token only after loading the presented invitation, using that invitation's `bindingId` and the token's installId, so older bookmarklets on any origin follow the newest redeemed invitation for the same person (and refuse rather than fall back if that invitation is revoked/paused/expired). Another guest on the same browser profile cannot resolve it. A substituted invitation must carry the same `bindingId`. It stores no credential — only the pointer to an existing invite record.

`permittedProjects` is serialised as a JSON **string** in the record and parsed back at exchange time. Parsing failure, an absent field or a non-array/non-`"*"` value yields `[]`, never `"*"`; similarly an absent/corrupt `permittedCanvasKeysJson` yields `[]`, never `"all"` (S1-04).

### 2.2 Session JWT

- Algorithm: **HS256**, `jsonwebtoken`.

- Secret: 256-bit hex in the Forge KVS **secret store** under `sessionSigningSecret` (`kvs.getSecret`/`kvs.setSecret` with `keyPolicy: 'FAIL_IF_EXISTS'`), so concurrent cold starts cannot orphan each other's tokens and a plain KVS dump exposes no key (S1-06). Never rotated in v1; no plain-KVS fallback.

- Claims:

```json
{
  "iss": "jiratack",
  "sub": "issuing accountId (for guests: the issuer's)",
  "aud": "installationId",
  "canvasId": "canvas key, when canvas-bound",
  "canvasName": "canvas label, when canvas-bound (display only)",
  "scope": "create | view | guest_create",
  "permittedProjects": ["MM", "QA"] | "*",
  "permittedCanvasKeys": ["KAN-1"],
  "issuer": "accountId",
  "guestId": "16 hex characters, derived from the invite token",
  "isAdmin": true,
  "iat": 1234567890,
  "exp": 1234596690
}
```

`issuer` and `guestId` appear only on guest tokens; `permittedCanvasKeys` also appears on personal-token sessions (an array of selected canvas keys, or `"all"`), and `listCanvasesForUser` requires it (§3.8). `canvasId`/`canvasName` are absent for personal and guest tokens. `guestId` is stable for the life of the invitation, so an extension session and a bookmarklet session for the same guest meter as one identity. A guest session's `canvasId` is never the literal `guest`; the client picks a real key from `canvasAccess`.

**`isAdmin` (D21).** Resolved at issuance from resolver context (`userAccess.isAdmin`, falling back to `mypermissions?permissions=ADMINISTER`), persisted in the record and copied into every session JWT. Guests are always `false`. A missing claim is treated as `false`, so tokens minted before D21 cannot perform admin-only actions until re-issued.

**Session scopes.** Only `create`, `view` and `guest_create` are accepted. Every web-trigger allowlist and SDK scope check names exactly those values; any other scope is refused. `canvasId: "universal"` is a separate launcher-mode marker, not a scope.

**Validation.** Verify signature and `exp > now`, then require a non-empty string `claims.aud` that equals the current installation ARI (falling back to `req.context.installContext`/`installationId`). A missing `aud`, an unknown installation audience (neither source yields a value), or a mismatch is `TOKEN_INVALID`; there is no allow-all default (D99). Reject missing/malformed headers, expired signatures (`TOKEN_EXPIRED`), and disallowed scopes (`INSUFFICIENT_SCOPE`).

**Expiry comparison.** Token records store `expiresAt` in epoch **milliseconds** and are compared with `Date.now()`. The JWT `exp` is epoch **seconds**.

### 2.3 Personal (user) token

```json
{
  "userId": "Atlassian accountId",
  "installationId": "string",
  "scope": "create | view",
  "isAdmin": true,
  "permittedProjectsJson": "[\"MM\",\"QA\"] or \"*\"",
  "permittedCanvasKeysJson": "[\"KAN-1\",\"KAN-2\"] or \"all\"",
  "issuedAt": 1234567890000,
  "expiresAt": 1234567890000,
  "revoked": false
}
```

- Stored under `userTokens:<token>`, TTL 90 days.

- Not bound to a canvas. The exchanged JWT has no `canvasId`; the bookmarklet uses `canvasId: "universal"` to trigger launcher mode.

- `scope` is `view` when `userAccess.hasAccess === false`, otherwise `create`. A user token is **not** refused for a missing seat. **The record must carry `scope`**: `exchangeToken` mints exactly `create` or `view`, and a record whose `scope` is missing or anything else mints **`view`** — never `create` (D107). The session response and JWT carry the minted value.

---

## Part 3 — Web trigger API contracts

**Base:** `POST <apiUrl>`, `Content-Type: application/json`, `Authorization: Bearer <sessionJwt>` for everything except `exchangeToken` and `exchangeLoginCode`. Non-POST → `BAD_REQUEST`.

**Envelope:**

```json
{ "ok": true, "data": { } }
{ "ok": false, "error": { "code": "…", "message": "…", "details": null } }
```

Status codes: see Part 9.

### 3.1 `exchangeToken`

```text
Request:  { action: "exchangeToken", payload: { canvasToken: string } }
Auth:     none
Success:  { sessionJwt, expiresAt, canvasId, canvasName, scope, permittedProjects,
            isAdmin, displayName, accountId, apiUrl, sdkUrl, installUrl,
            currentSdkVersion, jiraBaseUrl, configVersion, qaAvailable }
Guest:    … + { issuer, guestId, permittedCanvasKeys, canvasAccess, pairingId,
                guestName, guestEmail, issuerName, issuerEmail }
                // canvasAccess: [{ key, name, targetUrl?, urls? }] (D126)
```

`payload.canvasToken` carries one of: a personal token, a composite guest token (`inviteToken.installId`), or a canvas token. Lookup order: `userTokens:<raw>`, then the invite branch (parse composite → invite lookup → pairing), then `canvasTokens:<raw>`. A bare token that resolves to a guest invite is refused (`TOKEN_INVALID`, "Open this invitation from the installer link…"), because pairing it would use an empty `installId` — one pairing shared by every device and revocable only as a set (D113).

- **Composite token** — `inviteToken.installId`, where installId is 32 lowercase hex. A **bare** token resolving to a guest invite is refused by the invite branch; a **malformed** suffix (`malformedComposite`) skips the invite branch and falls through to `canvasTokens:<raw>` per §12.2, so it can still resolve a canvas token. No SDK change: the field name and shape are unchanged.
- **Latest device invitation (D126, amended S1-03).** For a composite guest token, `exchangeToken` loads the presented invitation, derives its `bindingId`, then checks `guestDeviceInvite:<sha256(bindingId)>:<sha256(installId)>`; a present pointer for that person replaces the invitation used for lookup, claims, pairing and `guestId`, but must carry the same `bindingId`. If the newer invitation is revoked, paused, out of date or expired, exchange is refused — it does not fall back to the older invitation.
- **Sponsor contact resolution (S1-02).** Guest exchange may resolve the sponsor's Jira profile for response fields when the invitation lacks `issuerEmail`/`issuedByName`; it never writes the invitation back, and re-reads/re-validates the invitation after that lookup so a concurrent revoke or pause stops the exchange. `exchangeLoginCode`-style list reads also resolve for display without persisting.
- **Pairing** — resolved or created per `(effectiveInviteToken, installId)` with a CAS insert; capped at 10 per invite, counted from `pairingIndex:<inviteTokenRef>:*` (includes revoked rows). Exceeding it returns `PAIRING_LIMIT`.
- The session JWT carries `pairingId` and loses `credentialId`/`bindingId`; `bindingId` is per ticket, derived at creation.
- A guest invite presented as a plain canvas token in the non-invite branch is refused: invites must pair.

- Personal token → `scope: "create" | "view"`, `canvasId: null`, `canvasName: null`.
- Guest token → `scope: "guest_create"`, `isAdmin: false`, plus `issuer`, `permittedCanvasKeys` and `canvasAccess` (the `{ key, name, targetUrl?, urls? }` entries the picker and canvas-opening rule use).
- Canvas token → its recorded `scope`; `canvasId` is the canvas **key**, `canvasName` the label.
- **Missing or corrupt permission fields fail closed (S1-04):** an absent, non-JSON or wrong-shaped `permittedProjectsJson` mints `permittedProjects: []` (never `"*"`), and an absent/corrupt `permittedCanvasKeysJson` mints `permittedCanvasKeys: []` (never `"all"`), on user and guest records as on the canvas branch.

The **session JWT** carries `qaAvailable`, minted from the installation's `qaPackEnabled` plus the caller's account id in `qaAllowedUsers` at issuance (D51, D144), and always `false` for a guest. It is the claim every QA action re-checks alongside the current allowlist (§3.13–3.15); the `qaAvailable` field in the response only decides whether the client renders the panel. The two are minted together — a body flag without the claim leaves the panel visible while every save is refused with `UPGRADE_REQUIRED`.

`expiresAt` is returned in milliseconds. `displayName` is the issuing user's display name, resolved with `asApp()` and cached in-process. `accountId` is the authenticated or sponsoring user's account id; the client uses it to default the assignee to the current user when the previous ticket had none (D36). For a guest session it is the sponsor (`issuer`).

- **Side effect (D47):** a successful exchange writes `meterActive:<user|guest>:<id>` (`{ kind, id, lastSeenAt }`, one-hour TTL) and a failure writes nothing. It is the usage meter's only input — see §4.2.

Errors: `BAD_REQUEST` (no token), `TOKEN_INVALID`, `TOKEN_EXPIRED`.

### 3.1b `exchangeLoginCode`

Flow 1 (D46): the dashboard mints a one-time code in a Jira tab and the extension trades it for the credential it stores.

```text
Request:  { action: "exchangeLoginCode", payload: { code: string } }
Auth:     none — the code is the credential
Success:  { token, accountId, isAdmin, permittedProjects, permittedCanvasKeys,
            displayName, expiresAt, apiUrl, sdkUrl, currentSdkVersion,
            jiraBaseUrl, installUrl, configVersion, qaAvailable }
```

- `code` is 32 random bytes as 64 lowercase hex characters. Anything else → `TOKEN_INVALID` without a store read.
- The record is `extensionLoginCodes:<code>` → `{ accountId, installationId, isAdmin, permittedProjectsJson, scope, issuedAt, expiresAt }`, written by `createExtensionLogin` (§4.7b). Its requested storage lifetime is the same 120-second constant that sets `expiresAt` (D108). That is a residency request, not a guarantee: Forge KVS expiry is asynchronous, so an expired value can still be read until the platform sweeps it. **`expiresAt`, not the TTL, is what refuses a dead code** — the TTL only shortens how long a dead record stays addressable. `scope` is the intended token scope, stamped at issuance.
- **Single use:** the record is read, checked and deleted under a per-code lock (`extensionLoginCode:<code>`, 10 s lease, 3 s wait) before the token is minted, so only one concurrent exchange can succeed. A second exchange → `TOKEN_INVALID`; an expired record → `TOKEN_EXPIRED`; a lock that cannot be taken in time → `RATE_LIMITED` (S1-07).
- The returned `token` is an ordinary personal token: `userTokens:<token>` with the `scope` stamped on the code record (fail closed to `view` when absent), `permittedCanvasKeysJson: "\"all\""`, `issuedVia: "extension_login"`, TTL 90 days. Nothing downstream distinguishes it from a token minted by `generateUserToken`, so the SDK exchange path is unchanged.
- `isAdmin` and the permitted projects are copied from the code record, which the resolver filled from the real Jira context — never from the client.

Errors: `TOKEN_INVALID`, `TOKEN_EXPIRED`, `RATE_LIMITED`, `INTERNAL`.

### 3.1c `exchangeGuestCode`

Flow 2/4 (D46): the sponsor's short typed code becomes the guest credential.

```text
Request:  { action: "exchangeGuestCode", payload: { code: string, installId: string } }
Auth:     none — the code is the credential
Success:  { token, installId, scope: "guest_create", guestName, guestEmail,
            issuer, issuerName, issuerEmail, permittedCanvasKeys, canvasAccess, expiresAt,
            apiUrl, sdkUrl, installUrl, sdkVersion, currentSdkVersion,
            canvasId: "guest", canvasName: "Guest canvases" }
```

- `code` is normalised first (`JT-4F9K-2XQ7`, `jt4f9k2xq7` and `4F9K2XQ7` are the same code), then hashed. Malformed or unknown → `TOKEN_INVALID`.
- `installId` is required and 32 lowercase hex; a missing or malformed value → `BAD_REQUEST`. A bare invite cannot be minted, because a downstream consumer (the installer page, the SDK exchange) refuses it (D113). The device is paired exactly as in §3.1, so the 10-device cap and revocation semantics are shared.
- **`token` is the composite invite token** (`inviteToken.installId`). Everything downstream — session claims, pairing, revocation, the SDK exchange — is unchanged; the short code is only the way in.
- `canvasAccess` entries carry `{ key, name, targetUrl?, urls? }` (D126). A successful exchange also writes the device's latest-invitation pointer keyed by the person's bindingId and installId (`guestDeviceInvite:<sha256(bindingId)>:<sha256(installId)>` → `{ inviteToken, bindingId, updatedAt }`), so older bookmarklets for the same person/device follow the new grant.
- The invitation is re-read on every exchange, so revoke and pause take effect immediately even while the index row survives.
- Failed lookups increment one bounded per-installation hourly counter; above 1,000 the exchange refuses for the rest of the hour.

Errors: `BAD_REQUEST`, `TOKEN_INVALID`, `TOKEN_EXPIRED`, `PAIRING_LIMIT`, `INTERNAL`.

### 3.2 `getPinsForCanvasAndUrl`

```text
Request:  { action: "getPinsForCanvasAndUrl", payload: { canvasId, url, all?: boolean } }
Auth:     Bearer, scope create | view | guest_create
Success:  { pins: [PinRecord], canvasKey, canvasName, canvasHasThumbnail, seedProject, configVersion, truncated }
```

`canvasId` is the stable canvas **key**; a label does not resolve and answers `NOT_FOUND`. The
response includes `canvasKey` and the record's **current** label in `canvasName`, so the client
always displays today's name after a rename. `seedProject` is the canvas's
home Jira project for the pin form's project default (D62): the seed ticket's project for
created canvases, null for generated keys and unresolvable canvases.

Behaviour (read model; Jira search is the repair path, not the read path):

1. Normalise `url` per §6.1; resolve the canvas per §4.8e. A key with no record → `NOT_FOUND`; there is no fallback scan.

2. Read the read-model entries: the url bucket for `(canonicalUrl(url), canvasKey)` and the canvas entry for the key. A complete url bucket (pair read) or a complete canvas entry (`all: true`) serves from the index: empty means zero Jira calls; otherwise one `key in (...)` search per 100 keys.

3. No usable entry: repair once from Jira (the full scan of step 5) and heal the index — unless the per-installation hourly repair budget (20) is spent, in which case serve nothing with `truncated: true`. A `complete` flag is only set when the scan saw everything (no truncation and no keys dropped by the cap): a truncated scan heals keys but never completes. Recorded key appends are serialised by a per-entry lock; an eviction past `MAX_KEYS_PER_ENTRY` demotes `complete` to false so the missed key is repaired on the next read (S3-04).

4. Fetched issues go through the same per-issue checks as the scan (steps 5–7 below applied per key).

5. Full scan (repair path only): `labels = "jiratack"` with `properties: ["com.jiratack.metadata"]`, pages of 100, scanning up to 2,000 issues (§7.1).

6. Skip issues without metadata; skip a canvas mismatch (a ticket matches only when its `pin.canvasId` equals the resolved key); unless `all` is true, skip URL mismatch after normalisation.

7. Skip any issue whose status is literally named `Removed` (case-insensitive); those never reach the client, whatever the rule says (D38).

8. Filter by `permittedProjects`; guests are additionally confined to `permittedCanvasKeys` (`canAccessCanvas` returns `INSUFFICIENT_SCOPE` before anything is read).

9. Stamp each pin with `filtered` per §7.2 and return. `truncated: true` means the list may be incomplete: the scan cap was reached, the repair budget was spent, or Jira rate-limited the read mid-render. In the storm case the pins that already arrived are kept. The client surfaces a partial-list notice and retries on the next trigger.

**URL matching is a client concern.** The SDK always requests the whole canvas (`all: true`) and filters by `pin.url` at render time, because the reviewer can switch between `smart`, `exact` and `path` without another request (D23, §6.4). The `url` parameter and `all: false` remain implemented for non-SDK callers; that path compares `normalizeUrl(url)` against `normalizeUrl(pin.url)`.

Hidden pins never reach the client. "No pins on this page" and "no pins you can see" are indistinguishable by design.

`PinRecord` — `url`, `pinPosition`, `selector`, `guest` come from the property; the rest from Jira fields:

```json
{
  "key": "MM-1234",
  "summary": "[JiraTack] Hero image misaligned",
  "projectKey": "MM",
  "status": { "name": "In Progress", "category": "indeterminate", "colorName": "yellow" },
  "priority": { "id": "3", "name": "Medium" },
  "priorityId": "3",
  "issueTypeId": "10037",
  "parentKey": "MM-100",
  "assignee": { "accountId": "…", "displayName": "…", "avatarUrl": "…" },
  "reporter": { "accountId": "…", "displayName": "…", "avatarUrl": "…" },
  "pinPosition": "45.2,32.8",
  "selector": "#hero-image",
  "issueType": { "name": "Bug" },
  "textChange": { "original": "Original headline", "suggested": "Updated headline" },
  "createdAt": "2026-01-15T10:30:00.000Z",
  "url": "https://example.com/page",
  "guest": { "name": "Ann", "email": "a@b.c" },
  "filtered": false
}
```

`priority`, `assignee`, `reporter`, `selector`, `parentKey`, `guest` may be `null`. `filtered` is `true` when the pin's own project's status rule hides it — the client hides it by default and **View All** reveals it (D38). `status.category` is Jira's `statusCategory.key`. `parentKey` is read from `fields.parent.key` and is used only to default the next ticket's parent (D36).

### 3.3 `createIssue`

```text
Request: {
  action: "createIssue",
  payload: {
    canvasId, url, pinPosition, selector, summary, descriptionAdf,
    screenshotUploadId, attachmentUploadIds, attachmentFailures?, consoleLog, issueTypeId, projectKey,
    priorityId, assigneeAccountId, parentKey,
    textChange?               // { original, suggested } from a selection suggestion
  }
}
Auth:     Bearer, scope create | guest_create
Success:  { key, id, configVersion, warning?, deduplicated?: true }
```

Server behaviour:

1. Require non-empty `canvasId`, `url`, `pinPosition`, `summary`, `issueTypeId`, `projectKey` → else `BAD_REQUEST`. `pinPosition` must be a bounded `relX,relY` or `absX,absY` pair per §1.1 → else `VALIDATION_ERROR` before any Jira call (S2-01).
   `attachmentUploadIds` must be an array of **at most 10** ids, or absent/`null`; a non-array, or more than 10 entries, → `VALIDATION_ERROR` (`At most 10 files can be attached to one ticket (a recording counts as one).`) before any read or write, because each id costs a chunked KVS read and a Jira attachment (D101). The ceiling lives in `src/shared/attachmentLimits.js` and the form enforces the same number, so a reviewer cannot select an eleventh upload. The single `screenshotUploadId` is validated by the upload reader.

2. **Guest branch** (`scope === "guest_create"`):
   - Resolve identity from the signed `pairingId` claim → pairing → invitation. A missing/revoked pairing, or an invitation that is `inactive`/`revoked`, → `INSUFFICIENT_SCOPE`. Identity is never read from the payload (D29).
   - Invitations minted before named issuance (no `guestName`/`guestEmail`) → `VALIDATION_ERROR` ("ask for a new link").
   - `canAccessCanvas(claims, canvasId)` → else `INSUFFICIENT_SCOPE`.
   - `assigneeAccountId` required, and must be a licensed JiraTack user (`jiratack_licensed_users:<accountId>`) → else `VALIDATION_ERROR`.

3. `projectIsAllowed(projectKey, claims, { requireLive: true })` → else `INSUFFICIENT_SCOPE`: a `create`-scope token is authorised live against Jira's `CREATE_ISSUES` permission for `claims.sub` even when the project is in the `permittedProjects` snapshot, so access revoked after issuance is refused. If the permission check is unavailable, snapshot membership is the fallback; `"*"` allows any project and a missing/non-array claim fails closed. A `view` token remains claim-held via `canAccessProject(claims.permittedProjects, projectKey)` (S2-03, D9).

4. **Idempotent capture — a claim, not a read.** Before calling Jira, the action hashes
   `(canvas, canonical url, lower-cased summary, textChange, selector or pinPosition)` and
   **reserves** `pinDedupe:<hash>` with a compare-and-set (`keyPolicy: FAIL_IF_EXISTS`) carrying a
   token; a plain read-then-write lost the race when two submissions arrived together (D81).
   - The **winner** creates. Immediately after Jira accepts — before metadata and attachments — it
     overwrites the row with `{ key, id, at }` (TTL 1 h).
   - A **loser** polls the row instead of creating: a recorded ticket younger than 30 minutes is
     answered `{ ok: true, data: { key, id, configVersion, deduplicated: true, warnings: [] } }`
     without creating anything (the client says *Already on KEY — no second ticket was filed* and
     does not add a second pin for that key). A row still `pending` after a 15 s wait answers
     `INTERNAL` "That ticket is already being created" — never a second create.
   - A create Jira **rejects** releases the claim, so a retry is not blocked; a claim older than
     90 s is treated as a dead invocation and taken over; a recorded ticket older than the window
     is cleared.
   Both the created and the deduplicated path refresh the read-model index (`rm:url:*`,
   `rm:canvas:*`) for the ticket's key.

3b. When `textChange` is present it must be an object with non-empty `original` and `suggested` strings, each ≤ 2,000 chars → else `VALIDATION_ERROR`. It is normalised and stored in the property; the client also includes the pair in the description body (§8.4).

4. Project config `enabled === false` → `PROJECT_DISABLED`.

5. Normalise the URL; reject anything not `http(s)` after normalisation → `VALIDATION_ERROR`.

6. Assemble `fields`:

   - `summary` = `[JiraTack]` + client summary, prefix enforced idempotently.
   - `description` = human-readable ADF built server-side (§8.4).
   - `issuetype` = `{ id: issueTypeId }`.
   - `project` = `{ key: projectKey }`.
   - `labels` = `["jiratack"]`, plus `"jiratack-guest"` for guests.
   - `reporter` = `{ accountId: claims.sub }` for every create, guests included (P-03), never from the client; a guest create that Jira refuses (400/422) is retried without the reporter and reports `warning: "reporter-not-set"`.
   - `priority`, `assignee`, `parent` when supplied.
   - **Canvas field pre-fills (D41)** when the canvas has any: a row with a `fieldId` is added as `fields[fieldId] = value` **only** when that field is on this ticket's Create screen (see step 6b); every other row is appended to the description as `Field: value` (bare URLs get a link mark). No pre-filled value is ever dropped silently.
   - **No other custom-field entries.** Canvas, URL, position and selector go into the property, not into fields.

6b. **Create-screen check (D41).** When the canvas has pre-fills, `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes/{issueTypeId}` (as the app; paginated with `startAt`) yields the field IDs on that Create screen. If the call fails, nothing is written and everything falls back to the description; the success envelope then carries `warnings: ["prefill-unverified"]`. A pre-filled field that could not be written adds `"prefill-field-fallback"`. Managed fields (`summary`, `description`, `labels`, `issuetype`, `project`, `reporter`, `assignee`, `priority`, `parent`, `status`, …) are never writable this way.

7. `POST /rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true`.

8. Write the property: `PUT /rest/api/3/issue/{key}/properties/com.jiratack.metadata` with `{ guest?, pin, version: 1 }`, retry once. On persistent failure the call still succeeds with `warning: "metadata-not-stored"` — the ticket exists but is invisible to every JiraTack surface, so the SDK must say so.

9. If `screenshotUploadId` or any `attachmentUploadIds[]` (≤10, step 1): assemble chunks via `readScreenshotUpload`, attach via `/rest/api/3/issue/{key}/attachments` with `X-Atlassian-Token: no-check`, then delete each upload. The screenshot and every file attach **concurrently** (D67); each is isolated, so one failure costs neither the ticket nor the others. A sent screenshot the server cannot assemble or Jira refuses to store is a recorded reason (D61): the success envelope carries `warning: "screenshot-not-attached"` (and the toast says the ticket was created but its screenshot was lost), never just a log line. `screenshotExpected: true` (the capture existed but its chunked upload failed client-side) triggers the same warning with no id to assemble. Missing/expired non-screenshot file upload → log, proceed. Per-file failure → log, increment `failedAttachments`, proceed. The ticket is never blocked on an attachment, and the metadata write is never rolled back. The client sends `attachmentFailures` (0–10) when a file or recording upload failed before an upload id existed; the server surfaces `attachment-failed` in `warnings` so the ticket is still created and the loss is visible (S6-02). `warning` is `warnings[0]`.

10. Jira 400/422 → `VALIDATION_ERROR` with `details: { status, errorMessages, errors }`. Jira 429 → `RATE_LIMITED` with `details: { retryAfterSec? }` (Retry-After capped at 300 s, absent when Jira sent none): the reviewer waits and retries, the draft is kept by the client, nothing was created. Other non-2xx → `INTERNAL`. There is no field-dropping retry: no JiraTack-created field exists to drop.

### 3.3b `beginScreenshotUpload` / `uploadScreenshotChunk` (D20)

```text
beginScreenshotUpload  → { uploadId, chunkSize }
  payload: { mimeType, size, filename? }              // any type/subtype; size = base64 length
uploadScreenshotChunk  → { received: index }
  payload: { uploadId, index, data: string }          // data ≤ chunkSize base64 chars
attachmentLimits       → { enabled, uploadLimit }     // Jira's ceiling clamped to the 10 MiB product ceiling, in bytes
```

- Despite the historical name, this pipeline carries **any** file: screenshots and ticket attachments share it. `mimeType` must match `type/subtype`; there is no client-side allowlist — Jira decides what it accepts.

- `filename` is sanitised by `src/shared/filename.js` (no CR/LF, no quotes, no path separators, ≤120 chars) because it is interpolated into a multipart `Content-Disposition` header.

- `CHUNK_SIZE` = 200 KiB of base64 characters (`200 * 1024`); `MAX_CHUNKS` = 72; so `size` (base64 chars) must be `0 < size ≤ 14,745,600`. All of these live in `src/shared/attachmentLimits.js`: `UPLOAD_CHUNK_SIZE`, `UPLOAD_MAX_CHUNKS`, the derived **transport** cap `TRANSPORT_MAX_UPLOAD_BYTES = 11,059,200` bytes (what the chunked path can physically carry), and the **product** cap `MAX_UPLOAD_BYTES = 10,485,760` (10 MiB — a whole MB so the form's copy is exact). `attachmentLimits` returns **`min(Jira's uploadLimit, MAX_UPLOAD_BYTES)`**, or `MAX_UPLOAD_BYTES` when Jira reports none/0, so the client is never left unguarded; `beginScreenshotUpload` enforces the same ceiling server-side (`MAX_UPLOAD_BASE64_CHARS`) and rejects a chunk past the manifest's declared size (L-5, RC-5).

- `uploadId` is 32 hex chars, bound to the session's identity: `claims.guestId` for a guest (the reviewer), otherwise `claims.sub` (so guests on one sponsor invitation do not share upload ownership; S2-07).

- Manifest and chunks live at `screenshot:<uploadId>` and `screenshot:<uploadId>:NNN` with a 15-minute TTL, deleted after attachment.

- Another session's upload reports `NOT_FOUND`, not `FORBIDDEN`; existence is not disclosed.

- **Upload ceiling:** `beginScreenshotUpload` refuses `size > min(MAX_CHUNKS × CHUNK_SIZE, MAX_UPLOAD_BASE64_CHARS)` with `VALIDATION_ERROR`; the product ceiling is 10 MiB (`MAX_UPLOAD_BYTES = 10,485,760`, `MAX_UPLOAD_BASE64_CHARS = 13,981,016`), and `uploadScreenshotChunk` refuses a chunk that would run past the manifest's declared size (RC-5).
- **Upload starts are throttled** (D103): a fixed 60-second window allows 60 `beginScreenshotUpload` calls per identity (`claims.guestId || claims.sub`). Exceeding it → `RATE_LIMITED` with `details: { retryAfterSec }` (1–60) and the copy `Too many uploads. Wait about N seconds, then try again.` Forge storage is already scoped to the installation, so the installation is not part of the key (its ARI contains `/`, which KVS rejects); the identity is scrubbed to the KVS key class for the same reason. The counter is best-effort: a KVS read failure fails open, and the read-modify-write can lose a count under two simultaneous starts. Validation runs first, so a malformed request does not spend quota.
- **Chunks assemble concurrently** (D103): `readScreenshotUpload` reads all `manifest.chunks` (≤72) in one `Promise.all`, preserving index order; a missing or empty chunk is `VALIDATION_ERROR` "incomplete", and the unreadable upload's manifest and chunks are deleted at once rather than left to the TTL (L-4).
- Errors: `BAD_REQUEST` (invalid id/index), `VALIDATION_ERROR` (chunk empty or oversized), `NOT_FOUND` (missing, expired, or wrong owner), `RATE_LIMITED` (quota window exhausted).

- No request carries the whole image, so the ~5 MiB web-trigger body limit is never approached; the KVS 240 KiB per-value limit is why chunks are capped as they are.

### 3.4 `getTransitions`

```text
Request:  { action: "getTransitions", payload: { issueKey } }
Auth:     Bearer, scope create | view | guest_create
Success:  { transitions: [{ id, name, to: { id, name, statusCategory: { key } } }],
            descriptionText: string | null }
```

- Loads the issue through `loadJiraTackIssue`, enforcing Part 3.5 rules 1–2. Non-JiraTack issues and out-of-scope canvases/projects return `INSUFFICIENT_SCOPE`.

- `descriptionText` is the user-authored body alone, with the header, console block, and page footer removed. It is `null` when the description does not begin with a `[JiraTack…]` header.

### 3.5 `updateIssue`

```text
Request: {
  action: "updateIssue",
  payload: {
    issueKey,
    fields: {
      statusId?, priorityId?, assigneeAccountId?, summary?, descriptionText?
    }
  }
}
Auth:     Bearer, scope create | guest_create
Success:  { configVersion }
```

Authorization, all scopes including guests:

1. The issue must carry the `jiratack` label → else `INSUFFICIENT_SCOPE`.
2. `permittedProjects` must include the issue's project, and `canAccessCanvas` must allow `com.jiratack.metadata.pin.canvasId` → else `INSUFFICIENT_SCOPE`.
3. A guest `assigneeAccountId` must hold a JiraTack license → else `VALIDATION_ERROR`.
4. `descriptionText`, when present, must be a string → else `BAD_REQUEST`.

Behaviour:

- `statusId` → `POST /rest/api/3/issue/{key}/transitions` with `{ transition: { id } }`.
- `priorityId`, `assigneeAccountId`, `summary`, `descriptionText` → one `PUT /rest/api/3/issue/{key}`.
  - `priority: { id }` | `null`.
  - `assignee: { accountId }` | `null`.
  - `summary` re-adds `[JiraTack]`; empty or >215 chars → `VALIDATION_ERROR`.
  - `description` replaces **only the user body**. The server splits the existing ADF, keeps the header, console block, and page footer verbatim, and re-merges (`splitDescription` / `mergeDescription`). A description without the `[JiraTack…]` header → `VALIDATION_ERROR` ("This description is missing the JiraTack header. Edit it in Jira instead.").
- The field PUT runs **before** the transition, so a rejected field update leaves the status untouched. Jira 400 → `VALIDATION_ERROR`; Jira 429 on either call → `RATE_LIMITED` with `details: { retryAfterSec? }`: the reviewer waits. Jira's raw response body is logged server-side only and never echoed in `details` (`details: null`; S2-04).
- If the transition (the second write) fails after field updates were applied, the error reports the partial state: the message ends "The other changes were already applied." and `error.details` carries `partialUpdate: { appliedFields: [string], failed: "statusId" }` alongside any `retryAfterSec`. A status-only request has no partial state and keeps the existing error shape.

### 3.5b `updatePinPosition` (D33)

The metadata read-modify-write is serialised per issue (D106): a concurrent move re-reads the property inside the lock and patches its own fields onto the fresh copy. A lock that cannot be taken inside its bound → `RATE_LIMITED` (no `retryAfterSec`; the wait is a few seconds). If the property cannot be re-read, the move fails with `INTERNAL` rather than writing the pre-lock snapshot.

```text
Request: {
  action: "updatePinPosition",
  payload: {
    issueKey,
    pinPosition,                 // "relX,relY" or "absX,absY" (SPEC §12.2)
    selector?,                   // string or null
    captureContext?,             // element/viewport/environment as captured
    movedPixels?,                // distance the pointer travelled, CSS px
    screenshotUploadId?          // chunked upload from §3.3b
  }
}
Auth:     Bearer, scope create | guest_create
Success:  {
  configVersion,
  pin: { position, selector },
  screenshotVersion,
  screenshotAttached: boolean,
  commented: boolean,
  warnings: string[]
}
```

Authorization is identical to §3.5 (`loadJiraTackIssue`): the `jiratack` label, `permittedProjects`, and `canAccessCanvas` must all allow the issue. Guests may move pins on their permitted canvases.

Behaviour:

1. `pinPosition` must match `^-?\d+(\.\d+)?,-?\d+(\.\d+)?$`; anything else is `VALIDATION_ERROR`. A present `selector` must be a non-empty string ≤2,000 chars.
2. When `screenshotUploadId` is present, the upload is assembled (§3.3b), attached as `jiratack-<key>-<epoch-ms>.png`, and deleted from KVS. Attachment failure never fails the move: the response reports `screenshotAttached: false` and warning `screenshot-not-attached`.
3. The property is patched in place: `pin.position` and `pin.selector` are replaced (an absent selector becomes `null`), `capture` is replaced when `captureContext` is sent, and `screenshotVersion` increments only when a screenshot was actually attached. `bindingId`, `pairingId`, `guest` and `version` are preserved. Old attachments are **never** deleted.
4. A comment is posted only when the screenshot was attached **and** `movedPixels > 4`. Web triggers have no user identity, so the app is the author and the mover is named in the text:
   `Pin moved and screenshot updated by <displayName> on <2 Nov 2026, 17:42 GMT>`.
   - Licensed reviewers: `/rest/api/3/user?accountId=<claims.sub>` supplies `displayName` and `timeZone`, formatted with the zone abbreviation (`GMT`, `EST`, `CET`, or an explicit offset such as `GMT+5:30`).
   - A missing or invalid zone falls back to UTC, and the text says `UTC`.
   - Guest sessions: `sub` is the sponsor, not the mover. The comment uses the invited guest name from `metadata.guest` and UTC, because the guest's zone is not knowable.
   - Comment failure never fails the move: warning `comment-failed`.
5. A metadata write failure is the move's failure (`INTERNAL`/`VALIDATION_ERROR` from `writeMetadata`, or `RATE_LIMITED` with `details: { retryAfterSec? }` on a 429); the client reverts the pin. Two other outcomes exist since D106: the per-issue lock could not be taken (`RATE_LIMITED`, no `retryAfterSec`) or the property could not be re-read (`INTERNAL`), and both also revert.

6. The client calls this action **only after explicit confirmation**. Cancel, `Esc` or closing the overlay reverts locally and never reaches the trigger, so an unconfirmed move has no wire representation. There is no timeout.

### 3.6 `searchUsers`

```text
Request:  { action: "searchUsers", payload: { projectKey, query } }
Auth:     Bearer, scope create | guest_create
Success:  { users: [{ accountId, displayName, avatarUrl }] }
```

Proxies `GET /rest/api/3/user/assignable/search?project={projectKey}&query={query}&maxResults=N`. Handles both a plain array and `{ values: [] }`.

- `projectKey` must pass `canAccessProject(claims.permittedProjects, projectKey)` before any Jira call; a project outside the snapshot (or a missing claim) → `INSUFFICIENT_SCOPE`. `'*'` allows any key.
- Non-guest `maxResults=10`.
- Guest `maxResults=50`, then filtered to `jiratack_licensed_users` via one batched read (`findLicensedUsers`), because guests may only assign to licensed users.
- Jira 404 → `NOT_FOUND`.

### 3.7 `getIssueTypes`

```text
Request:  { action: "getIssueTypes", payload: { projectKey } }
Auth:     Bearer, scope create | guest_create
Success:  { issueTypes: [{ id, name, subtask }] }
```

`projectKey` is uppercased and trimmed, then checked with `canAccessProject(claims.permittedProjects, projectKey)` before any Jira call; a project outside the snapshot (or a missing claim) → `INSUFFICIENT_SCOPE`. `'*'` allows any key. Proxies `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes`; accepts `{ issueTypes: [] }` or `{ values: [] }`. `id` is returned as a string. Jira 404 → `NOT_FOUND`.

### 3.8 `listCanvasesForUser`

```text
Request:  { action: "listCanvasesForUser", payload: {} }
Auth:     Bearer, scope create | view          // guests are NOT allowed
Success:  { canvases: [{ canvasName, canvasKey, folder, seedKey, urlCount, urls: [string], targetUrl: string|null }] }
`seedKey` is the canvas's Jira seed ticket key read from the KVS record (null when the record key is not a Jira key). `folder` is the record's folder label (or `null`), used by the launcher to group canvases; an empty folder is not returned because it has no canvas to show. `targetUrl` is the canvas's stored root page; when an older record has none it is the first URL the canvas recorded (D97). The launcher opens it when the reviewer selects the canvas and the current page is not any represented page in `urls` (D126). Display only; the pin scan is unchanged.
```

Scans `labels = "jiratack"` with properties (pages of 100, up to 2,000) and groups by the stable canvas key `pin.canvasId`. A ticket without a key, or whose key has no record, is ignored — labels are never used to group or resolve. The CURRENT record name is returned. An admin's launcher also includes record-only canvases (a canvas just created whose seed ticket is not indexed yet); a seed key contributes its project for the filter. Returns canvases that:

- carry a key on `permittedCanvasKeys` when that claim is a list,

- overlap `permittedProjects` (a canvas with no project keys is allowed through),
- and are neither archived nor deleted.

Only tickets whose project passes `permittedProjects` contribute project keys and page URLs
to the result (S2-05); an inaccessible project's tickets never leak through a mixed-project
canvas's URL list, URL count or default page.

Used by the personal bookmarklet's launcher. The registry it groups against is read from
`canvasRegistryCache` (a stamped, preview-free snapshot); a miss or a changed
`canvasRegistryStamp` rebuilds it once from `loadCanvasRecords`. Stamps are unique per write
(timestamp plus random suffix), so two writes in one millisecond cannot leave a stale list.
Guests get their canvas list from the JWT instead.
**Claims are required, never defaulted.** The action accepts only minted claims: `sub` and `scope`
as strings, `permittedProjects` as `"*"` or an array, and `permittedCanvasKeys` as `"all"` or an
array. A missing, empty or foreign-shaped claim → `INSUFFICIENT_SCOPE` before any KVS or Jira
read; there is no `"*"` / `"all"` default (D43).
A failed `loadCanvasRecords` read is **not** an empty registry: the action returns
`REGISTRY_UNAVAILABLE` (503) and no snapshot is saved, so the launcher reports that the registry
is unavailable rather than showing no canvases (Part 9, D42).

### 3.9 `createCanvas` — admin only (D21)

```text
Request:  { action: "createCanvas", payload: {
  canvasName, targetUrl?, projectKey?, issueTypeId?,
  prefillFields?,            // D41: [{ fieldId, fieldName?, value }]
  folder?                    // D90: existing or new folder name, max 60 chars
} }
Auth:     Bearer, scope create, AND claims.isAdmin === true
Success:  { canvasName, canvasKey, key, id, projectKey, folder }   // key = seed ticket key = canvas key (D42)
```

- **Scope alone is insufficient.** `requireAdminClaims` runs before any business logic → 403 `INSUFFICIENT_SCOPE`.
- A guest token never reaches this action (its scope is not allowlisted), and guest claims are always `isAdmin: false`.
- The seed ticket is `summary: "Canvas created"`, description built with body text `JiraTack canvas created: <name>`, label `jiratack`, and metadata `{ pin: { canvas, url, position: "0,0", selector: null }, version: 1 }`. After the metadata write the seed is transitioned toward Done (best-effort; a missing transition or a refused write keeps the create status and never fails creation, D59).
- On the first captured page image, the seed ticket also gets the `jiratack-canvas-preview.png` attachment and a centered inline image in its description (best-effort; the record thumbnail remains the source of truth for cards). A repeat finds the attachment by filename and only repairs a missing inline reference.
- `url` = canonical `targetUrl` if it is `http(s)`, else `https://example.com`.
- Project is `payload.projectKey`, else the installation's `canvasTicketProject` when the caller may use it (always for user-identity calls, where Jira enforces access natively; claim-scoped otherwise), else the first enabled configured project the caller may use, else the first permitted project; none → `BAD_REQUEST`.
- Issue type is `payload.issueTypeId`, else the project config default, else the first non-subtask type; none → `BAD_REQUEST`.
- A canvas **registry record** is created from the seed ticket key (`canvas:<key>`). The seed ticket key is the canvas key (D42); the display label is a separate field.
- `folder` is trimmed and capped at 60 characters; blank means unfiled. The name is stored on `canvas:<key>.folder` and registered in `canvasFolders` (best-effort) so a newly typed folder appears in the dashboard rail immediately. The response echoes the stored `folder` (or `null`).
- **Field pre-fills (D41)** are validated with `normalizePrefillFields` (≤ 10 rows; value ≤ 2,000 chars; `fieldId` must not be a managed field) → else `BAD_REQUEST`. They are stored in KVS under `canvasAux:<sha256(canvasKey).slice(0,32)>` as `{ version: 2, prefillFields }`; an empty list deletes the key, so a recreated canvas never inherits stale values. Storage failure → `INTERNAL`.
- Seed ticket created but metadata write failed → `INTERNAL` (the canvas would be invisible, so it is reported as a failure).
- Seed ticket created but the canvas **record** write failed → `INTERNAL` ("Canvas seed ticket was created but its record could not be stored.", L-3). A failed write is never reported as a created canvas.

### 3.10 `getPriorities`

```text
Request:  { action: "getPriorities", payload: {} }
Auth:     Bearer, scope create | guest_create
Success:  { priorities: [{ id, name }] }
```

Proxies `GET /rest/api/3/priority` as the app. Accepts a plain array or `{ values: [] }`.

### 3.11 `getStyleGuide` (D51) — backfilled

```text
Request:  { action: "getStyleGuide", payload: { canvasId: string } }
Auth:     Bearer, scope create | view (guests excluded)
Success:  { ok: true, data: { colours: string[], fonts: string[] } }
```

Reads the canvas record's `styleGuide`. A canvas with no guide answers with empty arrays,
not an error, so the caller can fall back to the page's own `:root` tokens. Missing
`canvasId` → `BAD_REQUEST`; a guest without the canvas key in `permittedCanvasKeys` →
`INSUFFICIENT_SCOPE`.

### 3.12 `qaGetDecisions` / `qaSaveDecisions` (Q7)

The save is a full **snapshot** of the reviewer's decisions for that page and tool, written under a per-document lock (D106): a lock that cannot be taken → `RATE_LIMITED`, and the record is never left half-written. Two tabs are last-save-wins by design — a server-side union would resurrect a decision the reviewer cleared, because a cleared key is absent from the snapshot.

```text
Request (get):  { action: "qaGetDecisions",  payload: { canvasId, pageUrl, tool } }
Request (save): { action: "qaSaveDecisions", payload: { canvasId, pageUrl, tool,
                                                        decisions, suppressedRules } }
Auth:           Bearer, scope create | view (guests excluded)
Gate:           claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success (get):  { ok: true, data: { decisions, suppressedRules, updatedAt } }
Success (save): { ok: true, data: { saved, suppressed, updatedAt } }

decisions:       { [findingKey]: { state: "kept" | "stet", reason, by, at } }
suppressedRules: { [ruleId]:     { reason, by, at } }
```

- **Per reviewer, never shared.** The store is keyed by the calling account, so a second
  reviewer reads an empty record. The ticket is the shared audit trail.
- **Key:** `qaDecisions:<sha256(accountId):12>:<sha256(canvasId):12>:<sha256(pageUrl):16>:<tool>`.
  Hashing keeps identities and URLs out of key names.
- **Page identity** is `normalizeUrl(pageUrl)` — the shared normaliser used for pin matching,
  so tracking parameters do not split a page's decisions.
- **Server-stamped:** `by` comes from the token, never the payload. `at` is set on change and
  preserved when the state is unchanged, so pruning measures how long a decision has stood.
- **Invalid entries are dropped** (unknown `state`, over-long key, malformed row) rather than
  failing the save; one bad row must not lose the rest.
- More than 500 entries, or a record over 128 KB → `CAPACITY_EXCEEDED`.
- `tool` must match `^[a-z0-9][a-z0-9-]{0,31}$`; a missing canvas, page or tool → `BAD_REQUEST`.
- Written with a **90-day KVS TTL** (S2-10); decisions are reviewer working state, not a permanent record.

### 3.12b Lock semantics (D106, amended 2026-12-15)

Every per-key lock in the actions below is `kvsLock.withLock`: the value is `{ token, expiresAt }`, the lease is 10 s (30 s for `pinMeta:`, `canvasName:`, `qaEpicIndex:`), the wait is 3 s. A held lock → `RATE_LIMITED`. On contention an **expired lease is taken over** by overwriting the key, because Forge keeps an expired-but-unswept key visible to `FAIL_IF_EXISTS` (non-atomic — the residual race is recorded in D106); a value that is not a lease (a bare token string from the previous release) is treated as abandoned for the same reason. A `FAIL_IF_EXISTS` failure with no key present, or a failed read, is a store error and is `INTERNAL`, never "busy". The same distinction holds for the stores whose reads/writes sit inside a lock: a lock miss answers `RATE_LIMITED`, a store failure answers `INTERNAL`, and only a validation failure is `BAD_REQUEST`/`VALIDATION_ERROR` — or `NOT_FOUND` where the action documents it for an unknown id (§3.12b applies to qa settings, folders, style guides, glossaries and the dictionary).

### 3.13 `qaGetIgnore` / `qaSetIgnore` (Q17)

Add and remove compute from the canvas record **inside its lock** (D106), so two reviewers adding different terms both survive; a term already present writes nothing; a lock that cannot be taken → `RATE_LIMITED`.

```text
Request (get): { action: "qaGetIgnore", payload: { canvasId } }
Request (set): { action: "qaSetIgnore", payload: { canvasId, term, action?: "add" | "remove" } }
Auth:          Bearer, scope create | view (guests excluded)
Gate:          claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:       { ok: true, data: { terms: [{ term, by, at }], changed? } }
```

- The list lives on the **canvas record** as `qaIgnore`: shared config, not a reviewer
  decision. A brand name is a fact about the client, not an opinion, so it must not have to be
  repeated per person.
- Any reviewer who can use the pack on that canvas may add or remove; the client confirms
  before writing because it affects everyone.
- Terms are trimmed to 80 characters and matched **case-insensitively**; adding a duplicate
  keeps the existing entry (and its provenance) and reports `changed: false`. The list is
  capped at 300 entries → `CAPACITY_EXCEEDED`.
- A missing canvas → `NOT_FOUND`; a missing `canvasId` or blank `term` → `BAD_REQUEST`.

### 3.14 `qaRaise` (Q1)

A `pageUrl` over `MAX_URL_CHARS` (2,048) is refused with `VALIDATION_ERROR` before any ticket is created: the metadata write would reject it afterwards and leave a QA ticket with no property (RC-9).

```text
Request:  { action: "qaRaise", payload: {
              canvasId, canvasName?, pageUrl (≤ MAX_URL_CHARS, else VALIDATION_ERROR), projectKey?,
              cycleAt, reviewerName, pinPosition,
              work: [{ workRef, tool, toolName, label, status, raised, accepted,
                       findings: [finding], updateKey? }] } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              epic: { key, url, created } | null,
              container: { mode, epicKey, projectKey, roundId },
              tasks: [{ tool, label, key, url, created, updated, emptied, skipped }],
              failed: [{ tool, label, status, detail, budget? }],
              degraded: boolean,
              cycleId,
              warning?: "raise-capped" } }
```

- The container is chosen **before** any raise (§3.16) and is never created here. No container →
  `NO_CONTAINER`; a container whose epic no longer exists → `CONTAINER_MISSING`; a `projectKey`
  in the payload that differs from the container's project → `CONTAINER_MISMATCH`.
- `mode: "epic"` → one **task per work item** under that epic, whose description is an index of
  pages and their work items. `mode: "project"` → the same tasks with **no parent and no epic
  link**, and `degraded: true`. **No sub-tasks** in either mode.
- Issue types come from `createmeta`: the epic is the type with `hierarchyLevel: 1` (else one
  named `Epic`); the task is the project's `Task` (else its first non-subtask type). Tasks link
  to the epic through the `Epic Link` field when createmeta offers one, otherwise through
  `parent`. The task `assignee` is inherited from the container; unset means unassigned.
- `updateKey` updates an existing ticket **only when it is registered to this canvas and page**;
  anything else → `BAD_REQUEST`. Without it, a task is created.
- A work item whose contents hash the same as its recorded ticket writes **nothing** and reports
  `skipped: true`. Otherwise the previous description is archived as a comment and the
  description replaced.
- A work item with `raised: 0` and a ticket gets a comment saying it no longer requires work or
  action; its **status is untouched**. With no ticket, nothing is created.
- Summaries carry **no counts** — `[/page] [Tool]: label`. A count is only meaningful inside the
  QA session that produced it, so it lives in the body.
- Bodies are built server-side by `src/lib/qaBodies.js`; the client never sends ADF.
- `projectKey` is authorised two ways. A `"*"` claim or a key in the session's
  `permittedProjects` snapshot is allowed immediately. Otherwise — including an **empty** snapshot —
  the action asks Jira whether this **account** may create issues in that project
  (`POST /rest/api/3/permissions/check` with `accountId` and `CREATE_ISSUES`). If that check is
  unavailable, a `create` token still proceeds — createmeta has to resolve, and a
  licensed user holding a canvas token is not anonymous — while a `view` token is refused. A
  **missing** `permittedProjects` claim fails closed. The snapshot is a fast path, not the
  authority: a Jira space created after the browser connected is not in it.
- Findings are capped at 100 per work item; more than 30 work items in one raise is rejected. Up to **12 work items are processed concurrently**; results and pin offsets are returned in payload order, not completion order, and a new ticket's offset comes from its position among the creates.
- **Calls are capped at 120 per raise** (D105). An item reserves its whole worst-case cost in one tick before it starts work: a create is **four** (issue, a possible reporter-less retry, property write, the property retry), an update is three (description read, archive comment, replace). That makes the ceiling impossible to overshoot from in-flight items or retries and prevents an item being left half-applied. Items the pool cannot reserve are refused — each appears in `failed` with `{ budget: true }` and gets a `skipped: true, key: null` `tasks` entry, so the response is never sparse — and the raise still answers `ok: true` with `warning: "raise-capped"`. The ceiling counts work-item calls only; the ~7 fixed per-raise calls (canvas, container, issue types, epic link, epic existence, epic rewrite) sit outside it. A call that fails is not refunded, so a failure can only under-spend. At the shipped limits the maximum demand is 30 × 4 = 120, exactly the ceiling — it cannot overshoot, and any added per-item call or a larger `MAX_WORK` must raise the budget with it. Each raise logs items, calls, whether the ceiling was hit, concurrency, failures and elapsed ms.
- **Two work items naming the same `updateKey` are processed one at a time** (per-target lane), so each read→comment→replace cycle archives the previous body; they never interleave on one issue. Every item — success, failure or refused — has a `tasks` entry, and a failed item also appears in `failed`.
- **The epic description is a projection of the KVS work-item rows.** The final rewrite runs under a per-epic lock (30 s lease, held across a Jira call) and re-reads the rows inside it, so concurrent raises compose: the last writer writes the complete list, not its own view. A rewrite that cannot take the lock, or whose ticket read fails, is logged and deferred to the next raise — the tickets and rows already exist, and an unreadable row list is never written out as an empty index.
- **`copy-diff` findings** carry
  `evidence: { actual, expected, segments, section, comparison, lowConfidence }`. `actual` and
  `expected` are whole sentences with whitespace normalised; either may be empty. `segments` is
  the ordered word diff (`{ type: "same" | "removed" | "added", text }`) that both the panel and
  the ticket render from. `section` names the reference section, `comparison` names the
  comparison that produced the row (one work item, one ticket), and `lowConfidence` marks a
  reference that did not closely match the page. None of these keys is read by
  `ignoredTermOf()`, so a canvas ignore term never filters a copy-diff row.
- Each issue gets `com.jiratack.metadata` with `pin` and the `qa` block (§1.1): `role` is `epic`
  or `work`; `tool`, `canvasKey`, `pageUrl`, `cycleId`, `raised`, `accepted` are filled where
  they apply. Work-item pins are offset by 1.5% vertically so a group does not stack into one
  dot.

### 3.15 `qaGetTickets` (Q1)

```text
Request:  { action: "qaGetTickets", payload: { canvasId, pageUrl } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              epic: { key, url } | null,
              container: { mode, epicKey, projectKey, assigneeId, roundId, startedAt } | null,
              language: string,   // "auto" (default) or a locale id, e.g. "en", "en-GB", "es"; selector offers shipped/cached packs
              tickets: [{ key, url, tool, label, roundId, updatedAt }],
              earlier: [ same shape ],
              work: [{ tool, label, key, findings: [findingKey], updatedAt }],
              wizard: {
                drafts: [{ tool, ticket, staged, skippedWords, descriptionText,
                           descriptionEdited, scanAt, cycleAt, updatedAt }],
                submitted: [{ tool, label, key, ticket, staged, skippedWords,
                              descriptionText, descriptionEdited, scanAt, cycleAt,
                              submittedAt, updatedAt }] } } }
```

- Returns what this **canvas+page** has already been raised to, so the panel can put a link on
  each work item and offer an existing ticket to attach a re-added comparison to.
- `language` is the canvas language setting (`auto` by default); the panel resolves it against the
  page's `lang` attribute and uses it for the spelling dictionary.
- `tickets` is **this round only**; tickets from a previous round are in `earlier` and must not be
  offered for updating. `work` says which finding keys are already on each tool's ticket, so a
  reload renders the rows as they are rather than as if nothing had been filed.
- `tickets` is ordered **highest key number first**, then most recently updated: the selector
  should offer the ticket you made a moment ago, not the oldest in the project.
- Backed by `qaEpic:<sha(canvasKey):12>` (the legacy container),
  `qaWork:<sha(canvasKey):12>:<sha(page):16>:<ticketKey>` (the page listing),
  `qaWorkItem:<sha(canvasKey):12>:<sha(roundId):12>:<sha(page):16>:<tool>[:<sha(label):12>]` (legacy
  work item identity), and the D125 wizard records: `qaDraft:<sha(account):12>:<sha(canvasKey):12>:<sha(page):16>:<tool>`
  (the reviewer's draft), `qaWizard:<sha(canvasKey):12>:<sha(page):16>:<tool>:<base|sha(label):12>`
  (a submitted ticket's recorded definition, findings and key), and `qaSubmitEpic:<sha(canvasKey):12>:<sha(page):16>:<tool>`
  (the key and project of an epic created by a wizard submit, kept only until a retry or success; S2-02). The wizard UI reads `wizard`;
  the legacy container/work fields remain for the existing endpoints and tests.
- A canvas the caller cannot access → `INSUFFICIENT_SCOPE`; a missing `canvasId`/`pageUrl` →
  `BAD_REQUEST`.

### 3.15a `qaGetTicket` (D124)

```text
Request:  { action: "qaGetTicket", payload: { canvasId, pageUrl, ticketKey } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: { ticket: {
              key, summary,
              status: { name, category },
              priority, issueType, assignee, reporter,
              project: { key, name }, labels: [string], parentKey, updated,
              descriptionText } } }
```

- Reads one ticket from Jira for the View Ticket overlay. `ticketKey` must be a Jira
  issue key AND a ticket recorded on this canvas+page by `listTickets`; any other
  key → `NOT_FOUND` before Jira is called, so the app's permissions cannot be used
  to read arbitrary issues.
- Returns Jira's `summary`, `status` name/category, `priority`, issue type, assignee
  and reporter display names, project key/name, labels (max 20), parent key,
  `updated`, and the description rendered to plain text from ADF (max 20,000 chars).
  Jira 404 → `NOT_FOUND`; other Jira failures → `INTERNAL`.
- A missing/malformed `canvasId`, `pageUrl` or `ticketKey` → `BAD_REQUEST`; canvas
  access and the guest/pack gates match §3.15.

### 3.15b `qaDictionaries` (D94)

```text
Request:  { action: "qaDictionaries", payload: {} }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              bundled: [{ id, name, nativeName }],
              installed: ["fr", "de"],
              available: [{ id, name, nativeName, version, licence,
                            affUrl, dicUrl, affBytes, dicBytes,
                            affSha256, dicSha256 }] } }
```

- Metadata only. The client downloads a pack from its pinned `cdn.jsdelivr.net` URL when a page
  needs it; Forge never stores the bytes.
- `installed` is the installation's permanent list (`installationConfig.qaInstalledLanguages`).
  A page with that language in `lang` fetches it automatically.
- A page language with no bundled or installed dictionary shows the dock's
  `Download <name> dictionary` control. The download is temporary (page/session) and never
  changes installation state.
- The extension validates the fetched pair before use: allowed host/package, byte caps,
  SHA-256, Hunspell parse, and 12 everyday words for the code (§3.20).

### 3.16 `qaContainer` (Q1)

```text
Request:  { action: "qaContainer", payload: {
              canvasId, op: "bind" | "list", mode?: "epic" | "project",
              action?: "create" | "join", projectKey?, epicKey?,
              assigneeId?, assigneeName?, canvasName?, reviewerName? } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              container: { mode, epicKey, projectKey, assigneeId, assigneeName,
                           roundId, startedAt },
              created?: true, joined?: true } }
          { ok: true, data: { projectKey, epics: [{ key, summary, status, statusCategory, assigneeId }] } }
```

- The container is the round: an **epic**, or a **project** when the reviewer wants standalone
  tasks. It is stored on the canvas and read back with it by §3.15, so the panel never asks for a
  project on every raise.
- `mode: "epic", action: "create"` creates a `jiratack-qa-epic` issue in the project, with the
  optional assignee and the reviewer as reporter. `action: "join"` validates that the key exists,
  is an epic (`hierarchyLevel: 1` or named `Epic`) and belongs to `projectKey`; the epic's
  assignee is inherited when none is supplied.
- `assigneeName` is stored beside `assigneeId` so the panel can say "assigned to Josh" without a
  second lookup. The panel resolves it from Jira's assignable users (`searchUsers`, `/user/
  assignable/search` for the project) as the reviewer types; text with no chosen user is refused
  by the panel rather than silently meaning "unassigned".
- A project with no epic type cannot create one → `VALIDATION_ERROR` naming the project-only
  option. A cross-project epic → `VALIDATION_ERROR`.
- `op: "list"` checks `canAccessProject(claims.permittedProjects, projectKey)` on the resolved key
  (payload, else the stored container) before the Jira search → `INSUFFICIENT_SCOPE` otherwise;
  `'*'` allows any key. Binds keep their separate `projectIsAllowed` gate (§3.14); unlike a bind,
  the list has no live `CREATE_ISSUES` fallback, because enumerating epic titles is a read — a
  project outside the snapshot stays refused until the session is re-issued. It returns up
  to 20 open epics in the project
  (`project = X AND issuetype = Epic AND statusCategory != Done`, newest first) so joining is a
  choice rather than a key to recall. Completed epics are not a place to file new work; the panel
  filters on `statusCategory` as well, so a stale query cannot offer one.
- Binding a **different** container starts a new round: `roundId` is derived from the container
  (`epic:ET-1` or `project:ET`). No ticket is written, moved, commented on or deleted — work item
  records are scoped to the round, so they stop matching, and the panel files new tickets.

### 3.17 `qaToggleFinding` (Q1)

A `pageUrl` over `MAX_URL_CHARS` is `VALIDATION_ERROR` before any ticket is created, for the same reason as §3.14 (RC-9).

```text
Request:  { action: "qaToggleFinding", payload: {
              canvasId, pageUrl, roundId?, tool, toolName, label?,
              finding: { key, message, target?, fix?, placement?, evidence? },
              onTicket: boolean, skippedWords?: [string], cycleAt?, reviewerName? } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              key: string | null, action: "created" | "updated" | "emptied" | "unchanged" | "none",
              count: number, warning?: string | null } }
```

- One click, one finding. `onTicket: true` adds it to the work item's ticket; `false` removes it.
  The server applies **add/remove to its stored set**, so clicks commute and two reviewers cannot
  overwrite each other's view of the set.
- The work item is keyed by (canvas, round, page, tool, label), where `label` is optional (max
  120 chars) and used by copy-diff for its comparison label. A click with a `roundId` that is not
  the canvas's current round → `CONTAINER_MISMATCH`; no container → `NO_CONTAINER`. A stale tab
  therefore cannot update a ticket from a replaced round. The whole click is serialised under a
  per-work-item lease (`qaToggleFinding:<work item key>`, 30 s lease, 5 s wait; S2-08), so two
  concurrent clicks compose instead of losing one finding or filing two tickets; a lock miss →
  `RATE_LIMITED`.
- Before creating, the page listing is checked for a ticket already filed by this round for the
  same tool **and the same label**; if one exists it is adopted and updated. A missing identity
  record therefore cannot produce a second ticket, and two copy-diff comparisons do not adopt
  each other's ticket.
- The first finding creates the task, inheriting the container's assignee and epic; later clicks
  update the same key. Removing the last finding writes
  `No spelling suggestions at this time.` (per-tool text; the generic body for other tools) and
  **keeps the ticket** — nothing is deleted, so links and keys stay valid. Re-adding updates it.
- `skippedWords` (max 20, 40 chars each) are the site-dictionary words whose findings this run
  suppressed. They are stored on the work item and rendered as one line —
  `Skipped by the site dictionary: montefiore, taxol` — so an exclusion that hides a defect is
  visible to whoever reads the ticket, not only to the reviewer who added the word.
- Bodies are built server-side by `src/lib/qaBodies.js`, ordered by the finding's `evidence.percent`
  so the ticket reads top-to-bottom. Stored findings are capped (100 per work item, 300 chars per
  field, 700 chars of evidence) so the record always fits; evidence keeps `comparison` and
  diff `segments` while within that cap (adjacent same-type segments are merged, and segments are
  dropped before the actual/expected sentences if the cap bites).
- A storage failure after a successful write returns `ok` with a `warning`, rather than pretending
  the link was kept.

### 3.17b `qaCreateMeta` (D125)

```text
Request:  { action: "qaCreateMeta", payload: { canvasId, projectKey, issueTypeId? } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success (no issueTypeId):
          { ok: true, data: { projectKey,
              issueTypes: [{ id, name, subtask, hierarchyLevel, isEpic }],
              epicType: { id, name, safe, blockedFields: [string] } | null } }
Success (issueTypeId):
          { ok: true, data: { projectKey, issueTypeId, fields: [{
              id, name, required, kind, schemaType, system,
              allowedValues: [{ id, value, name }], hasDefault }] } }
```

- Reads Jira createmeta for the wizard ticket form. `canAccessProject` gates the
  project key (`INSUFFICIENT_SCOPE`). The client caches both responses per session
  per project/type; the server does not cache.
- `fields` contains `summary` (synthetic if Jira omits it), the common optional
  fields when Jira lists them (`priority`, `assignee`, `labels`, `duedate`), every
  required field for the type, and any common/required unsupported field with
  `kind: "unsupported"` so the panel can name it and block Send. `description` and
  reporter are `description`/`auto` (satisfied by the server). Supported kinds:
  `text`, `number`, `date`, `select`, `multiselect`, `user`, `labels`, `description`,
  `auto`, `unsupported`.
- `epicType.safe` is false when the epic issue type requires any field beyond
  summary/assignee (description/reporter are filled by the server); `blockedFields`
  names the required fields. The wizard only offers Create new epic when safe.
- Fields are read with createmeta pagination (up to 5 pages). Missing project/type
  → `NOT_FOUND`; Jira failures → `INTERNAL`; malformed `canvasId`/`projectKey`/
  `issueTypeId` → `BAD_REQUEST`.

### 3.17c `qaDraft` (D125)

```text
Request:  { action: "qaDraft", payload: {
              canvasId, pageUrl, tool, op?: "save" | "get" | "clear",
              draft?: { ticket, staged: [{ label, finding }], skippedWords,
                        descriptionText, descriptionEdited, scanAt?, cycleAt? } } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  save  → { ok: true, data: { saved: true, updatedAt, draft } }
          get   → { ok: true, data: { draft: draftBody | null } }
          clear → { ok: true, data: { cleared: boolean } }
```

- Stores the reviewer's wizard draft per account+canvas+page+tool (key above), so
  the ticket definition, staged finding set, checked description and scan time
  survive closing the panel or reloading. `qaSubmit` clears it; another account
  never sees it.
- `ticket` is sanitized: uppercase `projectKey`, `issueTypeId`, `summary` (250),
  `parent { mode, epicKey, newEpicSummary }`, and bounded `values` (≤80 fields,
  ≤64 KB JSON; strings ≤3000). `staged` uses `compactFinding` (≤100 findings, 300
  chars per field, ≤700 chars evidence, retaining rule/severity/placement and
  ticket-rendering evidence) and `label` (≤120). Description text is capped at
  20,000 chars; timestamps must be parseable ISO or null.
- Payloads exceeding 180 KB serialized → `CAPACITY_EXCEEDED`; invalid ticket
  definition → `VALIDATION_ERROR`; storage failure → `INTERNAL`.
- Written with a **30-day KVS TTL** (S2-10); an abandoned draft is not a permanent record.

### 3.17d `qaSubmit` (D125)

```text
Request:  { action: "qaSubmit", payload: {
              canvasId, pageUrl, tool, toolName?, label?, ticketKey?,
              ticket: { projectKey, issueTypeId, issueTypeName?, summary,
                        parent: { mode: "none" | "existing" | "create",
                                  epicKey?, newEpicSummary? },
                        values: { [fieldId]: value } },
              staged: [{ label, finding }], accepted?, skippedWords?,
              description: { text, edited }, cycleAt?, scanAt?, reviewerName? } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              key, tickets: [{ key, label, url, created, updated }],
              created, updated, count, ticket } }
```

- The single Jira write of the wizard. Rebuilds the create field payload from
  createmeta using only supported field ids; `projectIsAllowed` gates the project
  (live `CREATE_ISSUES` fallback for snapshot misses as §3.14). Always sends
  `labels: ["jiratack","jiratack-qa","jiratack-qa-<tool>"]` plus user labels,
  reporter = caller (dropped on a 400 retry as `createQaIssue`), and summary.
- A submit may target at most **30 ticket groups** (one per tool, or one per
  copy-diff comparison label); more is refused with `VALIDATION_ERROR` before any
  Jira write (S2-09). The bridge timeout for `qaSubmit` is 60 s (§5.1b).
- Required fields are validated before any Jira call; missing ones → `VALIDATION_ERROR`
  naming them. Any required field with `kind: "unsupported"` → `VALIDATION_ERROR`
  naming it and creating nothing. Priority/select/multiselect values are matched
  against allowed values; date must be `YYYY-MM-DD`; user values use `{ accountId }`.
- Parent epic: `none` standalone; `existing` validates the key is an epic in the
  same project (`VALIDATION_ERROR`/`NOT_FOUND`); `create` reads the epic type's
  schema and refuses with `VALIDATION_ERROR` naming blocked fields unless it needs
  nothing beyond summary/assignee (description/reporter filled by server). A safe
  epic is created once (summary = `newEpicSummary` or `qaEpicSummary`, labels,
  reporter, assignee), its metadata/storage recorded, and linked to the task via
  the Epic Link custom field when present or `parent` otherwise. The response
  `ticket.parent` and stored definition resolve to `mode: "existing"` with the new
  epic key. The created epic key and project are persisted under
  `qaSubmitEpic:<sha(canvasKey):12>:<sha(page):16>:<tool>` **before** the task loop
  starts; a retry after a mid-loop failure reuses that key when the epic still exists
  as an epic in the same project, instead of creating a second one (S2-02). The record
  is retry state only and is deleted once all groups succeed.
- Description: when `description.edited` is false the server generates the body
  from `staged` with `qaTaskBody`; when edited it sends `description.text`
  verbatim as body paragraphs via `buildIssueDescription`. `accepted` (0–100,
  the stet count) is emitted as the `N further finding(s) accepted (stet)` line;
  zero kept findings emit `No kept findings.`; copy-diff rows without a current
  sentence carry `near "<target>" ·`; link URLs cap at 2,000 chars — the preview
  in `src/shared/qaDescriptionText.js` mirrors all four (S9-02).
  `cycleAt`/`reviewerName`/
  `skippedWords` feed the generated context and `Skipped by Custom Terms` line.
- Lookup for update is the existing `qaWizard` record for canvas+page+tool+label, or
  a recorded `ticketKey` for the same tool/label; updates PUT the existing key
  (excluding project/issuetype/reporter) and never create a duplicate. Normal tools
  have one label (payload label); **copy-diff groups staged findings by label and
  creates/updates one ticket per comparison label**, appending the label to the
  summary/description per ticket. Each submit writes `qaWork` page ticket listing,
  metadata on create, and the `qaWizard` record; it succeeds only if all groups
  succeed, and clears the caller's draft and epic retry record for the tool.
  A Jira 429 from any group create or update answers `RATE_LIMITED` with
  `details: { retryAfterSec? }` rather than `INTERNAL`, leaving the earlier
  tickets and epic intact so the retry updates/reuses them.
- `key` is the first ticket key; `count` is the total staged findings submitted.

### 3.17e `qaAttach` (D125)

```text
Request:  { action: "qaAttach", payload: { canvasId, pageUrl, ticketKey, uploadId } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: { ticketKey, attached: true, filename } }
```

- Attaches a file uploaded through the existing `beginScreenshotUpload` /
  `uploadScreenshotChunk` pipeline to an **already-created** QA ticket. `ticketKey`
  must be recorded on this canvas+page (`listTickets`) or → `NOT_FOUND` before Jira
  is called (same guard as §3.15a). `uploadId` must be a valid 32-hex id owned by the
  caller and readable; missing/expired → `VALIDATION_ERROR`. The upload is deleted
  after the attempt. Jira attachment failure → `INTERNAL`. Attachments never block
  `qaSubmit`; the client uploads after the ticket exists and warns with Retry on
  failure.

### 3.17a Language catalogue — `selectableLanguages()` (D79, D88)

```text
Build-shipped ids: "en" (English, US), "en-GB" (English, UK), "es" (Spanish)
Shape:             { id, name, nativeName, bundled: true, version, licence }
```

- The list is **code, not data**: the build ships the `.aff`/`.dic` pairs and the catalogue is
  generated from `src/shared/languages.js`, so a canvas selector, the dock override and QA settings
  cannot disagree.
- `normaliseLanguage` keeps a region only when the build ships that variant (`en-GB` stays
  `en-GB`; `en-AU` and `en-US` fall back to `en`). `languageOf` is case-insensitive.
- There is no upload, delete or enable/disable. A language the build does not ship fails the scan
  with a message instead of being checked as English (D79).

### 3.18 `qaDictionary` (D52) — Custom Terms

Add, remove and import are read-modify-writes of one installation document, serialised under a lock (D106), so two adds both survive; a dry-run import does not lock and writes nothing; a lock that cannot be taken → `RATE_LIMITED`. A failed read inside the lock refuses the change with `INTERNAL` rather than writing the empty list back, and a failed write is `INTERNAL`, never `ok: true` with the old list.

```text
Request:  { action: "qaDictionary", payload: {
              op: "get" | "add" | "remove" | "import" | "setEnabled",
              canvasId?, word?, definition?, csv?, dryRun?, enabled? } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              words: [{ word, definition, addedBy, addedAt, source }],
              enabled?: boolean,
              version: "<dictRevision>:<canvasSwitchRevision>" (get only;
                the client cache validator — either half changing
                invalidates the entry),
              added?, duplicates?, rejected?: [{ row, reason, value }],
              preview?: boolean } }
```

- **Custom Terms are installation-wide** — a fact about the client's language, not about
  one reviewer or one page. They are learned once; a per-canvas copy would re-teach every round.
- The **canvas carries only the switch** (`customTerms: true|false`, default true), stored per canvas
  and attributed. With it off, the list is still there and the canvas simply does not apply it.
- Entries record `addedBy`, `addedAt`, an optional `definition` (≤ 280 chars; not used for checking,
  shown in the audit) and `source` (`manual` | `csv` | `migrated` | `finding`). The first
  string-only shape is still read.
- `op: "import"` takes a `word,definition` CSV (header required; `term` accepted as a synonym);
  quoted fields, doubled quotes, CRLF and BOM are handled. **Single words only** — multi-word rows
  are rejected with a reason rather than silently split, because the checker works a token at a
  time. The report says `added`, `duplicates` and `rejected[{row, reason, value}]`; `dryRun`
  returns the same report without writing. Caps: 1 MB upload, 500 words, 40 chars per word.
- `op: "setEnabled"` requires a canvas and writes the per-canvas switch.
- `op: "add"` is a reviewing act: any seat holder with `qaAvailable` may add a word (it is the same
  write as *Add to Custom Terms* on a finding). `op: "remove"` and `op: "import"` change what every
  reviewer sees and are **admin-only**: `claims.isAdmin` must be true, else `INSUFFICIENT_SCOPE`
  (D89). The dashboard enforces the same split server-side (`requireAdmin`), and hides the controls
  from non-admins.
- Guests never reach it; a missing `canvasId` on `setEnabled` → `BAD_REQUEST`.
- The list is installation-level, so `get`/`add`/`remove`/`import` need no canvas. A request that names one is checked by `canAccessCanvas`, which confines **guests** to their permitted keys; a seat holder passes every canvas (the rule is guest confinement, not per-canvas authorisation — D114). Guests are refused earlier with `INSUFFICIENT_SCOPE` ("Guests do not have QA tools."), and `remove`/`import` are additionally admin-only (above).

### 3.19 `qaWordPacks` (D52) — sector packs

```text
Request:  { action: "qaWordPacks", payload: {
              op: "list" | "words" | "set", canvasId?, id?, packs?: [string] } }
Auth:     Bearer, scope create | view (guests excluded)
Gate:     claims.qaAvailable true AND current allowlist (D144) → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              packs: [{ id, name, sector, description, language, version,
                        licence, sample, custom, wordCount, enabled }] } }
          { ok: true, data: { id, name, version, words: [string] } }
          { ok: true, data: { packs: [string] } }
```

- **Pack data is installation-wide, enabled per canvas; a read without `canvasId` is not access-checked (D114).** `op: "list"` reports the catalogue with
  `enabled` for the given canvas; `op: "set"` replaces that canvas's enabled ids; ids that no
  longer exist are dropped rather than stored, so a retired pack cannot keep suppressing words.
- `op: "words"` returns one pack's list and version. Words are **data**, not code: the extension
  checks them before the dictionary, so MV3's remote-code rule is not involved.
- The catalogue is the **provided packs** plus the installation's **custom glossaries** (`custom: true`,
  uploaded through the resolver as a word list). Both are installation-wide and enabled per canvas;
  a glossary can be removed only while no canvas enables it.
- The current provided catalogue is **two sample packs** (`sample: true`), used to prove the pipeline:
  catalogue → per-canvas switch → delivery → pre-check. They are not licensed dictionaries and
  must be replaced by a sourced, versioned list before release.
- A pack word is accepted for that canvas only; so is a word from Custom Terms (§3.18). Disabling
  a pack needs no re-parse: the engine holds each active list as a set consulted before the
  dictionary.


### 3.20 Dictionaries (D79, amended by D94)

- **No upload.** There is no `qaLangPack` action and no customer `.aff`/`.dic` upload.
- **Bundled:** English (US), English (UK), Spanish. A canvas records `auto` or a language id.
- **On demand:** other free dictionaries come from the pinned catalogue in
  `src/shared/dictionaryCatalogue.js`, fetched by the extension for a page or installed
  permanently by an admin (`setQaInstalledLanguages`).
- **Validation:** a fetched pair must parse, recognise its own words, suggest, and know at least
  75% of the twelve everyday words for its code; size and digest must match. Failure is reported,
  never checked as English.

---

## Part 4 — Resolver contracts

### 4.0 Access model (D19, D21)

Resolvers are invoked from app UI that **any logged-in site user can open**, so hiding a control is not authorisation. Enforcement is per-operation and server-side.

| Resolver | Authority | Mechanism |
| --- | --- | --- |
| `getInstallationConfig`, `setInstallationConfig` | Jira site admin | `requireAdmin(context)` |
| `getProjectConfig`, `setProjectConfig` | Jira site admin | `requireAdmin(context)` |
| `listCanvasTokens`, `revokeCanvasToken` | Jira site admin | `requireAdmin(context)` |
| `createCanvas`, `deleteCanvas`, `archiveCanvas` | Jira site admin | `requireAdmin(context)` |
| `generateCanvasToken`, `generateUserToken`, `generateGuestToken` | JiraTack seat | Seat check at issuance |
| `createCanvas`, `listTextFields` | Jira site admin | `requireAdmin(context)` inside the action |
| `dashboardAggregate` | Any Jira user | Jira permissions via `asUser()` |
| `epicPanelData`, `issuePanelData` | Any Jira user | Jira permissions via `asUser()` |

Canvas creation is **admin-only on both paths** (D21); the earlier "creation is open" rule was superseded. Panels are read surfaces scoped by Jira's own permissions, which is why page-level `access` scopes cannot be the control.

### 4.1 `generateCanvasToken`

```text
generateCanvasToken(context, payload)
  → { ok, data: { token, sessionJwt, apiUrl, sdkUrl, sdkVersion,
                  canvasId, canvasKey, canvasName, scope, permittedProjects } }
Payload: { canvasKey: string, scope: "create" | "view" }
```

1. **Validation:** `canvasKey` must name an existing canvas record (`NOT_FOUND` otherwise); `scope` must be `create` or `view` → else `BAD_REQUEST`.

2. **Seat check:** `scope === "create"` and `userAccess.hasAccess === false` → `LICENSE_INACTIVE`. `view` is not seat-checked.

3. **`computePermittedProjects(mode, record.key)`:**
   - `mode === "open"` → `"*"`.
   - Else page `GET /rest/api/3/project/search?action=browse&maxResults=100&startAt=N` as the user to completion (up to 50 pages, deduplicating keys); a full page is never collapsed to `"*"`. Exceeding the page cap fails closed with `INTERNAL` (S3-03). The result is the key array.
   - With a canvas key and a non-`*` list: page through `labels = "jiratack"` (100 per page, up to 2,000 tickets), collect the project keys of the tickets whose `pin.canvasId` equals that key, and intersect. Non-empty set and empty intersection → `NO_CANVAS_ACCESS`. An empty canvas issues the token; the viewer sees an empty overlay. A failed search is `INTERNAL`, and if the 2,000-ticket cap is hit before any ticket of this canvas appears the request fails closed rather than treating the canvas as empty. **Identity is the key (D42/D93): a renamed canvas must not look empty, which would skip the intersection and hand the token every project the viewer can browse.**
   - With no canvas key (personal and guest tokens) the intersection step is skipped.

4. **Mint:** 64-hex token, record per §2.1 including `isAdmin`, TTL 30 days, plus a signed JWT so the caller can skip an exchange round-trip. Returns `apiUrl` and `sdkUrl` resolved independently (D10) and `sdkVersion` (D13). `canvasId` and `canvasKey` are both the canvas key; `canvasName` is the record's label.

### 4.2 `dashboardAggregate`

```text
dashboardAggregate(context, {
  refresh?: boolean,       // force a Jira rescan; bypass the cache
  allowStale?: boolean,    // serve a stored summary even past the TTL, with stale:true
  search?, page?, pageSize?
}) → { ok, data: {
  canvases: [CanvasSummary], accountId, cachedAt, stale, truncated,
  configVersion, hasAccess, isAdmin, jiraBaseUrl,
  masterTicket: { key, project } | null, ticketProject: string | null,
  ticketProjects: [string], createProjects: [string],
  store: { chrome, firefox },
  meter: { users, guests, total, windowMinutes, unavailable }
} }
```
The resolver requires a JiraTack seat: `context.userAccess.hasAccess === false` → `LICENSE_INACTIVE` before any read or write (S3-05). `truncated: true` means the 2,000-ticket scan stopped with more results available, so counts and URLs may be incomplete (S3-06).
An admin's aggregate also includes canvases that exist as records but have no
indexed ticket yet (a canvas just created): they appear with zero counts so the
creator sees the canvas immediately, because Jira's property index can lag the
seed ticket by minutes. Non-admins see only canvases with tickets they can read.

CanvasSummary: { canvasName, ticketCount, openCount, urlCount,
                 urls: [{ url, ticketCount }], lastUpdated,
                 projectKeys: [string],
                 participants: [{ accountId, displayName, avatarUrl }],
                 archived: boolean,
                 seedKey: string | null, seedProject: string | null }
```
`seedKey`/`seedProject` and `masterTicket`/`ticketProjects` are read from KVS only (Phase 5, D58): the record key is the seed ticket for created canvases, and the `canvasMasterTicket:<project>` guard row names the index ticket. A missing guard or a non-Jira record key yields nulls — display only, never a list failure.
`createProjects` (D60) lists the New-canvas project options: the canvas-ticket project first, then every project the admin can create in (live `project/search?action=create`), merged with the enabled configured projects. Projects disabled in settings are excluded. The dashboard `createCanvas` resolver already accepted `projectKey` and now receives the admin's explicit choice (Jira enforces access natively); omitting it keeps the previous default.

- Query: `labels = "jiratack"` with properties, `ORDER BY created DESC`, pages of 100, cap 2,000. Hitting the cap while more pages remain sets `truncated: true` (S3-06).
- Group by `metadata.pin.canvasId`; `openCount` counts status category ≠ `done`; `urls` counts per normalised URL, sorted by count then URL; `participants` is capped at 5 (assignee and reporter).
- Canvases whose key is in `deletedCanvasKeys` are filtered out entirely; archived state is read from the canvas record (`archived: true`). A ticket without `pin.canvasId` is not attributed to any canvas.
- Sorted by `lastUpdated` descending, then canvas name.
- Runs `asUser()`, so Jira enforces project permissions natively. No `permittedProjects` filtering here.
- `hasAccess` reflects `context.userAccess.hasAccess !== false`; `isAdmin` is resolved per §4.0. A caller with `hasAccess === false` is refused before any read with `LICENSE_INACTIVE` (S3-05), not merely flagged in the response; the flags drive UI affordances for licensed callers.
- `meter` (D47) counts **distinct identities** with a heartbeat inside a 20-minute window: `user:<accountId>` and `guest:<bindingId>` (the person-level HMAC of their email, falling back to the per-invitation `guestId` on legacy invites). Returned only to admins (`isAdmin: true`); other licensed callers receive `null` (S3-05). The count is cached for 60 seconds (`dashboardMeterCache`); `unavailable: true` means the scan failed — the UI must not render that as zero. **No ceiling is enforced anywhere.**
- **Cache (D95, D144).** The per-account summary lives in `canvasSummary:<accountId>` for **10 minutes**. A request without `refresh` may return a stored summary; if it is older than the TTL and `allowStale` is true, it is returned with `stale: true` and the client asks again with `refresh: true` after painting. `cachedAt` is when the summary was computed. A cached summary whose `configVersion`, `qaPackEnabled` or effective `qaAvailable` no longer matches the installation is discarded. Cache writes larger than 220,000 characters are logged, not silently swallowed.
- **Patches, not invalidation.** Create inserts the new zero-count summary; rename patches the label; archive flips `archived`; delete removes the entry. QA terms/language/packs/style-guide/preview writes do not touch the list cache. `dashboardCreateProjects:<account>:<configVersion>` is cached for an hour; `jiraBaseUrlCache` for a day.
- **Registry failure is a distinct state.** `loadCanvasRecords` throws when the KVS query fails. `dashboardAggregate` returns `REGISTRY_UNAVAILABLE` (503) instead of an empty `canvases` list — both when computing the aggregate and when rebuilding the preview map from the records (Part 9, D42).

### 4.2b `canvasTickets`

```text
canvasTickets(context, { canvasKey, max? }) → { ok, data: { tickets, truncated } }
tickets: [{ key, summary, status, statusCategory, updated, assignee, reporter, project, url }]
```

Scans `labels = "jiratack"` (property reads, cap 2,000) and keeps tickets whose
`pin.canvasId` equals `canvasKey`. The canvas's own **seed ticket** (`issue.key ===
canvasKey`) is excluded: it is bookkeeping, not review work, even though the counts
already omit it. `max` is 1–300, default 100; `truncated` is true when the list
cap (or the 2,000-ticket site-scan cap while more pages remain; S3-06) stopped the
read. The "View tickets" JQL link (`buildJqlUrl`) applies the same exclusion with
`AND key != "<canvasKey>"`.

### 4.3 `epicPanelData`

```text
epicPanelData(context, payload) → { ok, data: { canvases: [EpicCanvasSummary], warnings, jiraBaseUrl } }
Payload: { epicKey: string }
EpicCanvasSummary: { canvasName, epicTicketCount, totalTicketCount, urlCount }
```

- Two paginated queries merged by issue key: company-managed `"Epic Link" = <epicKey>`, team-managed `parent = <epicKey>` (100 per page, cap 2,000 each; hitting the cap adds a fixed-copy warning that epic tickets may be incomplete; S3-06).
- Group by `metadata.pin.canvasId`; `urlCount` is the distinct normalised URL count.
- `epicTicketCount` counts tickets in this epic; `totalTicketCount` comes from a separate `labels = "jiratack"` scan run as the viewer (cap 2,000), so it reflects what that user can see.
- **The totals scan is cached per viewer** in `epicCanvasTotals:<accountId>` → `{ at, totals: { <canvasKey>: count }, truncated }` for **10 minutes** — the same window as the dashboard summary (D95, §4.2), and per viewer because the scan runs as that user. `at` is checked on read as well as the TTL, because Forge removes expired keys asynchronously (D108). A failed scan is **not** cached, so a transient Jira error cannot pin "totals unavailable"; a cache read or write failure falls back to the live scan and never fails the panel. A cache record that cannot be read whole (missing `at`, a non-object or array `totals`, a non-numeric or negative count) is **rejected entire and rescanned** rather than partially used, because a dropped entry would show the epic count as the canvas total with no warning. A ticket created inside the window appears in `epicTicketCount` immediately and in `totalTicketCount` when the cache expires (D109). `totalTicketCount` is floored at `epicTicketCount`, so a stale total can never render below the epic it describes; a canvas missing from the cached map (created inside the window) shows its epic count as the total.
- If the totals scan fails, `totalTicketCount` falls back to `epicTicketCount` and a warning is returned. If it hits the cap, a warning says totals may be incomplete.
- One failing epic query produces a fixed-copy warning ("Company-managed query failed."); both failing → `INTERNAL` via `internalError` (generic copy + correlation id). Raw error text is logged, never returned (D98).

### 4.4 `issuePanelData`

```text
issuePanelData(context, payload) → { ok, data: {
  isJiraTack, canvasName, url, guest, pin, textChange, screenshot,
  relatedTickets, relatedTicketsTruncated, deepLink, jiraBaseUrl
} }
Payload: { issueKey: string }
```

- First fetches the issue with `asUser()` to prove the viewer can browse it; Jira 404 or 403 → `NOT_FOUND`. Only after that read succeeds does it call `readMetadataBySearch` (`key = "<key>"` with `properties`) via `asApp()`. Absent metadata → `{ ok: true, data: { isJiraTack: false } }`.
- A failed lookup returns `INTERNAL`, never `isJiraTack: false`, so "could not verify" is not reported as "not JiraTack".
- `pin` is the full `{ canvas, url, position, selector }`; `guest` is `{ name, email }` or `null`; `textChange` is `{ original, suggested }` or `null`.
- `screenshot` is `{ filename, mimeType, dataUrl }` or `null`. It is fetched with `asUser()` from `/rest/api/3/attachment/content/{id}` and returned as a base64 `data:` URL, because UI Kit cannot authenticate a raw Jira attachment URL. The chosen file is the superseding screenshot with the highest filename timestamp (`jiratack-<key>-<epoch-ms>.<ext>`); if none exists, the newest image attachment by creation time (pre-D33 tickets have one `jiratack-<key>.<ext>`). Old attachments are never deleted, so list order is not relied on.
- `relatedTickets` scans `labels = "jiratack"` (cap 2,000, result cap 20) matching `pin.canvasId` exactly and the same normalised page URL (`normalizeUrl`), excluding self, via `asUser()`. Identity is the key (D42/D93): the label is never matched, so a rename cannot break the list, and a ticket without `pin.canvasId` has no related tickets rather than falling into a name bucket. `relatedTicketsTruncated: true` means the 20-result cap or the 2,000-ticket scan cap stopped the list (S3-06).
- `deepLink` is the page URL with `jiratack_ticket=<key>` appended.
- Jira 404 or 403 on the issue → `NOT_FOUND`.

### 4.5 `fieldMappingAudit` — retired (D18)

Removed with custom fields. There is nothing to audit.

### 4.5b Token management

```text
listCanvasTokens(context) → { ok, data: { tokens: [{ tokenRef, canvasName, userId, scope,
                                                      issuedAt, expiresAt, revoked }] } }
revokeCanvasToken(context, payload) → { ok, data: { revoked: true } }
Payload: { tokenRef?: string, token?: string }
```

- Both require Jira admin (§4.0).
- `tokenRef` is a non-reversible SHA-256 prefix (12 hex chars). Raw bearer tokens are never returned by any resolver.
- Scans the full `canvasTokens:*` prefix (all pages, not capped at 1,000), sorted by `issuedAt` descending, so older live tokens remain listable and revocable (S3-07).
- Guest records appear with `canvasName` and `userId` undefined and `scope: "guest_create"`.
- `revokeCanvasToken` resolves `tokenRef` back to the KVS key; a raw `token` is still accepted for programmatic callers. Revoking deletes the record, so new exchanges fail immediately; live JWTs survive until `exp` (≤8 h). The SDK re-exchanges on `TOKEN_EXPIRED`/`TOKEN_INVALID`, which bounds the practical window.

### 4.5c `generateGuestToken` — seat-licensed (D19)

```text
generateGuestToken(context, payload)
  → { ok, data: { token, code, installerUrl, scope: "guest_create", permittedCanvasKeys,
                  canvasAccess, permittedProjects, expiresAt, guestName, guestEmail } }
Payload: { permittedCanvasKeys: string[], guestName: string, guestEmail: string }
         // 1–50 keys, each an existing canvas record; guestName 1–200; guestEmail valid
```

- Requires a **seat** (`hasAccess !== false`), not site-admin rights → else `LICENSE_INACTIVE`.
- Each key is resolved to its record; an unknown key → `NOT_FOUND`. `canvasAccess` is the `{ key, name, targetUrl?, urls? }` list the picker and session use (D126): `name` is a label only, and `targetUrl`/`urls` are the canvas root and represented page URLs when known.
- `permittedProjects` is frozen at issuance via `computePermittedProjects(mode, null)`.
- Record has **no KVS TTL**: it carries `guestName`, `guestEmail`, `bindingId`, `issuer`, `issuedByName`, `state` (`active`|`inactive`), `issuedAt`, `linkExpiresAt` (90 days, D43) and `revoked`. The link expiry gates new devices only (D29).
- `code` is the short typed credential (`JT-XXXX-XXXX`); only `sha256(code)` is stored (`guestCodeHashes:<hash>`, D46). `installerUrl` = install web trigger with `?code=<code>`; `null` if URL resolution fails.
- **Accepted trade-off (D19):** the guest session inherits the **issuer's** browse access for the selected canvases. Seat gating, canvas scoping, and the 90-day link expiry are the compensating controls.

### 4.5d `revokeGuestInvites` — person-level (D48)

```text
revokeGuestInvites(context, { tokenRef }) → { ok, data: { revoked: number } }
```

- Same authorisation as `revokeGuestInvite`: an admin, or the invitation's sponsor with a seat.
- Resolves the invitation from `tokenRef`, reads its `bindingId`, and revokes **every** invitation with the same binding (each through the normal single-revoke path, so typed codes are deleted too).
- An invitation without a `bindingId` (pre-D27) falls back to the single revoke.
- Returns how many invitations were revoked.

### 4.5e `setQaInstalledLanguages` — admin only (D94)

```text
setQaInstalledLanguages(context, { languages: string[] })
  → { ok, data: { installedLanguages: ["fr"] } }
```

- Admin only. Every code must be in the free catalogue (`BAD_REQUEST` otherwise); duplicates are
  removed.
- Writes `installationConfig.qaInstalledLanguages`. Removal is refused with `VALIDATION_ERROR`
  while any canvas explicitly selects that language, naming the canvas.
- Installing makes pages in that language fetch the dictionary automatically; it does not
  download or store the bytes server-side.
- `getQaSettings` returns `languages` (bundled + installed), `installedLanguages`, and
  `dictionaryCatalogue` for the settings UI. `getCanvasQaTerms` returns the same combined language
  list for the canvas selector.

### 4.5f `regenerateGuestInvite` — new link, same reviewer (H-4)

```text
regenerateGuestInvite(context, { tokenRef })
  → { ok, data: { installerUrl, code, tokenRef, warning } }
```

- Admin, or the invitation's sponsor with a seat; `tokenRef` required. Revoked invitation → `TOKEN_INVALID`, unknown → `NOT_FOUND`, another sponsor's guest → `INSUFFICIENT_SCOPE`.
- The replacement invitation is created **first**, reusing the binding and resetting the pairing cap; only then is the old invitation revoked. A failed create leaves the working invitation intact.
- If the revoke fails (or throws), the response is still `ok: true` with a non-fatal `warning` string; `warning` is `null` when both steps succeeded. The new link is usable either way; the old invitation stays listed so it can be revoked manually (a guest code index row alone is unusable, because every exchange re-reads the invitation).
- `installerUrl` is the install web trigger with `?code=<code>`; `null` if URL resolution fails. `code` is the short typed credential.

### 4.6 `recoverPinsFromDescriptions` — retired (D18)

Removed with the description marker. The issue property is the source of truth, and there is no description-based recovery path.

### 4.7 `generateUserToken`
```text
generateUserToken(context, { permittedCanvasKeys? }) → { ok, data: { token, apiUrl, sdkUrl, sdkVersion } }
Payload: permittedCanvasKeys?: string[]   // omit = all canvases; [] is refused (D43)
```

1. `trackLicensedUser(context)` records the seat when present (best-effort, never throws).
2. `scope` = `view` when `userAccess.hasAccess === false`, else `create`. **A missing seat does not error.**
3. `permittedProjects` via `computePermittedProjects(mode, null)`.
4. Mint 64-hex token, record per §2.3, TTL 90 days, including `permittedCanvasKeysJson` (an array of keys or `"all"`).
5. Return token plus `apiUrl`, `sdkUrl`, `sdkVersion`. An empty selection → `VALIDATION_ERROR`.

The session JWT carries `permittedCanvasKeys`; `listCanvasesForUser` filters to it when it is an array.

### 4.7b `createExtensionLogin`

Flow 1 (D46): the JiraTack dashboard mints the one-time code the extension relays (§3.1b). Runs in the resolver, so it is the only place that knows the real Jira user.

```text
createExtensionLogin(context) → { ok, data: { code, apiUrl, sdkUrl, sdkVersion, expiresAt } }
```

1. Requires a signed-in user (`context.accountId || context.userId`); otherwise `BAD_REQUEST`.
2. `trackLicensedUser(context)` records the seat when present (best-effort).
3. **Seat gate:** `userAccess.hasAccess === false` → `LICENSE_INACTIVE`, no code written (H-2).
4. `scope` = `create`, the only scope this issuer may grant.
5. `isAdmin` via `isJiraAdmin(context)` — resolved at issuance (D21), never read from the client.
6. `permittedProjects` via `computePermittedProjects(mode, null)`.
7. Writes `extensionLoginCodes:<code>` (see §3.1b) including `scope`, with a KVS TTL equal to the 120-second lifetime and a matching `expiresAt` (one constant, D108).
8. Returns the code plus `apiUrl`/`sdkUrl`, so the extension never needs a pasted link to learn its endpoints.

A seat is required: an unlicensed user cannot obtain a login code that would exchange for a 90-day create token.

### 4.8 `deleteCanvas` / `archiveCanvas`

```text
deleteCanvas(context, payload)  → { ok, data: { canvasKey, canvasName, deleted: true, ticketCount, seedTicket } }
archiveCanvas(context, payload) → { ok, data: { canvasKey, canvasName, archived: true } }
Payload: { canvasKey: string }
```

- Admin only. Requires a key and a record (`canvasName` alone → `BAD_REQUEST`; an unknown key → `NOT_FOUND`). Scans `labels = "jiratack"` **as the app** (so a personal visibility gap cannot hide another project's tickets from the proof), paged up to the 2,000-issue cap, matching `pin.canvasId` (S3-02).
- Delete is refused when the scan cannot prove the canvas empty → `CANVAS_NOT_EMPTY` (409): past the 2,000-issue cap the scan stops early (truncated) and the error carries `details: { truncated: true }`, as it does when any ticket other than the canvas's own seed is not in status category `done`, with `{ openCount, total }` (`openCount` excludes the seed; `total` counts every canvas ticket including it). The seed goes with the canvas (deleted or marked below), so it never blocks its own canvas's deletion.
- Delete appends the canvas **key** to `deletedCanvasKeys` and deletes the canvas record (`canvas:<key>`) plus its pre-fill config (`canvasAux:<hash>`, D41).
- The seed ticket (record key, when it is a real issue key rather than generated) goes with the canvas: deleted outright, else — permission commonly withheld — marked with the `jiratack-deleted` label. `seedTicket` reports `deleted | marked | kept | none`.
- Archive sets `archived: true` on the canvas record and keeps the auxiliary config. There is no separate archive list. The seed ticket gains the `jiratack-archived` label (best-effort; the record is authoritative). Neither operation touches pin tickets.

### 4.8b `listTextFields` — admin only (D41)

```text
listTextFields(context) → { ok, data: { fields: [{ id, name, custom }] } }
```

- `GET /rest/api/3/field` as the user; keep only `schema.type === "string"` with no `schema.items` (single-line text, multi-line text, URL fields).
- Managed fields the app writes itself (`summary`, `description`, `labels`, `issuetype`, `project`, `reporter`, `assignee`, `priority`, `parent`, `status`, …) are excluded so a pre-fill can never clobber the ticket.
- Sorted by name. An empty list is valid (nothing to pre-fill); a Jira failure → `INTERNAL`.
- This is the **installation-level catalogue** (`installationConfig.textFields`); there is no per-project subset, and canvases pre-fill only from this list (D41, L-1).
- Whether a field is on a project's Create screen is **not** checked here; that is per ticket at creation time (§3.3 step 6b).

### 4.8d `assignCanvasFolder` — admin only (D43)

```text
assignCanvasFolder(context, { canvasKey, folder }) → { ok, data: { canvasKey, folder } }
```

- Admin only. `folder` is trimmed and capped at 60 characters; empty/absent clears the folder.
- Updates `canvas:<key>.folder`; a canvas can only be in one folder, and folders exist while a canvas names them.

### 4.8c Canvas pre-fill resolvers (D41)

```text
listConfiguredProjects(context) → { ok, data: { projects: ["TEST", …] } }
getCanvasConfig(context, { canvasKey }) → { ok, data: { canvasKey, canvasName, thumbnailCaptured, thumbnailNote, prefillFields } }
setCanvasConfig(context, { canvasKey, prefillFields }) → { ok, data: { canvasKey, prefillFields } }
renameCanvas(context, { canvasKey, canvasName }) → { ok, data: { canvasKey, canvasName } }
listAvailableTextFields(context) → { ok, data: { fields: [{ id, name }] } }
```

- All three require Jira admin and a canvas key; a label does not resolve.
- `listConfiguredProjects` returns the enabled project keys from the installation config; the create-canvas modal picks one so the right text-field catalogue loads.
- `getCanvasConfig` reads the record for the label and reads `canvasAux:<hash>`. `thumbnailCaptured` reports whether the record holds a card preview (`thumbnailVersion: 2` plus image data) and `thumbnailNote` carries the last failure reason recorded by `createIssue`.
- `createIssue` accepts `canvasThumbnail` (a `data:image/*` URL, ≤ 150 000 chars) and `canvasThumbnailNote` (≤ 200 chars). The preview is written to the canvas record as `thumbnail`/`thumbnailAt`/`thumbnailVersion: 2`; when no usable image arrives and the record has none, the note is stored as `thumbnailNote` so the dashboard can show why. `canvasId` must be a key with a record; anything else answers `NOT_FOUND` (a name is not an identity, and a deleted canvas is not recreated). `pin.canvas` is always the canvas **label** from the record and `pin.canvasId` the stable key. `clearCanvasPreview` clears `thumbnail`, `thumbnailVersion` and `thumbnailNote` on the record.
- `setCanvasConfig` validates through `normalizePrefillFields` → `BAD_REQUEST` on a bad row, and replaces the stored pre-fills; the record is `{ version: 2, prefillFields }`.
- `renameCanvas` changes only the label: the key and the ticket data are untouched, and the old label stays on the record's `names` as history. A label already used by another live canvas → `VALIDATION_ERROR`; a label over 215 characters → `VALIDATION_ERROR` (same ceiling as create, `MAX_CANVAS_NAME`, D102). Two renames racing for one label are serialised under a label lock (D106; 30 s lease because it spans a paged registry scan); a lock that cannot be taken → `RATE_LIMITED`. Canvas creation takes the same label lock around its duplicate-label check, seed-ticket creation and record write, and releases it as soon as the record exists (metadata write, index-ticket ensure and prefill write follow outside the lock); a create racing a create or a rename therefore cannot leave two live records with one label, and a lock miss there is `RATE_LIMITED`. Labels compare under the same normalisation as canvas identity (case and internal whitespace collapsed), so two spellings of one label clash.
- `listAvailableTextFields` returns the installation-level catalogue (`installationConfig.textFields`); the per-project lists from the first D41 cut are no longer read.

### 4.8e Canvas identity (`resolveCanvas`)

```text
resolveCanvas({ canvasKey? })     // internal helper, not a resolver
  → the `canvas:<key>` record, or null
findCanvasKeyByLabel(name)        // duplicate-label guard only
  → the live record's key whose current label matches, or null
```

A canvas is addressed by its **key** — the seed ticket key (`KAN-123`) or a generated
`c-xxxxxxxx`. `canvasId` on the wire and in a JWT is that key. A display name is a label: it is
returned for rendering, compared only when refusing a duplicate label, and never used to
resolve a record. A request carrying a label therefore answers `NOT_FOUND`; it does not scan.

`isGeneratedCanvasKey` (`c-` plus eight hex characters) distinguishes a generated key from a
Jira key; it never decides identity. `createIssue` refuses an unknown key rather than creating
a record, so a deleted canvas cannot be resurrected by writing to it.

`canvas:<key>` is the only record:

```json
{
  "version": 1,
  "key": "KAN-123",
  "name": "Current label",
  "names": ["Current label", "Label at creation"],
  "folder": "QA" | null,
  "targetUrl": "https://example.com/" | null,
  "createdAt": 1234567890000,
  "createdBy": "accountId" | null,
  "archived": false,
  "styleGuideId": "guide-…" | null,
  "thumbnailVersion": 2,
  "thumbnail": "data:image/jpeg;base64,…",
  "thumbnailNote": "why the last capture was not stored"
}
```

`names` is history for people reading a record; nothing matches on it. Two live records may
not share a current label: rename and creation both refuse with `NAME_TAKEN` /
`VALIDATION_ERROR`.

Card previews are cached separately from the dashboard summary as one map,
`canvasPreviewCache` → `{ at, previews: { <key>: dataUrl } }` (≤ 120k characters; absent when too
large), because data URLs would exceed the KVS document limit. The map is **patched on write**,
not invalidated: `setCanvasThumbnail`, `clearCanvasThumbnail` and a record delete update that
canvas's entry under the `canvasPreviewCacheLock` key, so a new or cleared preview appears
without the dashboard reading any records (D110). Every write carries `at` and a **60-minute**
TTL, and `at` is checked on read because KVS expiry is asynchronous (D108). A patch writes only
a value the **record still holds** (re-read inside the lock), because the record lock is released
before the patch: two captures of one canvas therefore converge on the record rather than on
arrival order. A record that cannot be read is not mistaken for a cleared one — the patch marks
the map for rebuild instead. A patch that cannot take the lock, throws, or would exceed the document
**deletes the map under the lock** — falling back to the marker, then to a delete, when even
that is refused — so the next read rebuilds from the records rather than serving a stale
preview. A capture that finds **no map**
writes `{ rebuild: true }` (60-minute TTL) instead: `loadPreviewCache` reports it as a rebuild,
`ensurePreviewCache` refuses to overwrite it, and the dashboard's `rebuildPreviews()` clears the
marker, reads the records and retries once, so the capture cannot be stranded while other writes
keep the map fresh. The records are read only when no
map exists — the first view, a failed patch, the hour bound, or an install whose previews exceed
the document (`createIssue` accepts a preview up to 150k, so only small ones fit and a
full-size capture is never cached; that scan is the pre-existing capacity fallback) — and the read fails closed with `REGISTRY_UNAVAILABLE`. The stamp this used
(`canvasPreviewStamp`) is gone; only the `canvasRegistryStamp` snapshot for the launcher remains.

### 4.9 Configuration resolvers

```text
getInstallationConfig(context) → { ok, data: installationConfig }
setInstallationConfig(context, payload) → { ok, data: installationConfig }
searchQaUsers(context, { query }) → { ok, data: { users: [{ accountId, displayName }] } }
getProjectConfig(context, payload) → { ok, data: ProjectConfig }
setProjectConfig(context, payload) → { ok, data: ProjectConfig }
Payload (project): { projectKey, settings? }
```

- All four require Jira admin. `searchQaUsers` (D144) is admin-only, searches Jira users by `query` via `asApp` (`/rest/api/3/user/search`, max 20) and returns only sanitised `{ accountId, displayName }` rows; empty query returns `[]`.
- `setInstallationConfig` merges `payload.projects` shallowly; the rest of the payload is assigned onto a draft, then `configVersion` and `updatedAt` are recomputed inside `mutateInstallationConfig`.
- `setInstallationConfig` sanitises `qaAllowedUsers` (D144): only objects with a valid account-id shape (1–128 `[A-Za-z0-9:_-]`), deduped by accountId, displayName stripped of control characters and capped at 120 chars, list capped at 200 entries; default `[]`. `getInstallationConfig` returns the sanitised list to admins.
- `setInstallationConfig` accepts `canvasTicketProject: "<KEY>"`: the key is uppercased and shape-checked, verified with Jira create metadata, then used to create or verify the `jiratack-canvas-index` master and its centered `jiratack-pin.png` media node before anything is written. The master transitions toward Done only after that branding lands (best-effort either way). Master/branding failures return their Jira error code, message and details; empty string clears the setting with no Jira write.
- `getProjectConfig` returns `PROJECT_DEFAULTS` merged with the stored entry, so an unknown project reads as `{ enabled: true, filteredStatusIds: null, … }`.
- The text-field **catalogue** is installation-level: `setInstallationConfig` accepts `textFields: [{ id, name }]` (drops malformed/duplicate entries, caps names at 120 chars).
- `getProjectStatuses(context, { projectKey })` is registered beside them for the project settings page.

---

## Part 5 — Bookmarklet SDK contracts

### 5.1 Init contract

```javascript
window.__jiratackInit(config)
// config: { token, apiUrl, sdkUrl, canvasId, canvasName, sdkVersion }
```

Called by the bootstrap after the SDK script loads. If `window.__jiratackActiveCanvas === config.canvasId`, it calls `__jiratackClose()` and returns.

While running, the SDK exposes the same values at `window.__jiratackConfig` — a plain object with exactly `token`, `apiUrl`, `sdkUrl`, `canvasId`, `canvasName`, `sdkVersion` — so the extension can enroll itself from a live overlay (D39; §5.1b enrollment contract).

`canvasId === "universal"` selects launcher mode and must not be treated as a canvas name.

### 5.1a Loader chain (D31)

The bootstrap delivers the SDK in two ways and reports which step failed.

```text
1. <script src="{sdkUrl}?v={sdkVersion}">            onload → __jiratackInit(c)
2. on error → fetch("{sdkUrl}?v=…&inline=1",        text → <script> textContent
               { cache: 'no-store', credentials: 'omit' })
              → executes synchronously on insert → __jiratackInit(c)
3. both fail → in-page card naming the step:
   - download refused (HTTP/network/CORS)
   - inline scripts refused by the page
   - bundle executed but `__jiratackInit` is missing
```

`inline=1` is advisory only; the web trigger serves the same body for any query string. `credentials: 'omit'` means the request is unauthenticated and cross-origin, so the web trigger **must** return `Access-Control-Allow-Origin: *` (and `Access-Control-Expose-Headers: ETag`); without it step 2 fails on exactly the sites it exists for. No `eval`, no `new Function`, no popup, no iframe.

### 5.1b SDK endpoint (`jiratack-sdk`)

```text
GET|HEAD|OPTIONS <sdkUrl>            public, no identity, no cookies
200  Content-Type: text/javascript; charset=utf-8
     Cache-Control: no-cache
     ETag: "<SDK_VERSION>"
     Access-Control-Allow-Origin: *
     Access-Control-Allow-Methods: GET, HEAD, OPTIONS
     Access-Control-Allow-Headers: If-None-Match, Content-Type
     Access-Control-Expose-Headers: ETag, Content-Length
304  when If-None-Match contains the current ETag (no body)
OPTIONS is answered by the handler with 204 (the platform may front it with 200);
     a simple GET needs no preflight
```

The body is the bundle with `__JIRATACK_SDK_VERSION__` already replaced (D13). CORS is required by the inline fallback (D31), not by the `<script src>` path, which is not a cross-origin `fetch`.

**Enrollment contract (extension, D39).** The background reads `window.__jiratackConfig` (plus a truthy `window.__jiratackActiveCanvas`) from the tab's MAIN world on a toolbar click. A candidate is only stored when `pickEnrollConfig` accepts its shape (token non-empty, https `apiUrl`) **and** a real `exchangeToken` POST to the candidate's `apiUrl` returns `ok: true`. When a stored config exists, a candidate that differs (`apiUrl` or token) must win that exchange before it can replace anything; a failed exchange keeps the stored config. A web-originated candidate can store directly only through the trusted dashboard path below; external installer enrollment always stages `jiratackPendingConfig`, opens the options page, and `jiratackConfig` changes only when the user confirms via `jiratack-replace-config` (which re-validates the pending candidate). The toolbar click is a user gesture and stores a verified first config directly; the options paste box (`jiratack-connect-config`) is an explicit local action and stores its verified config directly. This is why the extension no longer depends on a pasted bookmark and why stale `apiUrl` values self-heal with one toolbar click.

**Connect and installer binding (extension, D39 amendment).** `connect.js` sends `verifiedDashboard: true` only when `event.source` matches a Forge iframe in the current page whose Atlassian-hosted `src` path contains the JiraTack app id (`47873476-1bf1-4291-9178-a65ef01abd46`). A verified dashboard `jiratack-connect` stores or replaces the config in one click (no options page) after the background checks the exchange response's `jiraBaseUrl` matches the sending tab's site; `jiratack-open-canvas` requires the sender tab's origin to match the stored `jiraBaseUrl` origin. For any other child frame, `connect.js` shows an in-page confirmation modal (closed shadow root, Connect/Cancel, keyboard Escape) and sends `jiratack-connect` with `userConfirmed: true` only after a trusted click; a connect from a web sender without either flag is refused (`Untrusted origin.`). `jiratack-enroll` (external web page) requires the sender origin to equal the candidate `apiUrl` origin, validates the token, then always stages `jiratackPendingConfig` and answers `{ ok: false, reason: "confirmation-required" }` when it opens the options page (`origin-mismatch`/`rejected`/`invalid` for failures). Options-only messages `jiratack-connect-config` and `jiratack-replace-config` require an extension-page sender; Replace answers `{ ok: true }` or `{ ok: false, reason }` and clears the pending entry only on success. The options page is not part of the normal dashboard connect flow; its status reads a human sentence (`Connected to JiraTack on <site> (<canvas>).`) rather than the raw token/API URL.

Every enrollment path (connect, toolbar, installer page, bookmarklet, options paste) stores the `jiraBaseUrl` from a successful `exchangeToken` response and ignores any page-supplied value; `loadProjects` uses only that host (RB-1/RB-2).

**Bridge message shapes (D37, D40).** Per-action bridge timeouts (D67/S2-09): `createIssue` 60 s, `qaSubmit` 60 s, `qaRaise` 45 s, `getPinsForCanvasAndUrl` 45 s, upload/begin 30 s, everything else 20 s. The page world posts to the isolated-world `bridge.js`, which validates and relays:

```text
{ source: "jiratack", type: "resize", width: number|null, chromeWidth, sidebarWidth }
  → runtime: jiratack-resize { probeToken, width, chromeWidth, sidebarWidth } → chrome.windows.update (state normalised first)
  ← runtime: jiratack-resize-result { ok, width, message } → page: resize-result
{ source: "jiratack", type: "carry-overlay", url }
  → runtime: jiratack-carry-overlay { probeToken, url } → one-shot re-injection after the next navigation
{ source: "jiratack", type: "api-request", requestId, apiUrl, payload, headers }
  → runtime: jiratack-api → background fetch (only the configured apiUrl)
  ← runtime: jiratack-api-result { ok, status, body, text, contentType, error } → page: api-result
{ source: "jiratack", type: "record-start"|"record-stop"|"capture-tab", requestId }
  → runtime equivalents, answers via jiratack-record-* / jiratack-capture-tab-result
{ source: "jiratack", type: "guest-config", requestId, config: { token, apiUrl, sdkUrl?, ... } }
  → runtime: jiratack-guest-config { requestId, probeToken, config } — verified with
    exchangeToken and stored only if it is a composite guest token; the stored
    config's apiUrl is used, and canvasId/canvasName are fixed to guest/Guest canvases
  ← runtime: { ok: true } | { ok: false, error } → page: guest-config-result { requestId, ok, error }
{ source: "jiratack", type: "overlay-state", open: boolean, config?: object,
                      selectedCanvas?: string }
  → runtime: jiratack-overlay-state { open, config, selectedCanvas } — per-tab,
    sticky: the worker re-injects after every completed navigation until it is
    cleared, resuming with this tab's config (session key `tabCfg:<tabId>`) so
    the canvas survives; in launcher mode `selectedCanvas` becomes the resumed
    `canvasId`/`canvasName` because the choice is runtime state, not the
    enrolled config; `resumed: true` is added to the injected config
{ source: "jiratack", type: "panel-state-request", requestId, op: "get"|"set", value? }
  → runtime: jiratack-panel-state { op, value } (keyed by sender tab)
  ← { ok, value } → page: panel-state-result, value = { open, result? }
     result = { tool, url, at, data } — the last run, restored only on its URL
{ source: "jiratack", type: "dictionary-request", requestId, language, aff, dic }
  → runtime: jiratack-dictionary { language, aff, dic }
  ← runtime: { ok, language, words, missing? } | { ok: false, error, missing }
              → page: dictionary-result
{ source: "jiratack", type: "spelling-request", requestId, blocks, packs, language }
  → runtime: jiratack-spelling-run { blocks, packs, language }
  ← runtime: { ok, blocks: [{ label, issues: [{ word, suggestions }] }],
               checked, unknown, names } → page: spelling-result
{ source: "jiratack", type: "axe-request", requestId }
  → runtime: jiratack-axe-run (injects axe.js into the tab's isolated world)
  ← runtime: { ok, axeVersion, tags, rulesRun,
               violations: [{ id, impact, help, description, helpUrl, tags,
                 totalNodes, nodes: [{ target, html, summary, any, all, none }] }],
               incomplete: [{ id, impact, help, description, helpUrl, tags, totalNodes }] }
              → page: axe-result, { requestId, result }
```

**Accessibility transport (D115/D117).** `axe-result.result` carries the raw engine facts the
accessibility tool needs (the page world never sees axe itself): `target` is the flattened
selector path; `html` is capped at 300 characters; each node also carries `text` (visible text
from the live element, ≤200 chars) and `accessibleName` (aria-labelledby/aria-label/computed
accessible text, ≤200 chars) so name-related rules can show the comparison; `any`/`all`/`none`
keep at most 8 checks per node, each with `id`, `impact`, `message` (≤300 chars) and `data`
reduced to primitive values (keys ≤40 chars, strings ≤200 chars, arrays ≤8 items) so contrast
ratios and colours reach the page without shipping axe's full node graph. The worker caps each
violation at 20 nodes and reports the uncapped count as `totalNodes`; `incomplete` rules carry
their node counts only. `axe-request`/`axe-result` remain on the D112 `*` follow-up list (page
content and ids, no credentials).

**Accessibility findings (D115/D117).** The page normalises axe results into findings with
`rule`, `severity` (`critical`/`serious` → `error`; `moderate`/`minor` → `warning`),
plain-language `message` (rule title) and `fix`, `target` (selector), and
`keyParts: [rule, selector, occurrence]`. `evidence` holds `selector`, `label`, `help`,
`description`, `impact`, `wcag` (`1.4.3 AA` style), `helpUrl`, `reason`, `fix`,
`visibleText`, `accessibleName`, contrast facts
`{ ratio, expected, foreground, background, fontSize, fontWeight }` and the trimmed `html`
snippet. A name-required rule with no visible or accessible identity labels the row
`Button without an accessible name` (and variants) instead of dressing the selector as a
label; `label-content-name-mismatch` puts
`Visible text “…” · Accessible name “…”` in `reason`. The result envelope is `{ ok,
axeVersion, rulesRun, tags, violations, rules, totalNodes, totalFindings, truncated,
findings, incomplete, incompleteNodes }`; `findings` is capped at 150 while
`totalFindings`/`truncated` keep the count honest, and `incomplete` items are `{ id, help,
impact, wcag, totalNodes }` for manual review.

**Addressing and request ids (D112).** A page that sets `document.domain` has a relaxed effective origin that a URL target does not match, so both sides fall back to `*` there (the receiver is still the same window and the `event.source` guard remains). The dashboard's extension-connect message — the one-time login code — is addressed to the Jira site's origin (`jiraBaseUrl`) and never `*` (RD-10). The bridge's own traffic is addressed in both directions
to this document's own origin (`window.location.origin`), not `*`: `api-request`/`api-result`,
`dict-request`/`dict-result`, and the page's `overlay-state` — the one page-world post that
carries a credential, because `config` includes the enrolment `token`. Their listeners in
`transport.js` and `bridge.js` ignore a message whose `event.source` is not this window or whose
`event.origin` is not this document's origin, so a message queued against the old document
cannot be read after a navigation and an `api-request` — which carries the `Authorization`
header — does not land in another origin. Where the origin is opaque (`file:`, a sandboxed
frame) `*` is the only usable target, the receiver is still this same window, and `event.source`
is the remaining guard. Request ids are **96 random bits** from `crypto.getRandomValues`
(`api-<hex>`, `dict-<hex>`), not a timestamp plus a counter, so one caller cannot answer
another's request by guessing. This is defence in depth, not a boundary: the SDK shares the
page's world, so a hostile page can read the id off the request it also receives.

Other page-world posts keep `*`: resize, `record-start`/`record-stop`/`record-trace`,
`capture-tab`, `panel-state-request`, `link-check-request`, `asset-probe-request`,
`axe-request`, `spelling-request`, `dictionary-download-request`, `projects-request`,
`carry-overlay` and `open-options`. They
carry page content or ids, not credentials, and their own result listeners check
`event.source`; a sweep is a follow-up in D112, not a claim of coverage here.

**Probe authorisation (C-3).** `overlay-state` (open), `link-check-request`, `asset-probe-request`, `projects-request`, `resize` and `carry-overlay` carry `probeToken` from `window.__jiratackProbeToken`, which the worker writes only into the bridge's ISOLATED world when it starts an overlay. The worker refuses these runtime messages unless the token matches the per-tab session value **and** the overlay is open; a page script cannot mint or read it (S5-02 adds `resize`/`carry-overlay`, and closing the overlay clears the probe token and drops any pending carry in the worker). Link and asset probes use `credentials: 'omit'`. `jiratack-projects` ignores any page-supplied base URL and calls only the stored config's `jiraBaseUrl`. `guest-config` also carries the per-tab probe token and is refused unless it matches; the worker additionally requires both the stored token and the supplied token to be composite guest credentials (`^[a-f0-9]{64}\.[a-f0-9]{32}$`) and validates the new token with a real `exchangeToken` before storing it.

**Spelling transport (D51).** A language is registered once, before any text is checked: the page
sends the pair in `dictionary-request` (`.aff` < 2.1 MB, `.dic` < 6.3 MB), the worker parses it in
the offscreen document and keeps the pair in memory. A scan then names only `language`, in batches
of ≤ 150 blocks, with a 30 s timeout per batch; findings from all batches are attributed to the
block they came from. Each batch also reports `checked` (words looked up), `unknown` (looked up and
not found) and `names` (unknown, capitalised mid-sentence, skipped as proper nouns). The page uses
`unknown / checked` after the first batch: over 0.4 with at least 40 words stops the run with a
language-mismatch message rather than flagging the page.

**Dictionary gate.** Registration parses the pair and then checks it against the twelve everyday
words for its code (`src/shared/languageWords.js`). Fewer than 75% known is a registration failure:
`{ ok: false, error, missing }` with the missing words named, and the run does not start. This is
what separates a mismatched `.aff`/`.dic` pair — which parses perfectly — from a page with
hundreds of typos. Findings are grouped by lowercase word before they reach the page; each
carries `evidence.occurrences[]` (sentence, percent, anchor) so every place is marked. The worker re-primes an evicted offscreen document from its copy rather than
asking the page for megabytes again, and a scan for a language with no registered pair **fails** —
it is never checked with English. Firefox has no offscreen document and receives the pair with the
injected engine; `window.__jiratackSpelling` must not exist on the page in Chrome.

The extension manifest requires `host_permissions: ["<all_urls>"]` so the background can re-inject after a navigation (D40); `activeTab` alone is revoked by any navigation.

### 5.2 Overlay DOM contract

```text
#jiratack-overlay            position: fixed; inset: 0; pointer-events: none; z-index: 2147483647
  #jiratack-pins             position: absolute; inset: 0; pointer-events: none
    .jiratack-pin[data-key]  position: absolute; pointer-events: auto
    .jiratack-detached-cluster
  #jiratack-text-preview-host  position: fixed; inset: 0; pointer-events: none
  #jiratack-sidebar          position: fixed; right: 0; top: 0; width: 320px; height: 100vh
    .jiratack-sidebar-header
    .jiratack-filter-toggle    All / Current Page
    .jiratack-match-row        Smart / Exact / Whole page with counts (Current Page only)
    .jiratack-ticket-list
      .jiratack-ticket-card[data-key]
    .jiratack-new-ticket-form
  #jiratack-capture-popover-host  position: fixed; inset: 0; pointer-events: none
    .jiratack-capture-popover[data-kind="pin"|"text"]
  .jiratack-suggest-pill     fixed, above the overlay, one per selection
  #jiratack-toast-container  position: fixed; top: 16px; right: 336px; pointer-events: none
```

All classes are prefixed `jiratack-`. All overlay elements are removed on `__jiratackClose()`.

**Compose mode (D34).** While a ticket form is open, `#jiratack-sidebar` also carries `.jiratack-composing`:

```text
#jiratack-sidebar.jiratack-composing
  .jiratack-compose-context          compact page-URL line (replaces filters)
  .jiratack-ticket-list
    .jiratack-compose-list-toggle    "N other tickets on this page" (expandable)
  .jiratack-new-ticket-form
    .jiratack-form
      .jiratack-form-section         grouped card
        .jiratack-section-title      "Assigned to" / "Ticket" / "Evidence"
        .jiratack-section-hint
      .jiratack-form-section.jiratack-assignee-card
        .jiratack-assignee-row        Assignee + Priority; wraps when narrow
          #jiratack-assignee          typeahead, focused on open
          #jiratack-priority          always visible; last-used → Medium → first
        .jiratack-form-meta          "Reporting as …"
      .jiratack-form-grid            Project / Issue type
      #jiratack-summary              carried from the composer, 0/215
      .jiratack-textchange           standalone card, cond. on a captured text change (D35, D36)
        .jiratack-textchange-title      "Text change"
        .jiratack-textchange-toggle     role="switch", "View on page", 40x22 track
        .jiratack-textchange-edit       reopens the composer with Save
        .jiratack-textchange-original   read-only red quote
        .jiratack-textchange-suggested  green suggested text; the pair wraps
      #jiratack-description          carried from the composer
      .jiratack-attach-row           Attach files / Record screen (two buttons)
        .jiratack-attach-button
        .jiratack-record-button     .jiratack-recording while armed
      .jiratack-evidence-list        screenshot, files, video (below the row)
      .jiratack-additional           parent, console (collapsed)
      .jiratack-form-actions         sticky footer
```

The hidden native file input is `.jiratack-attachment-input`; the visible button triggers it. Text previews add `.jiratack-text-preview-original` / `-replacement` inline, or `.jiratack-text-preview-layer` with `.jiratack-text-preview-box` / `-bubble` for the fallback. All preview DOM is removed or restored on hide/cancel/create.

**Capture (D36).** There is no mode row. The single **New Pin** control is `.jiratack-pinmode-toggle` inside `.jiratack-pinmode`, with `.jiratack-pinmode-hint` under it and `aria-pressed` on the button. A selection outside JiraTack and form controls shows `.jiratack-suggest-pill`; clicking it opens `.jiratack-capture-popover[data-kind="text"]`. New Pin opens `.jiratack-capture-popover[data-kind="pin"]` with Summary/Description and a **Create ticket** button. Both composers live in `#jiratack-capture-popover-host`. Both channels resolve the screenshot after the composer's **Create ticket**, before the sidebar opens: the extension uses visible-tab capture with an in-page fallback, and the bookmarklet uses html2canvas. `.jiratack-capture-interstitial` in the sidebar is the visible skeleton wait; the tab capture hides the composer for its clean bitmap. There is no pending form state. A ticket card with a text change adds `.jiratack-ticket-textchange` (the `Original → Suggested` pair plus a `.jiratack-textchange-switch`). The preview host `#jiratack-text-preview-host` is inserted before the sidebar so it is not cleared by pin re-renders.

**Current-tab recording (D37, D63, D66, D70).** In the extension, Record screen posts `{ source: "jiratack", type: "record-start", requestId, mode? }` to `bridge.js`; the bridge relays it to the background, which ensures `offscreen.html` exists, mints the tab stream id with `chrome.tabCapture.getMediaStreamId({ targetTabId })` (that document cannot mint it) and forwards `{ type: "jiratack-offscreen-start", requestId, tabId, streamId, mode }`. The recorder is **video only**: requesting tab audio kills the renderer in Chromium, so it is never asked for. It records WebM and posts `jiratack-record-started`, `jiratack-record-result` (`dataUrl`), `jiratack-record-result-chunk` (`{ index, total, data }` 1 MB pieces for results over 1 MB) or `jiratack-record-error` back through the bridge, which forwards chunk fields unchanged. The page reassembles chunks by `requestId` (out-of-order and duplicates tolerated, exact-count completion) and the 70 s watchdog still bounds a stalled relay. Timeouts: 3 s for a fallback stream id, 8 s for the video-only open, 12 s in the worker before it errors the tab. `record-stop` stops early; the recorder caps at 60 seconds. No picker is shown. The Chrome manifest adds `tabCapture` and `offscreen`; Firefox and the bookmarklet use `getDisplayMedia` as the fallback.

The filter/match row is not rendered in compose mode, Pin mode is not installed, and the seed ticket is not listed. Rebuilding the sidebar while composing must preserve `.jiratack-new-ticket-form` (the draft belongs to a live controller).

### 5.3 `sessionStorage` keys

| Key | Value |
| --- | --- |
| `jiratack_jwt_<canvasId>` | `{ schema, tokenKey, jwt, expiresAt, scope, permittedProjects, … }` |
| `jiratack_layout_mode` | `"push"` \| `"fit"` |
| `jiratack_nav_state` | `{ canvasName, filter, selectedKey }` |

Nothing else. Never `localStorage`. `createSessionManager(storage)` accepts an injected storage adapter with `getItem`/`setItem`/`removeItem`/`keys` so a content-script extension can supply its own.

The cached session is only reused when its `schema` matches the current one and its `tokenKey` matches the configured token: `tokenKey` is a **SHA-256** digest of the canvas token (`sha256-<hex>`), or FNV-1a over 128 bits (`fnv128-<hex>`) where `crypto.subtle` is unavailable — an insecure context. The digest is computed on every exchange, including the cache-hit path. A different token, a collision-free change of algorithm or a bump of `schema` re-exchanges rather than reusing a session (D111).

### 5.4 Close contract

`window.__jiratackClose()` must:

1. Remove all `.jiratack-*` elements and the injected style.
2. Restore the original `console.error` / `console.warn`.
3. Remove all SDK-registered listeners and destroy layout controllers (fixed-shift, fit-scale).
4. Set `window.__jiratackActiveCanvas = null`.
5. Be idempotent.

---

## Part 6 — URL normalisation (client and server must match)

Single module `src/shared/urlNormalize.js`, bundled into both. D23 is the authority for the rule set.

### 6.1 Algorithm

```javascript
// 1. canonical: structure only, every non-deep-link parameter kept
canonicalUrl(input)  → lowercase scheme/host, drop fragment,
                       drop jiratack_ticket / jiratack_canvas,
                       strip trailing "/" unless root, sort params

// 2. smart identity: canonical minus noise, minus random values
normalizeUrl(input)  → drop utm_* and named trackers
                       drop cache-busters when numeric/random
                       drop version stamps when semver/random
                       KEEP-listed names survive regardless of value shape
                       drop unnamed values shaped like UUID / 32-40-64 hex /
                         10-13 digit epoch / >=16 mixed alphanumerics
                       sort survivors

// 3. full path
pathOnlyUrl(input)   → scheme + host + path, no query
```

Keep-list (overrides the value-shape rule): `id`, `page`, `p`, `q`, `query`, `search`, `filter`, `sort`, `view`, `tab`, `lang`, `locale`, `sku`, `product`, `slug`, `path`, `file`, `doc`, `issue`, `key`, `project`.

- Do not coerce `http` → `https`.
- `canonicalUrl` is what `createIssue` stores; `normalizeUrl` is what "Smart" matching compares.
- Because a stored URL keeps its query, `normalizeUrl` is idempotent over stored values.

### 6.2 Test vectors (acceptance gate — `src/shared/urlNormalize.test.js`)

`normalizeUrl`:

| Input | Output |
| --- | --- |
| `https://example.com/page` | `https://example.com/page` |
| `https://example.com/page/` | `https://example.com/page` |
| `https://Example.COM/Page` | `https://example.com/Page` |
| `https://example.com/p?page=2` | `https://example.com/p?page=2` |
| `https://example.com/p?b=2&a=1` | `https://example.com/p?a=1&b=2` |
| `https://example.com/p?utm_source=x&page=2` | `https://example.com/p?page=2` |
| `https://example.com/p?fbclid=abc&page=3` | `https://example.com/p?page=3` |
| `https://example.com/p?ts=1793315205` | `https://example.com/p` |
| `https://example.com/p?v=1.2.3` | `https://example.com/p` |
| `https://example.com/p?session=8f14e45fceea167a5a36dedd4bea2543` | `https://example.com/p` |
| `https://example.com/p?sid=abc123def456ghi789` | `https://example.com/p` |
| `https://example.com/p?sku=ABC123456789012345` | unchanged (keep-list wins) |
| `https://example.com/p?id=8f14e45fceea167a5a36dedd4bea2543` | unchanged (keep-list wins) |
| `https://example.com/p?jiratack_ticket=KAN-15&page=2` | `https://example.com/p?page=2` |
| `http://example.com/page` | `http://example.com/page` |

`canonicalUrl`: keeps every non-deep-link parameter (`?session=…` survives), sorts, strips fragment and trailing slash.
`pathOnlyUrl`: drops the query entirely; `https://example.com/p?x=1` → `https://example.com/p`.

### 6.3 `stripDeepLinkParams`

Removes only `jiratack_ticket` / `jiratack_canvas`, preserving every other parameter as written (used for display and seed-ticket targets):

| Input | Output |
| --- | --- |
| `https://example.com/page?jiratack_ticket=KAN-15&foo=bar` | `https://example.com/page?foo=bar` |
| `https://example.com/page?jiratack_canvas=Q3&foo=bar` | `https://example.com/page?foo=bar` |

### 6.4 Match modes

```text
urlMatches(pinUrl, currentUrl, mode) → boolean
modes: 'smart' (default) | 'exact' | 'path' | 'all'
  smart → normalizeUrl(pinUrl) === normalizeUrl(currentUrl)
  exact → canonicalUrl(pinUrl) === canonicalUrl(currentUrl)
  path  → pathOnlyUrl(pinUrl) === pathOnlyUrl(currentUrl)
  all   → true (no filtering)
```

`filterPinsByUrl(pins, currentUrl, mode)` and `countPinsByUrl(pins, currentUrl)` wrap this for the sidebar and the pin layer, so the list and the pins can never disagree.

Run `node --test src/shared/urlNormalize.test.js` before touching any of it. The vector file, not this table, is the gate.

---

## Part 7 — JQL templates

All pin queries are label-plus-property. **No JQL references a custom field**; `jiratackCanvas` (the entity-property alias) may be used for canvas-exact filtering where indexed.

### 7.1 Overlay query (`getPinsForCanvasAndUrl`)

```text
jql:        labels = "jiratack" ORDER BY created ASC
properties: ["com.jiratack.metadata"]
fields:     summary, status, priority, assignee, reporter, issuetype, created,
            project
maxResults: 100 (paginated, cap 2,000)
```

Canvas and URL matching happen in memory against the property (`metadata.pin.canvasId`, `metadata.pin.url`). `project` is fetched so `permittedProjects` filtering and per-project status rules are possible before anything reaches the client.

### 7.2 Status rule (D38)

The single visibility rule lives in project settings:

1. `isFilteredStatus(status, projectConfig)` (in `src/lib/statusFilter.js`; unit-tested there): when `projectConfig.filteredStatusIds` is set, membership in that list by status ID; otherwise `status.statusCategory.key === 'done'`.
2. `getPins` stamps `pin.filtered` from that pin's own project's rule before returning.
3. `isRemovedStatus(status)` — name trimmed/lowercased equals `removed` — is skipped in `getPins` regardless of the rule or the overlay toggle.

Retirement (`retirementDays`, `getEffectiveRetirementDays`, `canvasProjectCache`) was removed with this change (supersedes the D14 mechanism; see D38). The sidebar's **View All** / **Filter By Status** toggle is display-only and applies on the client without a refetch.

### 7.3 Dashboard / canvas list

```text
jql:        labels = "jiratack" ORDER BY created DESC
properties: ["com.jiratack.metadata"]
fields:     status, updated, assignee, reporter, project
maxResults: 100 (paginated, cap 2,000)
```

### 7.4 Epic panel (merge two queries)

```text
Company-managed: "Epic Link" = "<epicKey>"
Team-managed:    parent = "<epicKey>"
properties:      ["com.jiratack.metadata"]
fields:          project
maxResults:      100 each
```

Both queries are issue-only; canvas membership is decided from the property after the merge.

### 7.5 Issue panel related

```text
jql:        labels = "jiratack" ORDER BY created ASC
properties: ["com.jiratack.metadata"]
fields:     summary, status, issuetype
maxResults: 100 (paginated, cap 2,000; result cap 20)
```

Matching on `pin.canvasId` + `pin.url` happens in memory, excluding the current issue (identity is the key; a label is never matched).

### 7.6 Recovery candidates — retired (D18)

Removed with the description marker. No recovery pass exists.

---

## Part 8 — ADF contracts

### 8.1 Serializer output

The ticket form uses a **plain textarea**, not a rich-text editor. `descriptionToAdf(text)` splits on newlines and runs each line through `serializeToAdf`:

| Input | ADF output |
| --- | --- |
| empty or whitespace-only text | `null` (no description) |
| blank line | `{ type: "paragraph" }` |
| line of text | `{ type: "paragraph", content: [{ type: "text", text: "…" }] }` |

Root: `{ type: "doc", version: 1, content: [nodes] }`.

`serializeToAdf` accepts an ADF-shaped document and maps `paragraph`, `text`, `bulletList`, `orderedList`, `listItem`, and `hardBreak`; unsupported node types degrade to a paragraph with a `console.warn`. The client never constructs lists or marks, because the textarea cannot express them.

`textToAdf()` is the server-side plain-text equivalent, used for seed tickets and for `descriptionText` merges. `adfToText()` is its inverse, used to extract the editable body.

### 8.2 Empty description

Empty or whitespace-only input yields no body paragraphs. The server still emits the header and, when present, the console block and page footer.

### 8.3 Console log append (server-side)

If `consoleLog` is a non-empty string, insert before the footer:

```json
[
  { "type": "paragraph", "content": [{ "type": "text", "text": "Console output:", "marks": [{ "type": "strong" }] }] },
  { "type": "codeBlock", "attrs": {}, "content": [{ "type": "text", "text": "<consoleLog>" }] }
]
```

Client formatting, one line per entry:

```text
[error] TypeError: Cannot read property 'x' of undefined (at main.js:142)
[warn] Deprecated API usage: getElementByClass (at app.js:89)
```

`[level] message (source)` when a source is known, `[level] message` otherwise. Level lowercase. Buffer holds the last 50 entries. `consoleLog` is capped server-side (§8.5), and a clipped log carries a truncation line after the code block.

### 8.4 Description structure and metadata storage

The description is human-readable ADF only. Machine data lives in the property (§1.1); nothing is appended to or parsed out of the description.

```text
[ JiraTack ]                                   bold paragraph
    or [ JiraTack Guest: <name> ]
<user body paragraphs>
Console output:                                bold, only when a log is included
<codeBlock>
Page: <link to the canonical URL>              footer paragraph
```

Rules:

- The header is always the **first** node and must start with `[JiraTack`.
- The footer is the **last** node and must start with `Page:`.
- The console block, when present, sits immediately before the footer. The capture line (when present) sits immediately before the footer, or before the console block when both exist.
- `splitDescription()` identifies the header, console block, capture line and footer by those markers; `mergeDescription()` re-emits them in the same order around a new body.
- Editing a description with no recognisable header fails closed (`VALIDATION_ERROR`) rather than rebuilding the document, so a malformed ticket cannot lose its guest identity.
- The property is written immediately after issue creation and is the source of truth. There is no JSON in the description and no marker to recover from.

---

## Part 9 — Error code registry

| Code | HTTP | Meaning | Client behaviour |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Malformed payload | Toast: check the form and retry |
| `PAYLOAD_TOO_LARGE` | 413 | Request body over 5 MiB, refused before parsing (D102) | The client retries with a smaller payload; a capture is never this large |
| `TOKEN_INVALID` | 401 | Token missing, revoked, unknown, or signature invalid | Re-exchange once; then "Session expired. Reopen the bookmarklet." |
| `TOKEN_EXPIRED` | 401 | Token or JWT past expiry | Same, with a hint to regenerate from Jira |
| `INSUFFICIENT_SCOPE` | 403 | Scope, canvas, project, or admin claim denies the action | UI is gated; if reached, "View-only or no access to this project." |
| `LICENSE_INACTIVE` | 403 | Installation or seat not licensed | Persistent red banner in the sidebar |
| `NO_CANVAS_ACCESS` | 403 | No browse access to any project in the canvas | Shown when minting a token or guest link |
| `CANVAS_NOT_EMPTY` | 409 | Delete refused; open tickets remain | Inline admin error with the open count |
| `PAIRING_LIMIT` | 409 | Invite link has reached its 10-pairing cap; delegator must regenerate | Installer page asks for a new link |
| `CAPACITY_EXCEEDED` | 409 | Reviewer-slot cap reached. Registered this pass, not yet enforced | Reserved for the capacity sprint |
| `NOT_FOUND` | 404 | Ticket, project, canvas, or upload not found | Toast "Not found." |
| `PROJECT_DISABLED` | 422 | JiraTack disabled for the target project | Inline error on the project selector |
| `VALIDATION_ERROR` | 422 | Invalid input, expired upload, or Jira rejected the payload | Inline field errors plus Jira's messages |
| `UPGRADE_REQUIRED` | 403 | The QA pack is not enabled for this installation or the caller is not on the admin's `qaAllowedUsers` allowlist (`qaAvailable` claim/current allowlist false, D144) | Hide the QA surface; never a silent failure |
| `REGISTRY_UNAVAILABLE` | 503 | The canvas registry (`canvas:*` KVS query) could not be read | Dashboard banner / launcher error: "The canvas registry is unavailable; try again in a moment." Never an empty canvas list |
| `INTERNAL` | 500 | Unexpected server failure | Toast "Something went wrong — try again." with a `ref <correlationId>`; `error.details.correlationId` keys the `[JiraTack]` log line (§9.1) |
| `RATE_LIMITED` | 429 | Jira or a per-key lock refused the write/read | Wait the advertised `Retry-After` (capped at 300 s) and retry; no state was lost |

Every web-trigger action error uses this table; no action forces HTTP 200 for an `ok: false` envelope (S2-06). `ok: false` bodies keep the `{ ok: false, error }` shape whatever their HTTP status.

### 8.5 Server-side limits on description inputs (M-3, D100)

Everything a request can put into a description on the **create and update**
paths is bounded at the server, not only in the browser. Limits live in
`src/lib/issueDescription.js` (`DESCRIPTION_LIMITS`); the caption ceiling is
`MAX_URL_CHARS` in `src/shared/urlNormalize.js`.

| Input | Limit | Behaviour past it |
| --- | --- | --- |
| Body ADF (client) | 20,000 characters, 500 block nodes, 2,000 inline nodes, depth 8 | Only `paragraph`, `bulletList`, `orderedList`, `listItem`, `text`, `hardBreak` and the `strong`/`em`/`code` marks are rebuilt; other nodes and all `attrs` are dropped; a list left with no children is dropped too (an empty list is not valid ADF). A clipped body ends with a `[JiraTack] The description was truncated…` line. Inline nodes need their own ceiling because a paragraph of `hardBreak`s costs no characters and no block nodes |
| `bodyText` (server) | none | Built by `textToAdf` from server-held text; the only request-influenced case is the seed name, capped at 215 characters |
| `descriptionText` (update) | 20,000 characters, then the same block/inline/depth budgets | `VALIDATION_ERROR` for the length; a body rebuilt from many short lines is clipped by the ADF budgets with the truncation line |
| Footer capture line / console block | peeled as server-owned | `splitDescription` returns `console` and `capture` separately, so `mergeDescription` re-emits them after a body edit. The capture line is recognised by the exact D51 vocabulary (viewports, a known browser `on` a known OS, or the viewport followed by ` · ` and that environment — nothing else, and the DPR is a fixed decimal); a body paragraph that is only that text is treated as the capture line |
| `consoleLog` | 8,000 characters | Clipped; a `[JiraTack] The console output was truncated…` line follows the code block |
| `captureContext.viewport.width/height` | positive integer ≤ 20,000 | A non-numeric or absent value drops the viewport part of the line |
| `captureContext.viewport.devicePixelRatio` | positive number ≤ 10 | Used only as the `@ N×` suffix |
| `captureContext.environment.browser/os` | 80 characters, then a known value | A value outside the vocabulary `captureNode`/`splitDescription` share (`Chrome\|Firefox\|Safari\|Edge\|Unknown`, `Windows\|Android\|iOS\|macOS\|Linux\|Unknown`) becomes `Unknown`, so the rendered line is always one the splitter peels |
| `url` (create, canonical form) | 2,048 characters | `VALIDATION_ERROR`, before anything is written; the same string is the footer link and the issue property |
| Other `captureContext` fields | not written | The description line names only viewport and browser/OS; the rest rides in the issue property |

`createIssue` passes `payload.descriptionAdf` through `sanitiseBodyAdf()`
before building the description; seed and QA bodies are server-built and are not
sanitised (their own builders cap their lists and finding text). The capture
line and console block are bounded inside `buildIssueDescription`, the single
sink every caller uses; a footer URL over the ceiling is replaced by the
truncation line rather than rendered. When a log is clipped, the truncation line
travels with the console block. `splitDescription` peels the D51 capture line
and then locates the console block before it, so both are re-emitted by
`mergeDescription` and editing the description does not drop the log or the
capture line, whether or not the log was clipped.

### 9.1 Correlation ids for internal errors (D98)

`src/lib/errors.js` owns the boundary. `internalError(error, where)` — and
`internalErrorResponse` for the web-trigger envelope — generates a 16-hex `correlationId`,
logs the **raw** error as `[JiraTack] <where> failed (<id>): <error>`, and returns
`INTERNAL` with `message: "Something went wrong — try again. (ref <id>)"` and
`details: { correlationId }`. No `e.message`, stack, Jira/KVS internals or serialised
payload from a caught exception reaches one of these responses; the id lets a reported
failure be matched to its log line.
Every unexpected-failure catch in resolvers and web triggers uses this helper, so the
same shape arrives over `@forge/bridge` invoke and the web-trigger envelope (HTTP 500).
Hard-coded, actionable messages for other codes (`VALIDATION_ERROR`, `REGISTRY_UNAVAILABLE`,
rate limits, partial updates) and their deliberate Jira field-error `details` are unchanged;
the few pre-existing `INTERNAL` results that forward Jira's structured response body as
`details` are outside this helper's boundary.

---

## Part 10 — Package and manifest

### 10.1 `manifest.yml`

```yaml
app:
  id: ari:cloud:ecosystem::app/47873476-1bf1-4291-9178-a65ef01abd46
  runtime:
    name: nodejs24.x
  licensing:
    enabled: true
permissions:
  scopes:
    - storage:app
    - read:jira-work
    - write:jira-work
    - read:jira-user
modules:
  jira:globalPage:
    - key: jiratack-dashboard
      resource: dashboard-ui
      resolver:
        function: resolver
      title: JiraTack Canvases
  jira:adminPage:
    - key: jiratack-admin
      resource: admin-ui
      resolver:
        function: resolver
      render: native
      title: JiraTack
  jira:projectSettingsPage:
    - key: jiratack-project-config
      resource: project-config-ui
      resolver:
        function: resolver
      render: native
      title: JiraTack
  jira:entityProperty:
    - key: jiratack-metadata
      entityType: issue
      propertyKey: com.jiratack.metadata
      values:
        - path: pin.canvasId
          type: string
          searchAlias: jiratackCanvas
  jira:issuePanel:
    - key: jiratack-epic-panel
      resource: epic-panel-ui
      resolver:
        function: resolver
      render: native
      title: JiraTack Canvases
      icon: https://developer.atlassian.com/platform/forge/images/icons/issue-panel-icon.svg
      displayConditions:
        issueType: Epic
    - key: jiratack-issue-panel
      resource: issue-panel-ui
      resolver:
        function: resolver
      render: native
      title: JiraTack
      icon: https://developer.atlassian.com/platform/forge/images/icons/issue-panel-icon.svg
  function:
    - key: resolver
      handler: resolvers/index.handler
    - key: webtrigger-api
      handler: webtrigger/api.handler
    - key: webtrigger-sdk
      handler: webtrigger/sdk.handler
    - key: webtrigger-install
      handler: webtrigger/install.handler
  webtrigger:
    - key: jiratack-api
      function: webtrigger-api
    - key: jiratack-sdk
      function: webtrigger-sdk
    - key: jiratack-install
      function: webtrigger-install
resources:
  - key: dashboard-ui
    path: dist/dashboard
  - key: epic-panel-ui
    path: src/ui-kit/epic-panel/index.jsx
  - key: issue-panel-ui
    path: src/ui-kit/issue-panel/index.jsx
  - key: project-config-ui
    path: src/ui-kit/project-config/index.jsx
  - key: admin-ui
    path: src/ui-kit/admin/index.jsx
```

Key points:

- `render: native` on the four UI Kit surfaces; **not** on `jira:globalPage` (Custom UI).
- Only four scopes are requested. `manage:jira-project` and `manage:jira-configuration` were removed with custom-field provisioning (D18); any future field or screen manipulation needs both plus a decision entry.
- Changing the scope list requires `forge install --upgrade -e development` before `forge deploy`, or Forge refuses the deploy.
- `jira:entityProperty` is required for the `jiratackCanvas` alias. Indexing is not retroactive.
- Three web triggers: API, SDK bundle, guest installer page. The installer is public HTML and must stay dependency-free.
- No `external.fetch.backend` egress (removed 2026-10-27, D16). The app makes no outbound HTTP outside `requestJira`. Dynamic web triggers mean the app is not Runs-on-Atlassian eligible.
- `permissions` is top-level, not nested under `app`.
- `function.handler` paths are relative to `src/` (no `src/` prefix).
- UI Kit `resources.path` includes the entry filename; the dashboard resource stays a directory.
- `jira:issuePanel` entries require an `icon`.

### 10.2 `package.json`

```json
{
  "name": "jiratack",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "build:bookmarklet": "vite build --config vite.bookmarklet.config.js",
    "build:dashboard": "vite build --config vite.dashboard.config.js",
    "build:spelling": "vite build --config vite.spelling.config.js",
    "build": "npm run build:bookmarklet && npm run build:dashboard && npm run build:spelling && node scripts/embed-sdk.js",
    "deploy": "npm run build && npm run build:extension && forge deploy -e development",
    "tunnel": "forge tunnel",
    "build:extension": "node scripts/build-extension.js",
    "icons": "node scripts/make-icons.js",
    "test:unit": "node --import ./scripts/test-support/register.mjs --test src/shared/*.test.js src/lib/*.test.js src/bookmarklet/*.test.js src/custom-ui/**/*.test.js",
    "test:resolvers": "node --import ./scripts/test-support/register.mjs --test src/resolvers/actions/*.test.js src/webtrigger/actions/*.test.js src/webtrigger/middleware/*.test.js",
    "test": "npm run test:unit && npm run test:resolvers",
    "test:extension": "node scripts/extension-harness/run.mjs",
    "baseline:check": "node scripts/baseline.mjs check",
    "baseline:record": "node scripts/baseline.mjs record",
    "changelog:since": "node scripts/changelog.mjs"
  },
  "dependencies": {
    "@forge/api": "^4",
    "@forge/bridge": "^5",
    "@forge/kvs": "^1",
    "@forge/react": "^11",
    "@forge/resolver": "^1",
    "axe-core": "^4.14.0",
    "compromise": "^14.22.0",
    "dictionary-en": "^4.0.0",
    "dictionary-es": "^4.0.0",
    "html2canvas": "^1.4",
    "jsonwebtoken": "^9",
    "nspell": "^2.1.5"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^4",
    "forge-cli": "latest",
    "react": "^18",
    "react-dom": "^18",
    "vite": "^5"
  }
}
```

No Tiptap dependency: the form uses a textarea and `serializeToAdf`. `npm run build` regenerates `dist/bookmarklet/jiratack.js`, `src/lib/sdk-bundle.js`, and `src/lib/version.js` (`SDK_VERSION` = first 12 hex of the bundle hash, D13).

---

## Part 11 — Decisions

All decisions live in `DECISIONS.md`, which is authoritative. There are no open decisions at contract level: D10 (web trigger URL discovery) and D13–D17 are resolved; D18–D23 cover storage, authorisation, uploads, the admin claim, delivery and page identity; D24–D28 cover the binding, capacity, invite TTL, ticket linkage and init contract.

If a contract here contradicts a decision, the decision wins — and this file is the thing to fix.

---

## Part 12 — Pairing and installer contracts

Reference contracts for the pairing model (D24) and the guest installer (S4). Written against the code as built; the code is the implementation, this is the quotable shape.

### 12.1 Composite token wire format

```text
canvasToken := inviteToken                       // bare: personal and canvas tokens only
             | inviteToken "." installId         // composite: the only guest-invite form

installId   := /^[a-f0-9]{32}$/                  // 32 lowercase hex
inviteToken := opaque, existing 64-hex format
```

- `buildCompositeToken` never emits a trailing dot; an absent installId yields the bare token. That bare form is valid for personal and canvas tokens, but a bare token resolving to a `guest_create` record is refused (§3.1, D113).
- A trailing dot, a UUID-shaped suffix, or any non-matching suffix is a **malformed composite**.
- No second installId format is accepted anywhere: generation, parsing, installer validation and tests all use the one regex in `src/lib/credentialsModel.js` (`INSTALL_ID_RE`). The installer's inline client script mirrors the pattern from that constant.

### 12.2 Parser and builder

`src/lib/tokenParser.js`, pure (no Forge imports):

```js
parseCompositeToken(raw) →
  | { inviteToken: raw,    installId: '',       composite: false }              // no dot
  | { inviteToken: prefix, installId: suffix,   composite: true }               // dot + INSTALL_ID_RE
  | { inviteToken: raw,    installId: '',       composite: false,
      malformedComposite: true }                                                // dot + bad suffix

buildCompositeToken(inviteToken, installId) → installId ? `${inviteToken}.${installId}` : inviteToken
```

**Fall-through rule.** `exchangeToken` treats `malformedComposite: true` as "not a composite" and falls through to the `canvasTokens:<raw>` lookup. It must not return `TOKEN_INVALID` early — a stray dot must not mask a valid canvas token.

### 12.3 Pairing service

`createPairingService(store)` is in `src/lib/pairingService.js` (pure, injectable). `src/lib/credentials.js` is the production adapter: it supplies the KVS-backed `store` and exports the `pairingService` singleton.

```js
store := { get(key), set(key, value, options), remove(key), query(prefix) → values[] }

recordPairing({ inviteToken, installId, inviteRecord, userAgent = null, now = Date.now() })   // installId required
  | { ok: true,  pairingId, isNew: true }                       // CAS success, cap passed
  | { ok: true,  pairingId, isNew: false }                      // existing pairing (CAS conflict)
  | { ok: false, code: 'BAD_REQUEST' | 'PAIRING_LIMIT' | 'INTERNAL', message }

getPairing(pairingId) → record | null
listPairingsForInvite(inviteTokenRef) → record[]
countPairingsForInvite(inviteTokenRef) → number    // from the index, includes revoked rows
```

- **CAS under a lock:** production wiring supplies `withLock` and `recordPairing` runs under `pairing:<inviteTokenRef>` (10 s lease, D106). Inside it: `set(pairings:<pairingId>, record, { keyPolicy: 'FAIL_IF_EXISTS' })` (success is a new pairing; an existing pairing has `lastSeenAt` touched and returns `isNew: false`). Counting and inserting under the same lock is what makes the cap hold at the boundary (RA-7); without a lock (unit tests injecting a bare store) the CAS still guards a single pairing.
- **Index, or nothing:** after a successful CAS the index row is written. If that write fails, the pairing is removed (`store.remove`) and the call returns `INTERNAL`, so a device can never exist without a row that lists and caps it (L-6).
- **Cap:** read from `pairingIndex:<inviteTokenRef>:*`, never from a stored counter. Revoked rows count (monotonic, D24).
- **TTL:** none. Pairing and index rows carry no KVS TTL; a pairing lives until revoked (D29). No `expiresAt` field is stored on a pairing.
- **Record:** `{ pairingId, inviteTokenRef, installId, userAgent, state: 'active', firstSeenAt, lastSeenAt }`. `state: 'revoked'` exists but no setter ships in this slice. A lock that cannot be taken → `RATE_LIMITED`; a store failure → `INTERNAL`.
- `pairingId = SHA-256(inviteToken ‖ installId)`; `installId` must be 32 lowercase hex (`BAD_REQUEST` otherwise), so a null pairing cannot be created (D113).

**Lock keys** (D106; value `{ token, expiresAt }`, TTL = lease): `canvasRecord:<key>`, `canvasName:<sha1>`, `pinMeta:<issue>`, `qaDecisions:<key>`, `qaDictionary:qaDictionary:words`, `qaEpicIndex:<epic>`, `pairing:<inviteRef>`, `binding:<bindingId>`, `canvasPreviewCacheLock`, `canvasFoldersLock`, `qaStyleGuidesLock`, `qaGlossaryIndexLock`, `qaCanvasConfig:<key>`, `extensionLoginCode:<code>`, `qaToggleFinding:<work item key>`. The lock names are distinct from the data keys they guard.

**Caches** (each carries `at`, checked on read — D108): `canvasPreviewCache` (60 min, `{ at, previews }` or `{ rebuild: true }`), `epicCanvasTotals:<account>` (10 min), `canvasSummary:<account>` (10 min), `dashboardMeterCache`, `jiraBaseUrlCache` (24 h), `dashboardCreateProjects:<account>:<configVersion>` (1 h). `uploadQuota:<identity>:<bucket>` is a fixed 60 s window keyed by the bucket.

### 12.4 Installer phases and states

`src/webtrigger/install.js`. A request is first routed by query parameters, then pairing is decided by the **presence** of the `installId` query parameter.

| Phase | Condition | Behaviour |
| --- | --- | --- |
| code | no valid `token` and no supplied malformed token | Bare URL → code-entry page (200): labelled **Guest code** input (focused, empty), **Connect** button, no auto-submit. `?code=…` → same page with a hidden prefilled form and **Connecting…**, auto-calling `exchangeGuestCode` immediately; on failure the form appears prefilled with the error. Success redirects with `?token=<inviteToken>&installId=<installId>` (preserving `mode=extension`). A **present** malformed `token` → not-found (404) with no reflection (C-1). |
| 1 | valid `token`, `installId` absent | Render a shell with a Loading… line, a `<noscript>` note (the page must run once to register this browser), and an inline script that reads/creates `localStorage['jiratack:installId:<appId>']` and redirects with it. A 5-second loop guard redirects with an empty id; phase 2 rejects that as not-found rather than pairing a null device. |
| 2 | valid `token`, `installId` present | Validate the value: `/^[a-f0-9]{32}$/`. **Anything else, including empty, is not-found.** |

States: `valid`, `pairing-limit`, `expired`, `revoked`, `not-found`.

- `valid` — invite exists, not expired, not revoked, and (`count < 10` **or** this pairing already exists). Renders the two-option page; the capacity line reads from the index.
- `pairing-limit` — `count >= 10` and this pairing is absent.
- `expired` — "Invites expire after 90 days." (the link TTL; every invite carries it).
- `revoked` — invite tombstoned.
- `not-found` — a supplied token that is malformed, or a bad `installId` (phase 2 validates it, and an empty value is not a device). A bare URL with neither token nor code is the code-entry page, not `not-found` (D126).

Other rules:

- Bookmarklet href and the extension's `__jiratackConfig.token` = `buildCompositeToken(inviteToken, installId)`; phase 2 never runs without a device id, so the result is always composite.
- **CSP:** the installer must not send a policy that blocks inline script. Phase 1 depends on it. The handler carries a comment saying so; a future CSP change must move the redirect to a served resource.
- An unexpected failure renders the handled 500 page (`failed()`: "JiraTack could not load this link", retry copy) and logs `[JiraTack] Installer page failed:`; the handler never rejects, so the platform cannot answer with a bare 500 (L-7).

---
