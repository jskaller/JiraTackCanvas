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
| `pin.canvasId` | string | Optional. The stable canvas key (seed ticket key or `c-xxxxxxxx`). Absent on tickets written before D42; those resolve by name through the registry. |
| `pin.url` | string | Required, non-empty. The URL **as captured** (`canonicalUrl`): absolute `http(s)`, fragment and deep-link params removed, query preserved and sorted. Identity is derived at read time (D23). |
| `pin.position` | string | Required, non-empty. `relX,relY` or `absX,absY` (SPEC §12.2). |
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

**Normalisation on write.** `normalizeMetadata()` returns `null` unless `pin.canvas`, `pin.url` and `pin.position` are all non-empty strings. `writeMetadata` rejects a `null` result with `VALIDATION_ERROR` and retries once on transport failure.

**Labels.**

- `jiratack` — every ticket the app creates. This is the query index.
- `jiratack-guest` — additionally on guest tickets. Additive, never exclusive.
- `jiratack-canvas-index` — the one master canvas-index ticket per config project (Phase 2 of the canvas-tickets plan). Never on bug tickets, so `labels = "jiratack"` searches never see it. Carries the centered brand pin (`jiratack-pin.png` attachment + `mediaSingle` layout `center` referencing the attachment's media-service UUID, resolved through the attachment content redirect); unbranded masters are healed on next ensure.

**Search alias.** `manifest.yml` declares `jira:entityProperty` for entity `issue`, `propertyKey: com.jiratack.metadata`, path `pin.canvas`, `searchAlias: jiratackCanvas`. Indexing applies from deployment forward; older tickets may not be indexed, so in-memory filtering is the primary path.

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
  "archivedCanvases": [],
  "deletedCanvases": [],
  "canvasTicketProject": "",
  "qaPackEnabled": false,
  "configVersion": "sha256hex",
  "updatedAt": 1234567890,
  "schemaVersion": 1
}
```

- `viewPermissionMode`: `"per_user_projects"` (default) | `"open"` (D9).
- `canvasTicketProject`: admin-chosen host project key for canvas tickets (canvas-tickets plan). Empty means canvas tickets are not created. Saving verifies Jira create metadata, then creates or verifies the branded master before writing the setting; uppercase-normalised on write.
- `qaPackEnabled` (D51): whether the QA pack is available to this installation. It stands in for the App Editions check until editions exist; it is **not** part of `configVersion`, so toggling it does not invalidate client config caches.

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

- Storage: KVS `canvasTokens:<token>`, written with `{ ttl: { value: 30, unit: 'DAYS' } }` for canvas tokens and `{ ttl: { value: 72, unit: 'HOURS' } }` for new guest invites. Grandfathered invites keep their original expiry.

- **Canvas record:**

```json
{
  "canvasName": "string, 1..255 chars",
  "userId": "Atlassian accountId of issuing user",
  "installationId": "string",
  "scope": "create | view",
  "isAdmin": true,
  "permittedProjectsJson": "[\"MM\",\"QA\"] or \"*\"",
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
  "permittedCanvases": ["Q3 Marketing"],
  "permittedProjectsJson": "[\"MM\"]",
  "installationId": "string",
  "issuedAt": 1234567890000,
  "expiresAt": 1234567890000,
  "revoked": false
}
```

Guest records have no `canvasName` and no `userId`. `listCanvasTokens` returns those fields as `undefined` for them.

**Guest code index (Flow 2/4, D46).** `guestCodeHashes:<sha256(code)>` → `{ inviteToken, installationId, expiresAt }`, 90-day TTL. Only the hash is stored — the typed code never appears in the store. The invite record carries `codeHash` so revocation can delete the index row; a stale row is still refused because every exchange re-reads the invitation.

`permittedProjects` is serialised as a JSON **string** in the record and parsed back at exchange time. Parsing failure yields `[]`, never `"*"`.

### 2.2 Session JWT

- Algorithm: **HS256**, `jsonwebtoken`.

- Secret: 256-bit hex under KVS key `sessionSigningSecret`, created on first use with `keyPolicy: 'FAIL_IF_EXISTS'` so concurrent cold starts cannot orphan each other's tokens. (The older `must_be_missing` option is unsupported and was silently ignored.) Stored as a plain value, not `kvs.setSecret`; migration is tracked in the security review. Never rotated in v1.

- Claims:

```json
{
  "iss": "jiratack",
  "sub": "issuing accountId (for guests: the issuer's)",
  "aud": "installationId",
  "canvasId": "canvasName, when canvas-bound",
  "canvasName": "canvasName, when canvas-bound",
  "scope": "create | view | guest_create",
  "permittedProjects": ["MM", "QA"] | "*",
  "permittedCanvases": ["Q3 Marketing"],
  "issuer": "accountId",
  "guestId": "16 hex characters, derived from the invite token",
  "isAdmin": true,
  "iat": 1234567890,
  "exp": 1234596690
}
```

`permittedCanvases`, `issuer` and `guestId` appear only on guest tokens. `canvasId`/`canvasName` are absent for personal and guest tokens. `guestId` is stable for the life of the invitation, so an extension session and a bookmarklet session for the same guest meter as one identity.

**`isAdmin` (D21).** Resolved at issuance from resolver context (`userAccess.isAdmin`, falling back to `mypermissions?permissions=ADMINISTER`), persisted in the record and copied into every session JWT. Guests are always `false`. A missing claim is treated as `false`, so tokens minted before D21 cannot perform admin-only actions until re-issued.

**`universal` is not a scope.** It survives in some allowlists and SDK checks but no generator mints it. Treat it as vestigial.

**Validation.** Verify signature and `exp > now`, then compare `claims.aud` with the current installation ARI (falling back to `req.context.installContext`/`installationId`); a mismatch is `TOKEN_INVALID`. Reject missing/malformed headers, expired signatures (`TOKEN_EXPIRED`), and disallowed scopes (`INSUFFICIENT_SCOPE`).

**Expiry comparison.** Token records store `expiresAt` in epoch **milliseconds** and are compared with `Date.now()`. The JWT `exp` is epoch **seconds**.

### 2.3 Personal (user) token

```json
{
  "userId": "Atlassian accountId",
  "installationId": "string",
  "scope": "create | view",
  "isAdmin": true,
  "permittedProjectsJson": "[\"MM\",\"QA\"] or \"*\"",
  "issuedAt": 1234567890000,
  "expiresAt": 1234567890000,
  "revoked": false
}
```

- Stored under `userTokens:<token>`, TTL 90 days.

- Not bound to a canvas. The exchanged JWT has no `canvasId`; the bookmarklet uses `canvasId: "universal"` to trigger launcher mode.

- `scope` is `view` when `userAccess.hasAccess === false`, otherwise `create`. A user token is **not** refused for a missing seat.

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
Guest:    … + { issuer, guestId, permittedCanvases, pairingId,
                guestName, guestEmail, issuerName, issuerEmail }
```

`payload.canvasToken` carries one of: a personal token, a guest invite (bare, legacy), a composite guest token (`inviteToken.installId`), or a canvas token. Lookup order: `userTokens:<raw>`, then the invite branch (parse composite → invite lookup → pairing), then `canvasTokens:<raw>`.

- **Composite token** — `inviteToken.installId`, where installId is 32 lowercase hex. Empty installId emits the bare invite (no trailing dot). A composite with a malformed suffix falls through to the canvas-token branch. No SDK change: the field name and shape are unchanged.
- **Pairing** — resolved or created per `(inviteToken, installId)` with a CAS insert; capped at 10 per invite, counted from `pairingIndex:<inviteTokenRef>:*` (includes revoked rows). Exceeding it returns `PAIRING_LIMIT`.
- The session JWT carries `pairingId` and loses `credentialId`/`bindingId`; `bindingId` is per ticket, derived at creation.
- A guest invite presented as a plain canvas token in the non-invite branch is refused: invites must pair.

- Personal token → `scope: "create" | "view"`, `canvasId: null`, `canvasName: null`.
- Guest token → `scope: "guest_create"`, `isAdmin: false`, plus `issuer` and `permittedCanvases`.
- Canvas token → its recorded `scope`, `canvasId`/`canvasName`.

The **session JWT** carries `qaAvailable`, minted from the installation's `qaPackEnabled` at
issuance, and always `false` for a guest. It is the claim every QA write re-checks (§3.13–3.15);
the `qaAvailable` field in the response only decides whether the client renders the panel. The
two are minted together — a body flag without the claim leaves the panel visible while every
save is refused with `UPGRADE_REQUIRED`.

`expiresAt` is returned in milliseconds. `displayName` is the issuing user's display name, resolved with `asApp()` and cached in-process. `accountId` is the authenticated or sponsoring user's account id; the client uses it to default the assignee to the current user when the previous ticket had none (D36). For a guest session it is the sponsor (`issuer`).

- **Side effect (D47):** a successful exchange writes `meterActive:<user|guest>:<id>` (`{ kind, id, lastSeenAt }`, one-hour TTL) and a failure writes nothing. It is the usage meter's only input — see §4.2.

Errors: `BAD_REQUEST` (no token), `TOKEN_INVALID`, `TOKEN_EXPIRED`.

### 3.1b `exchangeLoginCode`

Flow 1 (D46): the dashboard mints a one-time code in a Jira tab and the extension trades it for the credential it stores.

```text
Request:  { action: "exchangeLoginCode", payload: { code: string } }
Auth:     none — the code is the credential
Success:  { token, accountId, isAdmin, permittedProjects, permittedCanvases,
            displayName, expiresAt, apiUrl, sdkUrl, currentSdkVersion,
            jiraBaseUrl, installUrl, configVersion, qaAvailable }
```

- `code` is 32 random bytes as 64 lowercase hex characters. Anything else → `TOKEN_INVALID` without a store read.
- The record is `extensionLoginCodes:<code>` → `{ accountId, installationId, isAdmin, permittedProjectsJson, issuedAt, expiresAt }`, written by `createExtensionLogin` (§4.7b) with a 10-minute KVS TTL and a 120-second `expiresAt`.
- **Single use:** the record is deleted before the token is minted. A second exchange → `TOKEN_INVALID`; an expired record → `TOKEN_EXPIRED`.
- The returned `token` is an ordinary personal token: `userTokens:<token>` with `scope: "create"`, `permittedCanvasesJson: "\"all\""`, `issuedVia: "extension_login"`, TTL 90 days. Nothing downstream distinguishes it from a token minted by `generateUserToken`, so the SDK exchange path is unchanged.
- `isAdmin` and the permitted projects are copied from the code record, which the resolver filled from the real Jira context — never from the client.

Errors: `TOKEN_INVALID`, `TOKEN_EXPIRED`, `INTERNAL`.

### 3.1c `exchangeGuestCode`

Flow 2/4 (D46): the sponsor's short typed code becomes the guest credential.

```text
Request:  { action: "exchangeGuestCode", payload: { code: string, installId?: string } }
Auth:     none — the code is the credential
Success:  { token, installId, scope: "guest_create", guestName, guestEmail,
            issuer, issuerName, issuerEmail, permittedCanvases, expiresAt,
            apiUrl, sdkUrl, installUrl, sdkVersion, currentSdkVersion,
            canvasId: "guest", canvasName: "Guest canvases" }
```

- `code` is normalised first (`JT-4F9K-2XQ7`, `jt4f9k2xq7` and `4F9K2XQ7` are the same code), then hashed. Malformed or unknown → `TOKEN_INVALID`.
- `installId` is 32 lowercase hex or omitted (legacy/bare invite). The device is paired exactly as in §3.1, so the 10-device cap and revocation semantics are shared.
- **`token` is the composite invite token** (`inviteToken.installId`). Everything downstream — session claims, pairing, revocation, the SDK exchange — is unchanged; the short code is only the way in.
- The invitation is re-read on every exchange, so revoke and pause take effect immediately even while the index row survives.
- Failed lookups increment one bounded per-installation hourly counter; above 1,000 the exchange refuses for the rest of the hour.

Errors: `TOKEN_INVALID`, `TOKEN_EXPIRED`, `PAIRING_LIMIT`, `INTERNAL`.

`permittedProjects` is returned for display only. The client must not treat it as an access check; the server filters results before returning them.

### 3.2 `getPinsForCanvasAndUrl`

```text
Request:  { action: "getPinsForCanvasAndUrl", payload: { canvasId, url, all?: boolean } }
Auth:     Bearer, scope create | view | guest_create
Success:  { pins: [PinRecord], canvasKey, canvasName, canvasHasThumbnail, seedProject, configVersion, truncated }
```

`canvasId` may be the stable key or the label; `resolveCanvas` decides (see §4.8e). The
response always includes `canvasKey` and the record's **current** label in `canvasName`, so a
client that sent a key still displays the name after a rename. `seedProject` is the canvas's
home Jira project for the pin form's project default (D62): the seed ticket's project for
created canvases, null for generated keys and unresolvable canvases.

Behaviour (read model; Jira search is the repair path, not the read path):

1. Normalise `url` per §6.1; resolve the canvas per §4.8e. Without a canvas key there is no index bucket: keep the legacy full scan (step 5) for those rare unresolvable canvases.

2. Read the read-model entries: the url bucket for `(canonicalUrl(url), canvasKey)` and the canvas entry for the key. A complete url bucket (pair read) or a complete canvas entry (`all: true`) serves from the index: empty means zero Jira calls; otherwise one `key in (...)` search per 100 keys.

3. No usable entry: repair once from Jira (the full scan of step 5) and heal the index — unless the per-installation hourly repair budget (20) is spent, in which case serve nothing with `truncated: true`. A `complete` flag is only set when the scan saw everything: a truncated scan heals keys but never completes.

4. Fetched issues go through the same per-issue checks as the scan (steps 5–7 below applied per key).

5. Full scan (repair and legacy path only): `labels = "jiratack"` with `properties: ["com.jiratack.metadata"]`, pages of 100, scanning up to 2,000 issues (§7.1).

6. Skip issues without metadata; skip a canvas mismatch (a ticket matches when its `pin.canvasId` equals the resolved key, or its `pin.canvas` is one of the record's names); unless `all` is true, skip URL mismatch after normalisation.

7. Skip any issue whose status is literally named `Removed` (case-insensitive); those never reach the client, whatever the rule says (D38).

8. Filter by `permittedProjects`; guests are additionally confined to `permittedCanvases` (`canAccessCanvas` returns `INSUFFICIENT_SCOPE` before anything is read).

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
    screenshotUploadId, attachmentUploadIds, consoleLog, issueTypeId, projectKey,
    priorityId, assigneeAccountId, parentKey,
    textChange?               // { original, suggested } from a selection suggestion
  }
}
Auth:     Bearer, scope create | guest_create
Success:  { key, id, configVersion, warning?, deduplicated?: true }
```

Server behaviour:

1. Require non-empty `canvasId`, `url`, `pinPosition`, `summary`, `issueTypeId`, `projectKey` → else `BAD_REQUEST`.

2. **Guest branch** (`scope === "guest_create"`):
   - Resolve identity from the signed `pairingId` claim → pairing → invitation. A missing/revoked pairing, or an invitation that is `inactive`/`revoked`, → `INSUFFICIENT_SCOPE`. Identity is never read from the payload (D29).
   - Invitations minted before named issuance (no `guestName`/`guestEmail`) → `VALIDATION_ERROR` ("ask for a new link").
   - `canAccessCanvas(claims, canvasId)` → else `INSUFFICIENT_SCOPE`.
   - `assigneeAccountId` required, and must be a licensed JiraTack user (`jiratack_licensed_users:<accountId>`) → else `VALIDATION_ERROR`.

3. `canAccessProject(claims.permittedProjects, projectKey)` → else `INSUFFICIENT_SCOPE`.

4. **Idempotent capture.** Before calling Jira, the action hashes
   `(canvas, canonical url, lower-cased summary, textChange, selector or pinPosition)`
   and reads `pinDedupe:<hash>` in KVS. A record younger than 30 minutes answers
   `{ ok: true, data: { key, id, configVersion, deduplicated: true, warnings: [] } }`
   without creating anything; the client says *Already on KEY — no second ticket was
   filed* and does not add a second pin for that key. A successful create writes
   the record immediately after Jira accepts, before metadata and attachments.
   Change the summary or the element to file a second ticket deliberately.
   Both the created and the deduplicated path refresh the read-model index
   (`rm:url:*`, `rm:canvas:*`) for the ticket's key.

3b. When `textChange` is present it must be an object with non-empty `original` and `suggested` strings, each ≤ 2,000 chars → else `VALIDATION_ERROR`. It is normalised and stored in the property; the client also includes the pair in the description body (§8.4).

4. Project config `enabled === false` → `PROJECT_DISABLED`.

5. Normalise the URL; reject anything not `http(s)` after normalisation → `VALIDATION_ERROR`.

6. Assemble `fields`:

   - `summary` = `[JiraTack]` + client summary, prefix enforced idempotently.
   - `description` = human-readable ADF built server-side (§8.4).
   - `issuetype` = `{ id: issueTypeId }`.
   - `project` = `{ key: projectKey }`.
   - `labels` = `["jiratack"]`, plus `"jiratack-guest"` for guests.
   - `reporter` = `{ accountId: claims.sub }` — **non-guests only**, never from client.
   - `priority`, `assignee`, `parent` when supplied.
   - **Canvas field pre-fills (D41)** when the canvas has any: a row with a `fieldId` is added as `fields[fieldId] = value` **only** when that field is on this ticket's Create screen (see step 6b); every other row is appended to the description as `Field: value` (bare URLs get a link mark). No pre-filled value is ever dropped silently.
   - **No other custom-field entries.** Canvas, URL, position and selector go into the property, not into fields.

6b. **Create-screen check (D41).** When the canvas has pre-fills, `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes/{issueTypeId}` (as the app; paginated with `startAt`) yields the field IDs on that Create screen. If the call fails, nothing is written and everything falls back to the description; the success envelope then carries `warnings: ["prefill-unverified"]`. A pre-filled field that could not be written adds `"prefill-field-fallback"`. Managed fields (`summary`, `description`, `labels`, `issuetype`, `project`, `reporter`, `assignee`, `priority`, `parent`, `status`, …) are never writable this way.

7. `POST /rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true`.

8. Write the property: `PUT /rest/api/3/issue/{key}/properties/com.jiratack.metadata` with `{ guest?, pin, version: 1 }`, retry once. On persistent failure the call still succeeds with `warning: "metadata-not-stored"` — the ticket exists but is invisible to every JiraTack surface, so the SDK must say so.

9. If `screenshotUploadId` or any `attachmentUploadIds[]`: assemble chunks via `readScreenshotUpload`, attach via `/rest/api/3/issue/{key}/attachments` with `X-Atlassian-Token: no-check`, then delete each upload. The screenshot and every file attach **concurrently** (D67); each is isolated, so one failure costs neither the ticket nor the others. A sent screenshot the server cannot assemble or Jira refuses to store is a recorded reason (D61): the success envelope carries `warning: "screenshot-not-attached"` (and the toast says the ticket was created but its screenshot was lost), never just a log line. `screenshotExpected: true` (the capture existed but its chunked upload failed client-side) triggers the same warning with no id to assemble. Missing/expired non-screenshot file upload → log, proceed. Per-file failure → log, increment `failedAttachments`, proceed. The ticket is never blocked on an attachment, and the metadata write is never rolled back. `warning: "attachment-failed"` appears in the success envelope when any file failed.

10. Jira 400/422 → `VALIDATION_ERROR` with `details: { status, errorMessages, errors }`. Jira 429 → `RATE_LIMITED` with `details: { retryAfterSec? }` (Retry-After capped at 300 s, absent when Jira sent none): the reviewer waits and retries, the draft is kept by the client, nothing was created. Other non-2xx → `INTERNAL`. There is no field-dropping retry: no JiraTack-created field exists to drop.

### 3.3b `beginScreenshotUpload` / `uploadScreenshotChunk` (D20)

```text
beginScreenshotUpload  → { uploadId, chunkSize }
  payload: { mimeType, size, filename? }              // any type/subtype; size = base64 length
uploadScreenshotChunk  → { received: index }
  payload: { uploadId, index, data: string }          // data ≤ chunkSize base64 chars
attachmentLimits       → { enabled, uploadLimit }     // Jira's own ceiling, in bytes
```

- Despite the historical name, this pipeline carries **any** file: screenshots and ticket attachments share it. `mimeType` must match `type/subtype`; there is no client-side allowlist — Jira decides what it accepts.

- `filename` is sanitised by `src/shared/filename.js` (no CR/LF, no quotes, no path separators, ≤120 chars) because it is interpolated into a multipart `Content-Disposition` header.

- `CHUNK_SIZE` = 200 KiB of base64 characters (`200 * 1024`); `MAX_CHUNKS` = 72; so `size` must be an integer with `0 < size ≤ 14,745,600` (≈10 MB binary). This is a transport ceiling, not a product limit: `attachmentLimits` reports Jira's configured `uploadLimit`, and the client refuses oversized files before uploading.

- `uploadId` is 32 hex chars, bound to `claims.sub`.

- Manifest and chunks live at `screenshot:<uploadId>` and `screenshot:<uploadId>:NNN` with a 15-minute TTL, deleted after attachment.

- Another session's upload reports `NOT_FOUND`, not `FORBIDDEN`; existence is not disclosed.

- Errors: `BAD_REQUEST` (invalid id/index), `VALIDATION_ERROR` (chunk empty or oversized), `NOT_FOUND` (missing, expired, or wrong owner).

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
2. `permittedProjects` must include the issue's project, and `canAccessCanvas` must allow `com.jiratack.metadata.pin.canvas` → else `INSUFFICIENT_SCOPE`.
3. A guest `assigneeAccountId` must hold a JiraTack license → else `VALIDATION_ERROR`.
4. `descriptionText`, when present, must be a string → else `BAD_REQUEST`.

Behaviour:

- `statusId` → `POST /rest/api/3/issue/{key}/transitions` with `{ transition: { id } }`.
- `priorityId`, `assigneeAccountId`, `summary`, `descriptionText` → one `PUT /rest/api/3/issue/{key}`.
  - `priority: { id }` | `null`.
  - `assignee: { accountId }` | `null`.
  - `summary` re-adds `[JiraTack]`; empty or >215 chars → `VALIDATION_ERROR`.
  - `description` replaces **only the user body**. The server splits the existing ADF, keeps the header, console block, and page footer verbatim, and re-merges (`splitDescription` / `mergeDescription`). A description without the `[JiraTack…]` header → `VALIDATION_ERROR` ("This description is missing the JiraTack header. Edit it in Jira instead.").
- Transition applies before the field PUT. Jira 400 → `VALIDATION_ERROR`. Jira 429 on either call → `RATE_LIMITED` with `details: { retryAfterSec? }`: the reviewer waits; nothing was applied.

### 3.5b `updatePinPosition` (D33)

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
Auth:     Bearer, scope create | universal | guest_create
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
5. Metadata write failure is the only failure of the move (`INTERNAL`/`VALIDATION_ERROR` from `writeMetadata`, or `RATE_LIMITED` with `details: { retryAfterSec? }` on a 429); the client reverts the pin.

6. The client calls this action **only after explicit confirmation**. Cancel, `Esc` or closing the overlay reverts locally and never reaches the trigger, so an unconfirmed move has no wire representation. There is no timeout.

### 3.6 `searchUsers`

```text
Request:  { action: "searchUsers", payload: { projectKey, query } }
Auth:     Bearer, scope create | guest_create
Success:  { users: [{ accountId, displayName, avatarUrl }] }
```

Proxies `GET /rest/api/3/user/assignable/search?project={projectKey}&query={query}&maxResults=N`. Handles both a plain array and `{ values: [] }`.

- Non-guest `maxResults=10`.
- Guest `maxResults=50`, then filtered to `jiratack_licensed_users` via one batched read (`findLicensedUsers`), because guests may only assign to licensed users.
- Jira 404 → `NOT_FOUND`.

### 3.7 `getIssueTypes`

```text
Request:  { action: "getIssueTypes", payload: { projectKey } }
Auth:     Bearer, scope create | guest_create
Success:  { issueTypes: [{ id, name, subtask }] }
```

`projectKey` is uppercased and trimmed. Proxies `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes`; accepts `{ issueTypes: [] }` or `{ values: [] }`. `id` is returned as a string. Jira 404 → `NOT_FOUND`.

### 3.8 `listCanvasesForUser`

```text
Request:  { action: "listCanvasesForUser", payload: {} }
Auth:     Bearer, scope create | view          // guests are NOT allowed
Success:  { canvases: [{ canvasName, canvasKey, seedKey, urlCount, urls: [string] }] }
`seedKey` is the canvas's Jira seed ticket key read from the KVS record (null when the record key is not a Jira key). Display only; the pin scan is unchanged.
```

Scans `labels = "jiratack"` with properties (pages of 100, up to 2,000) and groups by the stable canvas key: `pin.canvasId`, else the `canvasName:` index, else a record matched by name, else the label. Entries whose label matches are merged (a keyed entry wins), so one canvas is never listed twice, and the CURRENT record name is returned. Returns canvases that:

- overlap `permittedProjects` (a canvas with no project keys is allowed through),
- and are neither archived nor deleted.

Used by the personal bookmarklet's launcher. The registry it groups against is read from
`canvasRegistryCache` (a stamped, preview-free snapshot); a miss or a changed
`canvasRegistryStamp` rebuilds it once from `loadCanvasRecords` + `loadCanvasNameIndex`.
Guests get their canvas list from the JWT instead.

### 3.9 `createCanvas` — admin only (D21)

```text
Request:  { action: "createCanvas", payload: {
  canvasName, targetUrl?, projectKey?, issueTypeId?,
  prefillFields?             // D41: [{ fieldId, fieldName?, value }]
} }
Auth:     Bearer, scope create, AND claims.isAdmin === true
Success:  { canvasName, canvasKey, key, id, projectKey }   // key = seed ticket key = canvas key (D42)
```

- **Scope alone is insufficient.** `requireAdminClaims` runs before any business logic → 403 `INSUFFICIENT_SCOPE`.
- A guest token never reaches this action (its scope is not allowlisted), and guest claims are always `isAdmin: false`.
- The seed ticket is `summary: "Canvas created"`, description built with body text `JiraTack canvas created: <name>`, label `jiratack`, and metadata `{ pin: { canvas, url, position: "0,0", selector: null }, version: 1 }`. After the metadata write the seed is transitioned toward Done (best-effort; a missing transition or a refused write keeps the create status and never fails creation, D59).
- On the first captured page image, the seed ticket also gets the `jiratack-canvas-preview.png` attachment and a centered inline image in its description (best-effort; the record thumbnail remains the source of truth for cards). A repeat finds the attachment by filename and only repairs a missing inline reference.
- `url` = canonical `targetUrl` if it is `http(s)`, else `https://example.com`.
- Project is `payload.projectKey`, else the installation's `canvasTicketProject` when the caller may use it (always for user-identity calls, where Jira enforces access natively; claim-scoped otherwise), else the first enabled configured project the caller may use, else the first permitted project; none → `BAD_REQUEST`.
- Issue type is `payload.issueTypeId`, else the project config default, else the first non-subtask type; none → `BAD_REQUEST`.
- A canvas **registry record** is created from the seed ticket key (`canvas:<key>`, `canvasName:<normalised>`). The seed ticket key is the canvas key (D42).
- **Field pre-fills (D41)** are validated with `normalizePrefillFields` (≤ 10 rows; value ≤ 2,000 chars; `fieldId` must not be a managed field; legacy `{ label, value, mode }` rows are accepted) → else `BAD_REQUEST`. They are stored in KVS under `canvasAux:<sha256(canvasKey).slice(0,32)>` as `{ version: 2, projectKey, prefillFields }`; an empty list deletes the key, so a recreated canvas never inherits stale values. Storage failure → `INTERNAL`.
- Seed ticket created but metadata write failed → `INTERNAL` (the canvas would be invisible, so it is reported as a failure).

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
Auth:     Bearer, scope create | view | universal (guests excluded)
Success:  { ok: true, data: { colours: string[], fonts: string[] } }
```

Reads the canvas record's `styleGuide`. A canvas with no guide answers with empty arrays,
not an error, so the caller can fall back to the page's own `:root` tokens. Missing
`canvasId` → `BAD_REQUEST`; a guest without the canvas in `permittedCanvases` →
`INSUFFICIENT_SCOPE`.

### 3.12 `qaGetDecisions` / `qaSaveDecisions` (Q7)

```text
Request (get):  { action: "qaGetDecisions",  payload: { canvasId, pageUrl, tool } }
Request (save): { action: "qaSaveDecisions", payload: { canvasId, pageUrl, tool,
                                                        decisions, suppressedRules } }
Auth:           Bearer, scope create | view | universal (guests excluded)
Gate:           claims.qaAvailable must be true → else UPGRADE_REQUIRED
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

### 3.13 `qaGetIgnore` / `qaSetIgnore` (Q17)

```text
Request (get): { action: "qaGetIgnore", payload: { canvasId } }
Request (set): { action: "qaSetIgnore", payload: { canvasId, term, action?: "add" | "remove" } }
Auth:          Bearer, scope create | view | universal (guests excluded)
Gate:          claims.qaAvailable must be true → else UPGRADE_REQUIRED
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

```text
Request:  { action: "qaRaise", payload: {
              canvasId, canvasName?, pageUrl, projectKey?,
              cycleAt, reviewerName, pinPosition,
              work: [{ workRef, tool, toolName, label, status, raised, accepted,
                       findings: [finding], updateKey? }] } }
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              epic: { key, url, created } | null,
              container: { mode, epicKey, projectKey, roundId },
              tasks: [{ workRef, tool, label, key, url, created, updated, emptied, skipped }],
              failed: [{ tool, label, status, detail }],
              degraded: boolean,
              cycleId } }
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
- `projectKey` is authorised two ways. A key in the session's `permittedProjects` snapshot is
  allowed immediately. Otherwise the action asks Jira whether this **account** may create issues
  in that project (`POST /rest/api/3/permissions/check` with `accountId` and `CREATE_ISSUES`). If
  that check is unavailable, a `create`/`universal` token still proceeds — createmeta has to
  resolve, and a licensed user holding a canvas token is not anonymous — while a `view` token is
  refused. The snapshot is a fast path, not the authority: a Jira space created after the browser
  connected is not in it.
- Findings are capped at 100 per work item; more than 30 work items in one raise is rejected.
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
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              epic: { key, url } | null,
              container: { mode, epicKey, projectKey, assigneeId, roundId, startedAt } | null,
              language: "auto" | "en" | "es",
              tickets: [{ key, url, tool, label, roundId, updatedAt }],
              earlier: [ same shape ],
              work: [{ tool, key, findings: [findingKey], updatedAt }] } }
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
- Backed by `qaEpic:<sha(canvasKey):12>` (the container),
  `qaWork:<sha(canvasKey):12>:<sha(page):16>:<ticketKey>` (the page listing) and
  `qaWorkItem:<sha(canvasKey):12>:<sha(roundId):12>:<sha(page):16>:<tool>` (the work item's
  identity and finding set). One record per ticket and one per work item, so concurrent raises
  cannot overwrite each other's map.
- A canvas the caller cannot access → `INSUFFICIENT_SCOPE`; a missing `canvasId`/`pageUrl` →
  `BAD_REQUEST`.

### 3.16 `qaContainer` (Q1)

```text
Request:  { action: "qaContainer", payload: {
              canvasId, op: "bind" | "list", mode?: "epic" | "project",
              action?: "create" | "join", projectKey?, epicKey?,
              assigneeId?, assigneeName?, canvasName?, reviewerName? } }
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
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
- `op: "list"` returns up to 20 open epics in the project
  (`project = X AND issuetype = Epic AND statusCategory != Done`, newest first) so joining is a
  choice rather than a key to recall. Completed epics are not a place to file new work; the panel
  filters on `statusCategory` as well, so a stale query cannot offer one.
- Binding a **different** container starts a new round: `roundId` is derived from the container
  (`epic:ET-1` or `project:ET`). No ticket is written, moved, commented on or deleted — work item
  records are scoped to the round, so they stop matching, and the panel files new tickets.

### 3.17 `qaToggleFinding` (Q1)

```text
Request:  { action: "qaToggleFinding", payload: {
              canvasId, pageUrl, roundId?, tool, toolName, label?,
              finding: { key, message, target?, fix?, placement?, evidence? },
              onTicket: boolean, skippedWords?: [string], cycleAt?, reviewerName? } }
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              key: string | null, action: "created" | "updated" | "emptied" | "unchanged" | "none",
              count: number, warning?: string | null } }
```

- One click, one finding. `onTicket: true` adds it to the work item's ticket; `false` removes it.
  The server applies **add/remove to its stored set**, so clicks commute and two reviewers cannot
  overwrite each other's view of the set.
- The work item is keyed by (canvas, round, page, tool). A click with a `roundId` that is not the
  canvas's current round → `CONTAINER_MISMATCH`; no container → `NO_CONTAINER`. A stale tab
  therefore cannot update a ticket from a replaced round.
- Before creating, the page listing is checked for a ticket already filed by this round for the
  same tool; if one exists it is adopted and updated. A missing identity record therefore cannot
  produce a second ticket.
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
  field, 700 chars of evidence) so the record always fits.
- A storage failure after a successful write returns `ok` with a `warning`, rather than pretending
  the link was kept.

### 3.18 `qaDictionary` (D52) — Custom Terms

```text
Request:  { action: "qaDictionary", payload: {
              op: "get" | "add" | "remove" | "import" | "setEnabled",
              canvasId?, word?, definition?, csv?, dryRun?, enabled? } }
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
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
- Guests never reach it; a missing `canvasId` on `setEnabled` → `BAD_REQUEST`.

### 3.19 `qaWordPacks` (D52) — sector packs

```text
Request:  { action: "qaWordPacks", payload: {
              op: "list" | "words" | "set", canvasId?, id?, packs?: [string] } }
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
Success:  { ok: true, data: {
              packs: [{ id, name, sector, description, language, version,
                        licence, sample, custom, wordCount, enabled }] } }
          { ok: true, data: { id, name, version, words: [string] } }
          { ok: true, data: { packs: [string] } }
```

- **Pack data is installation-wide, enabled per canvas.** `op: "list"` reports the catalogue with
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


### 3.20 `qaLangPack` (D52) — uploaded language packs

```text
Request:  { action: "qaLangPack", payload: { op: "list" | "get", id? } }
Auth:     Bearer, scope create | view | universal (guests excluded)
Gate:     claims.qaAvailable must be true → else UPGRADE_REQUIRED
Success:  { ok: true, data: { languages: [{ id, name, version, bundled, bytes? }] } }
          { ok: true, data: { id, name, version, aff, dic } }
```

- Baseline packs (`en`, `es`) are **bundled with the engine** and are listed for completeness; only
  uploaded packs are served here, and only when a canvas selects one.
- Packs are installation-wide (like Custom Terms), uploaded by a **Jira admin** from QA settings,
  and stored **chunked** because a dictionary exceeds one KVS value. The manifest carries chunk
  counts, byte sizes, a SHA-256 and the uploader.
- **Uploads are chunked calls**: `beginCanvasQaLanguage` (with the language `code`, e.g. `fr`) →
  `uploadCanvasQaLanguageChunk` (≤ 200k characters each) → `finishCanvasQaLanguage`, which
  publishes. The pack's id **is** the code, so a page with `lang="fr"` uses it with no canvas
  configuration; one pack per code (remove first to replace). The **browser parses the pair**
  with the same nspell build the checker uses before the first chunk is sent; the server then
  checks structure from the first chunk of each file (`SET`, a declared word count) and never
  reassembles the dictionary. Reading ~25 chunks and parsing 2.5 MB inside one resolver call
  exceeded the 25 s function limit; finishing now costs four KVS reads. `uploadCanvasQaLanguage`
  remains for small pairs and tests.
- **Hard limits**: `.aff` ≤ 2 MB, `.dic` ≤ 6 MB, pair ≤ 6 MB, 20 packs per installation. Over the
  limit is refused, not warned.
- Validation is structural and real: the `.aff` must declare `SET`, the `.dic` must declare at least
  one word, and the pair must parse with nspell and recognise its own first word. nspell parses
  nonsense into an empty dictionary without throwing, so "it did not throw" is not validation.
  With a known `code`, the pair must also know at least 40% of a dozen **everyday words** for that
  language (`fr`: `que`, `les`, `des`, `une`, `est`, `pour`…; the list is in
  `src/lib/languageValidate.js`), so a German dictionary uploaded as French — or a truncated one —
  is refused at upload with how many common words it knew. Codes with no list fall back to the
  structural checks.
- **Encoding.** The browser reads the uploaded files as bytes, decodes both with the encoding the
  `.aff` declares (`SET ISO8859-1`, `SET windows-1252`, …) and rewrites the header to `SET UTF-8`
  before storing, because the stored text is Unicode. Reading an ISO-8859-1 pack as UTF-8 corrupts
  every accented word, and the result is indistinguishable from a bad dictionary at check time.
- Deleting a pack is refused while any canvas selects it (`N canvases use this language`).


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
Payload: { canvasName: string, scope: "create" | "view" }
```

1. **Validation:** `canvasName` 1–255 chars; `scope` must be `create` or `view` → else `BAD_REQUEST`.

2. **Seat check:** `scope === "create"` and `userAccess.hasAccess === false` → `LICENSE_INACTIVE`. `view` is not seat-checked.

3. **`computePermittedProjects(mode, canvasName)`:**
   - `mode === "open"` → `"*"`.
   - Else `GET /rest/api/3/project/search?action=browse&maxResults=100` as the user; `projects.length >= 100` → `"*"`, else the key array.
   - With a canvas name and a non-`*` list: search `labels = "jiratack"` (100 max), collect the project keys of that canvas's tickets, intersect. Non-empty canvas and empty intersection → `NO_CANVAS_ACCESS`. An empty canvas issues the token; the viewer sees an empty overlay.
   - With no canvas name (personal and guest tokens) the intersection step is skipped.

4. **Mint:** 64-hex token, record per §2.1 including `isAdmin`, TTL 30 days, plus a signed JWT so the caller can skip an exchange round-trip. Returns `apiUrl` and `sdkUrl` resolved independently (D10) and `sdkVersion` (D13). `canvasId` remains the label for older clients; `canvasKey` is the stable id (`null` when the canvas has no record yet).

### 4.2 `dashboardAggregate`

```text
dashboardAggregate(context) → { ok, data: {
  canvases: [CanvasSummary], configVersion, hasAccess, isAdmin, jiraBaseUrl,
  masterTicket: { key, project } | null, ticketProject: string | null,
  ticketProjects: [string], createProjects: [string],
  store: { chrome, firefox },
  meter: { users, guests, total, windowMinutes, unavailable }
} }
CanvasSummary: { canvasName, ticketCount, openCount, urlCount,
                 urls: [{ url, ticketCount }], lastUpdated,
                 projectKeys: [string],
                 participants: [{ accountId, displayName, avatarUrl }],
                 archived: boolean,
                 seedKey: string | null, seedProject: string | null }
```
`seedKey`/`seedProject` and `masterTicket`/`ticketProjects` are read from KVS only (Phase 5, D58): the record key is the seed ticket for created canvases, and the `canvasMasterTicket:<project>` guard row names the index ticket. A missing guard or a non-Jira record key yields nulls — display only, never a list failure.
`createProjects` (D60) lists the New-canvas project options: the canvas-ticket project first, then every project the admin can create in (live `project/search?action=create`), merged with the enabled configured projects. Projects disabled in settings are excluded. The dashboard `createCanvas` resolver already accepted `projectKey` and now receives the admin's explicit choice (Jira enforces access natively); omitting it keeps the previous default.

- Query: `labels = "jiratack"` with properties, `ORDER BY created DESC`, pages of 100, cap 2,000.
- Group by `metadata.pin.canvas`; `openCount` counts status category ≠ `done`; `urls` counts per normalised URL, sorted by count then URL; `participants` is capped at 5 (assignee and reporter).
- `deletedCanvases` are filtered out entirely; `archivedCanvases` are returned with `archived: true`.
- Sorted by `lastUpdated` descending, then canvas name.
- Runs `asUser()`, so Jira enforces project permissions natively. No `permittedProjects` filtering here.
- `hasAccess` reflects `context.userAccess.hasAccess !== false`; `isAdmin` is resolved per §4.0. Both drive UI affordances only.
- `meter` (D47) counts **distinct identities** with a heartbeat inside a 20-minute window: `user:<accountId>` and `guest:<bindingId>` (the person-level HMAC of their email, falling back to the per-invitation `guestId` on legacy invites). It is computed on every call rather than cached with the aggregate. `unavailable: true` means the scan failed — the UI must not render that as zero. **No ceiling is enforced anywhere.**

### 4.3 `epicPanelData`

```text
epicPanelData(context, payload) → { ok, data: { canvases: [EpicCanvasSummary], warnings, jiraBaseUrl } }
Payload: { epicKey: string }
EpicCanvasSummary: { canvasName, epicTicketCount, totalTicketCount, urlCount }
```

- Two queries merged by issue key: company-managed `"Epic Link" = <epicKey>`, team-managed `parent = <epicKey>`.
- Group by `metadata.pin.canvas`; `urlCount` is the distinct normalised URL count.
- `epicTicketCount` counts tickets in this epic; `totalTicketCount` comes from a separate `labels = "jiratack"` scan run as the viewer (cap 2,000), so it reflects what that user can see.
- If the totals scan fails, `totalTicketCount` falls back to `epicTicketCount` and a warning is returned. If it hits the cap, a warning says totals may be incomplete.
- One failing epic query produces a warning; both failing → `INTERNAL`.

### 4.4 `issuePanelData`

```text
issuePanelData(context, payload) → { ok, data: {
  isJiraTack, canvasName, url, guest, pin, textChange, screenshot,
  relatedTickets, deepLink, jiraBaseUrl
} }
Payload: { issueKey: string }
```

- Reads the property via `readMetadataBySearch` (`key = "<key>"` with `properties`). Absent → `{ ok: true, data: { isJiraTack: false } }`.
- A failed lookup returns `INTERNAL`, never `isJiraTack: false`, so "could not verify" is not reported as "not JiraTack".
- `pin` is the full `{ canvas, url, position, selector }`; `guest` is `{ name, email }` or `null`; `textChange` is `{ original, suggested }` or `null`.
- `screenshot` is `{ filename, mimeType, dataUrl }` or `null`. It is fetched with `asApp()` from `/rest/api/3/attachment/content/{id}` and returned as a base64 `data:` URL, because UI Kit cannot authenticate a raw Jira attachment URL. The chosen file is the superseding screenshot with the highest filename timestamp (`jiratack-<key>-<epoch-ms>.<ext>`); if none exists, the newest image attachment by creation time (pre-D33 tickets have one `jiratack-<key>.<ext>`). Old attachments are never deleted, so list order is not relied on.
- `relatedTickets` scans `labels = "jiratack"` (cap 2,000, result cap 20) matching `pin.canvas` and `pin.url` exactly, excluding self, via `asUser()`.
- `deepLink` is the page URL with `jiratack_ticket=<key>` appended.
- Jira 404 on the issue → `NOT_FOUND`.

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
- Scans `canvasTokens:*` (cap 1,000), sorted by `issuedAt` descending.
- Guest records appear with `canvasName` and `userId` undefined and `scope: "guest_create"`.
- `revokeCanvasToken` resolves `tokenRef` back to the KVS key; a raw `token` is still accepted for programmatic callers. Revoking deletes the record, so new exchanges fail immediately; live JWTs survive until `exp` (≤8 h). The SDK re-exchanges on `TOKEN_EXPIRED`/`TOKEN_INVALID`, which bounds the practical window.

### 4.5c `generateGuestToken` — seat-licensed (D19)

```text
generateGuestToken(context, payload)
  → { ok, data: { token, code, installerUrl, scope: "guest_create", permittedCanvases,
                  permittedProjects, expiresAt, guestName, guestEmail } }
Payload: { permittedCanvases: string[], guestName: string, guestEmail: string }
         // 1–50 canvases (1–255 chars each); guestName 1–200; guestEmail valid
```

- Requires a **seat** (`hasAccess !== false`), not site-admin rights → else `LICENSE_INACTIVE`.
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

### 4.6 `recoverPinsFromDescriptions` — retired (D18)

Removed with the description marker. The issue property is the source of truth, and there is no description-based recovery path.

### 4.7 `generateUserToken`
```text
generateUserToken(context, { permittedCanvases? }) → { ok, data: { token, apiUrl, sdkUrl, sdkVersion } }
Payload: permittedCanvases?: string[]   // omit or [] = all canvases (D43)
```

1. `trackLicensedUser(context)` records the seat when present (best-effort, never throws).
2. `scope` = `view` when `userAccess.hasAccess === false`, else `create`. **A missing seat does not error.**
3. `permittedProjects` via `computePermittedProjects(mode, null)`.
4. Mint 64-hex token, record per §2.3, TTL 90 days, including `permittedCanvasesJson` (an array of names or `"all"`).
5. Return token plus `apiUrl`, `sdkUrl`, `sdkVersion`. An empty selection → `VALIDATION_ERROR`.

The session JWT carries `permittedCanvases`; `listCanvasesForUser` filters to it when it is an array.

### 4.7b `createExtensionLogin`

Flow 1 (D46): the JiraTack dashboard mints the one-time code the extension relays (§3.1b). Runs in the resolver, so it is the only place that knows the real Jira user.

```text
createExtensionLogin(context) → { ok, data: { code, apiUrl, sdkUrl, sdkVersion, expiresAt } }
```

1. Requires a signed-in user (`context.accountId || context.userId`); otherwise `BAD_REQUEST`.
2. `trackLicensedUser(context)` records the seat when present (best-effort).
3. `isAdmin` via `isJiraAdmin(context)` — resolved at issuance (D21), never read from the client.
4. `permittedProjects` via `computePermittedProjects(mode, null)`.
5. Writes `extensionLoginCodes:<code>` (see §3.1b) with a 10-minute KVS TTL and a 120-second `expiresAt`.
6. Returns the code plus `apiUrl`/`sdkUrl`, so the extension never needs a pasted link to learn its endpoints.

No seat is required to call it: a user without a JiraTack seat still needs a working connection to be told that their seat is inactive.

### 4.8 `deleteCanvas` / `archiveCanvas`

```text
deleteCanvas(context, payload)  → { ok, data: { canvasKey, canvasName, deleted: true, ticketCount, seedTicket } }
archiveCanvas(context, payload) → { ok, data: { canvasKey, canvasName, archived: true } }
Payload: { canvasKey?: string, canvasName?: string }   // key preferred (D42)
```

- Admin only. Resolves the key from `canvasKey` or the name index, then scans `labels = "jiratack"` (cap 2,000) matching `pin.canvasId` or any historical name.
- Delete is refused while any ticket other than the canvas's own seed is not in status category `done` → `CANVAS_NOT_EMPTY` (409) with `{ openCount, total }` (`openCount` excludes the seed; `total` counts every canvas ticket including it). The seed goes with the canvas (deleted or marked below), so it never blocks its own canvas's deletion.
- Delete appends every name to `deletedCanvases`, removes them from `archivedCanvases`, and deletes the canvas record (`canvas:<key>`) plus its pre-fill config (`canvasAux:<hash>`, D41).
- The seed ticket (record key, when it is a real issue key rather than generated) goes with the canvas: deleted outright, else — permission commonly withheld — marked with the `jiratack-deleted` label. `seedTicket` reports `deleted | marked | kept | none`.
- Archive appends to `archivedCanvases` and keeps the auxiliary config (unarchive restores the canvas with its fields). The seed ticket gains the `jiratack-archived` label (best-effort; the record is authoritative). Neither operation touches pin tickets.

### 4.8b `listTextFields` — admin only (D41)

```text
listTextFields(context) → { ok, data: { fields: [{ id, name, custom }] } }
```

- `GET /rest/api/3/field` as the user; keep only `schema.type === "string"` with no `schema.items` (single-line text, multi-line text, URL fields).
- Managed fields the app writes itself (`summary`, `description`, `labels`, `issuetype`, `project`, `reporter`, `assignee`, `priority`, `parent`, `status`, …) are excluded so a pre-fill can never clobber the ticket.
- Sorted by name. An empty list is valid (nothing to pre-fill); a Jira failure → `INTERNAL`.
- This is the **catalogue**; a project stores the subset it allows in `projects[key].textFields`, and canvases pre-fill only from that subset.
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
getCanvasConfig(context, { canvasKey | canvasName }) → { ok, data: { canvasKey, canvasName, thumbnailCaptured, thumbnailNote, prefillFields } }
setCanvasConfig(context, { canvasKey | canvasName, prefillFields }) → { ok, data: { canvasKey, prefillFields } }
renameCanvas(context, { canvasKey, canvasName }) → { ok, data: { canvasKey, canvasName } }
listAvailableTextFields(context) → { ok, data: { fields: [{ id, name }] } }
```

- All three require Jira admin.
- `listConfiguredProjects` returns the enabled project keys from the installation config; the create-canvas modal picks one so the right text-field catalogue loads.
- `getCanvasConfig` resolves a key or name, reads the record for the label, and reads `canvasAux:<hash>`; it normalises both the current and the legacy D41 shapes (the older record's `projectKey` is ignored). `thumbnailCaptured` reports whether the record holds a card preview (`thumbnailVersion: 2` plus image data) and `thumbnailNote` carries the last failure reason recorded by `createIssue`.
- `createIssue` accepts `canvasThumbnail` (a `data:image/*` URL, ≤ 150 000 chars) and `canvasThumbnailNote` (≤ 200 chars). The preview is written to the canvas record as `thumbnail`/`thumbnailAt`/`thumbnailVersion: 2`; when no usable image arrives and the record has none, the note is stored as `thumbnailNote` so the dashboard can show why. A canvas id that is an existing record key (`c-…`) resolves to that record, not to a new record named after the key; a generated key that resolves to nothing answers `NOT_FOUND` (the canvas was deleted, and recreating a record named after the key would resurrect it). `pin.canvas` is always the canvas **label** and `pin.canvasId` the stable key, even when the client sent a key. A preview held by the pre-5.72 `canvasThumb:<key>` record is adopted onto the canvas record on first read (`adoptLegacyThumbnail`) and the old key deleted; `clearCanvasPreview` removes both.
- `setCanvasConfig` validates through `normalizePrefillFields` → `BAD_REQUEST` on a bad row, and replaces the stored pre-fills; the record is `{ version: 2, prefillFields }`.
- `renameCanvas` changes only the label: the key and the ticket data are untouched, and every previous name stays indexed. A name already used by another canvas → `VALIDATION_ERROR`. Archive/delete name lists are rewritten to the new name.
- `listAvailableTextFields` returns the installation-level catalogue (`installationConfig.textFields`); while it is empty it unions the per-project lists from the first D41 cut, so existing configs keep working.

### 4.8e Canvas identity (`resolveCanvas`) and `registryHealth` — admin only

```text
resolveCanvas({ canvasKey?, canvasName? }, { scan? })     // internal helper, not a resolver
registryHealth(context, {})
  → { ok, data: { canvases, nameIndexRows, orphanIndexRows, unindexedCanvases,
                  duplicateLabels, legacyPreviewKeys, previews: { captured, missing },
                  tickets: { scanned, withoutCanvasId, unresolved }, samples: {…} } }
repairCanvasIndex(context, {}) → { ok, data: { canvases, repaired, skipped } }
deleteStrayCanvasRecord(context, { canvasKey }) → { ok, data: { canvasKey, canvasName } }
```

`resolveCanvas` is the only place that turns an id into a record. Order: the value as a
record key → the `canvasName:` index → the deterministic `generatedCanvasKey(name)` (one
read covers pre-seed canvases) → optionally a full record scan (a seed-key canvas whose
index row was lost). A resolution that bypassed the index writes the missing
`canvasName:<name>` row (best effort), so a lost index costs one scan rather than one per
call — `getPins` runs every 15 seconds. `looksLikeRecordKey` only decides whether an attempted key read is
worth doing; `isGeneratedCanvasKey` (`c-` plus eight hex characters) is the one shape that is
never a human name, so it can be refused when unknown.

Card previews are cached separately from the dashboard summary
(`canvasPreviewCache` + `canvasPreviewStamp`, ≤ 120k characters; absent when too large),
because data URLs would exceed the KVS document limit. A write or clear bumps the stamp and
the next dashboard read rebuilds the map once.

The name index key is a KVS-safe suffix (`canvasName:<slug>-<sha1[0:8]>`) holding
`{ name, canvasKey }`; the legacy shape (`canvasName:<normalised>` → key string) is still
read. Canvas names are free text and characters such as `+` are rejected by the store, so
the raw name can never be the key — that is why an index write could fail silently.

`repairCanvasIndex` writes the missing rows (in the new shape) for every name a record has
had. It is idempotent, never overwrites a name owned by another live record (that is
reported as `skipped`), invalidates the launcher snapshot, and does not touch tickets.
`registryHealth`'s `samples.duplicateLabels` entries are `{ label, name, records: [{ canvasKey,
name, ticketCount }] }`; the ticket count is by resolved canvas key, not by the label a
ticket happened to be captured under.

`deleteStrayCanvasRecord` removes one duplicate record by key. It refuses unless another
live record carries the same normalised name, refuses when any ticket resolves to it
(`CANVAS_NOT_EMPTY`), deletes only the index rows that record owns, and never touches
`deletedCanvases` — deleting by name would hide the real canvas.

`registryHealth` is read-only and admin-only. It reports orphaned index rows, records with
an unindexed name, duplicate labels, previews stored versus missing, legacy
`canvasThumb:` keys, and tickets that are missing `pin.canvasId` or resolve to no record —
with up to five samples per category. It exists so compatibility fallbacks are deleted on
evidence rather than assumption.

### 4.9 Configuration resolvers

```text
getInstallationConfig(context) → { ok, data: installationConfig }
setInstallationConfig(context, payload) → { ok, data: installationConfig }
getProjectConfig(context, payload) → { ok, data: ProjectConfig }
setProjectConfig(context, payload) → { ok, data: ProjectConfig }
Payload (project): { projectKey, settings? }
```

- All four require Jira admin.
- `setInstallationConfig` merges `payload.projects` shallowly; the rest of the payload is assigned onto a draft, then `configVersion` and `updatedAt` are recomputed inside `mutateInstallationConfig`.
- `setInstallationConfig` accepts `canvasTicketProject: "<KEY>"`: the key is uppercased and shape-checked, verified with Jira create metadata, then used to create or verify the `jiratack-canvas-index` master and its centered `jiratack-pin.png` media node before anything is written. The master transitions toward Done only after that branding lands (best-effort either way). Master/branding failures return their Jira error code, message and details; empty string clears the setting with no Jira write.
- `getProjectConfig` returns `PROJECT_DEFAULTS` merged with the stored entry, so an unknown project reads as `{ enabled: true, filteredStatusIds: null, textFields: [], … }`.
- The text-field **catalogue** is installation-level: `setInstallationConfig` accepts `textFields: [{ id, name }]` (drops malformed/duplicate entries, caps names at 120 chars). The per-project `textFields` from the first D41 cut is only read for migration.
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

**Enrollment contract (extension, D39).** The background reads `window.__jiratackConfig` (plus a truthy `window.__jiratackActiveCanvas`) from the tab's MAIN world on a toolbar click. A candidate is only stored when `pickEnrollConfig` accepts its shape (token non-empty, https `apiUrl`) **and** a real `exchangeToken` POST to the candidate's `apiUrl` returns `ok: true`. When a stored config exists, a candidate that differs (`apiUrl` or token) must win that exchange before it replaces anything; a failed exchange keeps the stored config. This is why the extension no longer depends on a pasted bookmark and why stale `apiUrl` values self-heal with one toolbar click.

**Bridge message shapes (D37, D40).** The page world posts to the isolated-world `bridge.js`, which validates and relays:

```text
{ source: "jiratack", type: "resize", width: number|null, chromeWidth, sidebarWidth }
  → runtime: jiratack-resize → chrome.windows.update (state normalised first)
  ← runtime: jiratack-resize-result { ok, width, message } → page: resize-result
{ source: "jiratack", type: "carry-overlay", url }
  → runtime: jiratack-carry-overlay → one-shot re-injection after the next navigation
{ source: "jiratack", type: "api-request", requestId, apiUrl, payload, headers }
  → runtime: jiratack-api → background fetch (only the configured apiUrl)
  ← runtime: jiratack-api-result { ok, status, body, text, contentType, error } → page: api-result
{ source: "jiratack", type: "record-start"|"record-stop"|"capture-tab", requestId }
  → runtime equivalents, answers via jiratack-record-* / jiratack-capture-tab-result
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
```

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
        #jiratack-assignee           typeahead, focused on open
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
      .jiratack-additional           priority, parent, console (collapsed)
      .jiratack-form-actions         sticky footer
```

The hidden native file input is `.jiratack-attachment-input`; the visible button triggers it. Text previews add `.jiratack-text-preview-original` / `-replacement` inline, or `.jiratack-text-preview-layer` with `.jiratack-text-preview-box` / `-bubble` for the fallback. All preview DOM is removed or restored on hide/cancel/create.

**Capture (D36).** There is no mode row. The single **New Pin** control is `.jiratack-pinmode-toggle` inside `.jiratack-pinmode`, with `.jiratack-pinmode-hint` under it and `aria-pressed` on the button. A selection outside JiraTack and form controls shows `.jiratack-suggest-pill`; clicking it opens `.jiratack-capture-popover[data-kind="text"]`. New Pin opens `.jiratack-capture-popover[data-kind="pin"]` with Summary/Description and an **Add to ticket** button. Both composers live in `#jiratack-capture-popover-host`. Both channels resolve the screenshot after **Add to ticket**, before the sidebar opens: the extension uses visible-tab capture with an in-page fallback, and the bookmarklet uses html2canvas. There is no pending form state. A ticket card with a text change adds `.jiratack-ticket-textchange` (the `Original → Suggested` pair plus a `.jiratack-textchange-switch`). The preview host `#jiratack-text-preview-host` is inserted before the sidebar so it is not cleared by pin re-renders.

**Current-tab recording (D37, D63, D66).** In the extension, Record screen posts `{ source: "jiratack", type: "record-start", requestId }` to `bridge.js`; the bridge relays it to the background, which ensures `offscreen.html` exists, mints the tab stream id with `chrome.tabCapture.getMediaStreamId({ targetTabId })` (that document cannot mint it) and forwards `{ type: "jiratack-offscreen-start", requestId, tabId, streamId }`. Audio capture gets 2 s and then the recorder proceeds **video-only** — a hanging tab-audio request is what left recording silent. It records WebM and posts `jiratack-record-started`, `jiratack-record-result` (`dataUrl`), `jiratack-record-result-chunk` (`{ index, total, data }` 1 MB pieces for results over 1 MB) or `jiratack-record-error` back through the bridge, which forwards chunk fields unchanged. The page reassembles chunks by `requestId` (out-of-order and duplicates tolerated, exact-count completion) and the 70 s watchdog still bounds a stalled relay. Timeouts: 3 s for a fallback stream id, 8 s for the video-only open, 12 s in the worker before it errors the tab. `record-stop` stops early; the recorder caps at 60 seconds. No picker is shown. The Chrome manifest adds `tabCapture` and `offscreen`; Firefox and the bookmarklet use `getDisplayMedia` as the fallback.

The filter/match row is not rendered in compose mode, Pin mode is not installed, and the seed ticket is not listed. Rebuilding the sidebar while composing must preserve `.jiratack-new-ticket-form` (the draft belongs to a live controller).

### 5.3 `sessionStorage` keys

| Key | Value |
| --- | --- |
| `jiratack_jwt_<canvasId>` | `{ jwt, expiresAt, scope, permittedProjects, … }` |
| `jiratack_layout_mode` | `"push"` \| `"fit"` |
| `jiratack_nav_state` | `{ canvasName, filter, selectedKey }` |

Nothing else. Never `localStorage`. `createSessionManager(storage)` accepts an injected storage adapter with `getItem`/`setItem`/`removeItem`/`keys` so a content-script extension can supply its own.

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

Canvas and URL matching happen in memory against the property (`metadata.pin.canvas`, `metadata.pin.url`). `project` is fetched so `permittedProjects` filtering and per-project status rules are possible before anything reaches the client.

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

Matching on `pin.canvas` + `pin.url` happens in memory, excluding the current issue.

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

`[level] message (source)` when a source is known, `[level] message` otherwise. Level lowercase. Buffer holds the last 50 entries.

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
- The console block, when present, sits immediately before the footer.
- `splitDescription()` identifies these three blocks by those markers; `mergeDescription()` re-emits them in the same order around a new body.
- Editing a description with no recognisable header fails closed (`VALIDATION_ERROR`) rather than rebuilding the document, so a malformed ticket cannot lose its guest identity.
- The property is written immediately after issue creation and is the source of truth. There is no JSON in the description and no marker to recover from.

---

## Part 9 — Error code registry

| Code | HTTP | Meaning | Client behaviour |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Malformed payload | Toast: check the form and retry |
| `TOKEN_INVALID` | 401 | Token missing, revoked, unknown, or signature invalid | Re-exchange once; then "Session expired. Reopen the bookmarklet." |
| `TOKEN_EXPIRED` | 401 | Token or JWT past expiry | Same, with a hint to regenerate from Jira |
| `INSUFFICIENT_SCOPE` | 403 | Scope, canvas, project, or admin claim denies the action | UI is gated; if reached, "View-only or no access to this project." |
| `LICENSE_INACTIVE` | 403 | Installation or seat not licensed | Persistent red banner in the sidebar |
| `NO_CANVAS_ACCESS` | 403 | No browse access to any project in the canvas | Shown when minting a token or guest link |
| `CANVAS_NOT_EMPTY` | 409 | Delete refused; open tickets remain | Inline admin error with the open count |
| `PAIRING_LIMIT` | 409 | Invite link has reached 5 pairings; delegator must regenerate | Installer page asks for a new link |
| `CAPACITY_EXCEEDED` | 409 | Reviewer-slot cap reached. Registered this pass, not yet enforced | Reserved for the capacity sprint |
| `NOT_FOUND` | 404 | Ticket, project, canvas, or upload not found | Toast "Not found." |
| `PROJECT_DISABLED` | 422 | JiraTack disabled for the target project | Inline error on the project selector |
| `VALIDATION_ERROR` | 422 | Invalid input, expired upload, or Jira rejected the payload | Inline field errors plus Jira's messages |
| `UPGRADE_REQUIRED` | 403 | The QA pack is not enabled for this installation (`qaAvailable` claim false) | Hide the QA surface; never a silent failure |
| `INTERNAL` | 500 | Unexpected server failure | Toast "Something went wrong — try again." plus a `[JiraTack]` log line |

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
        - path: pin.canvas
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
    "build": "npm run build:bookmarklet && npm run build:dashboard && node scripts/embed-sdk.js",
    "deploy": "forge deploy -e development",
    "tunnel": "forge tunnel"
  },
  "dependencies": {
    "@forge/api": "^4",
    "@forge/bridge": "^5",
    "@forge/kvs": "^1",
    "@forge/react": "^11",
    "@forge/resolver": "^1",
    "html2canvas": "^1.4",
    "jsonwebtoken": "^9"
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
canvasToken := inviteToken                       // legacy; installId absent
             | inviteToken "." installId         // composite

installId   := /^[a-f0-9]{32}$/                  // 32 lowercase hex
inviteToken := opaque, existing 64-hex format
```

- Empty installId emits a **bare** invite token, never `inviteToken.`.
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
store := { get(key), set(key, value, options), query(prefix) → values[] }

recordPairing({ inviteToken, installId = '', inviteRecord, userAgent = null, now = Date.now() })
  | { ok: true,  pairingId, isNew: true }                       // CAS success, cap passed
  | { ok: true,  pairingId, isNew: false }                      // existing pairing (CAS conflict)
  | { ok: false, code: 'BAD_REQUEST' | 'PAIRING_LIMIT' | 'INTERNAL', message }

getPairing(pairingId) → record | null
listPairingsForInvite(inviteTokenRef) → record[]
countPairingsForInvite(inviteTokenRef) → number    // from the index, includes revoked rows
```

- **CAS:** `set(pairings:<pairingId>, record, { keyPolicy: 'FAIL_IF_EXISTS', ttl })`. Success is a new pairing; a conflict means the pairing already exists and `lastSeenAt` is touched.
- **Cap:** read from `pairingIndex:<inviteTokenRef>:*`, never from a stored counter. Revoked rows count (monotonic, D24). The count-then-insert window is accepted; the cap may overrun by concurrent pairings at the boundary.
- **TTL:** pairing and index rows carry `remaining(invite.expiresAt)` seconds, floor 60.
- **Record:** `{ pairingId, inviteTokenRef, installId, userAgent, state: 'active', firstSeenAt, lastSeenAt, expiresAt }`. `state: 'revoked'` exists but no setter ships in this slice.
- `pairingId = SHA-256(inviteToken ‖ installId)`; legacy is `installId: ''`.

### 12.4 Installer phases and states

`src/webtrigger/install.js`. Phase is decided by the **presence** of the `installId` query parameter.

| Phase | Condition | Behaviour |
| --- | --- | --- |
| 1 | `installId` absent | Validate `token` first; missing/malformed → not-found (no redirect). Otherwise render a shell with a Loading… line, a `<noscript>` fallback (bare-token bookmarklet + link to `?token=…&installId=`), and an inline script that reads/creates `localStorage['jiratack:installId:<appId>']` and redirects. Guard with a 5-second timestamp so a stripped-param loop falls back to the legacy empty id instead of spinning; any storage/crypto exception does the same. |
| 2 | `installId` present | Validate the value: `/^[a-f0-9]{32}$/` or empty. **Any other value is treated as empty**, never not-found. |

States: `valid`, `pairing-limit`, `expired`, `revoked`, `not-found`.

- `valid` — invite exists, not expired, not revoked, and (`count < 10` **or** this pairing already exists). Renders the two-option page; the capacity line reads from the index.
- `pairing-limit` — `count >= 10` and this pairing is absent.
- `expired` — the "(72h limit)" reason renders only when `mintedAfterCutover === true`.
- `revoked` — invite tombstoned.
- `not-found` — **reserved for a bad or missing token**. A bad installId never produces it.

Other rules:

- Bookmarklet href = `buildCompositeToken(inviteToken, installId)`; empty installId ⇒ bare token.
- **CSP:** the installer must not send a policy that blocks inline script. Phase 1 depends on it. The handler carries a comment saying so; a future CSP change must move the redirect to a served resource.
- Errors never 500 the page: unknown failures render `not-found` and log.

---
