# JiraTack Privacy Policy

_Draft. Last updated: 2026-12-24. Must be reviewed before Marketplace submission._

JiraTack is a Jira Cloud app that lets QA teams drop pins on web pages and turn them into Jira tickets. This document describes what the app stores, where, and for how long.

## Data we store

JiraTack stores its own configuration, credentials and collaboration state in Atlassian Forge Storage (KVS), scoped to the installation. It writes review data into Jira through the Jira REST API. It does not run a separate database or server.

**Installation and project configuration (Forge KVS, key `installationConfig`)**

- Default project-filter mode (`viewPermissionMode`), per-project settings (enabled flag, default issue type, priority and assignee, filtered-status rule, console-capture settings), deleted canvas tombstones, the canvas-index project key, configured Chrome/Firefox extension listing URLs, QA pack enablement and installed QA language codes.
- **QA allowlist:** the Atlassian account ID and display name of each person a Jira admin has explicitly granted QA-pack access. Managed on the admin page; empty by default.
- This record contains no page content and no credentials.

**Canvas registry and shared review configuration (Forge KVS)**

- `canvas:<canvasKey>` — canvas key, current name and historical names, folder, creation time, creator's Atlassian account ID, target page URL, archived flag, attached style-guide id, shared QA ignore terms, and an optional **dashboard card preview** (a small base64 image captured from the page and stored on the record; the full-size screenshot is attached to the Jira issue).
- `canvasAux:<hash>` — optional per-canvas field pre-fill values (`fieldId`, field name, value) chosen by an admin.
- `canvasFolders`, `qaSchema`/canvas QA settings (`qaCanvas:<hash>`: Custom Terms switch, installed word-pack selection, canvas language), `qaDictionary` (shared Custom Terms with author account and timestamp), `qaStyleGuides` (shared style tokens), `qaGloss` (shared glossary metadata and word lists), and per-reviewer QA decisions and drafts described below.
- `canvasPreviewCache`, `canvasRegistryCache`, `canvasRegistryStamp` — derived dashboard/list snapshots containing canvas names, preview thumbnails, counts and timestamps, rebuilt from the records. They contain no data that is not on the records above.

**Access tokens, invitations and pairings (Forge KVS)**

- `canvasTokens:<token>` — canvas bookmarklet tokens: canvas key, canvas label, issuing/owning Atlassian account ID, installation ID, scope, admin flag, permitted project keys, permitted canvas keys, issue/expiry timestamps and revocation flag. Canvas tokens expire after 30 days.
- `guest` invitation records in the same key family carry the named guest's **name and email**, issuing sponsor's account ID and name/email when available, selected canvas keys and access entries (including page URLs), 90-day link expiry, state (active/inactive), revocation flag and guest code hash.
- `userTokens:<token>` — personal bookmarklet or extension tokens: account ID, installation ID, scope, admin flag, permitted project keys and canvas keys, issue/expiry timestamps. Expire after 90 days.
- `extensionLoginCodes:<code>` — single-use one-time sign-in codes (account ID, installation ID, admin flag, permitted projects, scope, expiry), removed when exchanged or after 120 seconds.
- `bindings:<bindingId>` — a named external reviewer's binding: hashed email identity, issuing account, allowed canvases, first/last seen and pin timestamps/counts.
- `pairings:<pairingId>` and `pairingIndex:<inviteRef>:*` — a browser profile's pairing to a guest invitation: client-generated `installId`, browser `userAgent` string captured server-side, state and first/last seen timestamps. They live until the invitation is deactivated or revoked (no automatic expiry).
- `guestCodeHashes:<hash>` — SHA-256 of a short typed guest code, its invitation token and expiry; the code itself is never stored.
- `guestDeviceInvite:<hash(bindingId)>:<hash(installId)>` — the newest invitation a browser profile redeemed, so older guest bookmarks follow the newest grant; no credential is stored.
- `meterActive:<user|guest>:<id>` — usage-meter row `{ kind, id, lastSeenAt }`, active-identity telemetry for the QA pack; expires after 1 hour.
- `jiratack_licensed_users:<accountId>` — marker written when a licensed seat holder uses the app, used to constrain guest assignees.

**QA review state (Forge KVS)**

- `qaDecisions:<hashes>` — a reviewer's own Keep/Stet triage for a canvas+page+tool, including finding keys, decisions, reasons, author account ID and timestamps. Keyed per reviewer; never shared with other reviewers.
- `qaDraft:<hashes>` — a reviewer's in-progress scan-wizard ticket draft: ticket definition, staged findings, skipped words, edited description and scan timestamps.
- `qaWizard:<hashes>` — a submitted QA ticket's recorded definition, findings, description and key; plus `qaWork`, `qaWorkItem`, `qaEpic`, `qaSubmitEpic` bookkeeping rows that link a QA ticket to its canvas/page/tool and retry state.
- `qaGetTickets`/work-item rows contain ticket keys, findings, labels and timestamps.

**Secrets (Forge secret store) and caches (Forge KVS and worker memory)**

- `sessionSigningSecret` — random 256-bit secret in the Forge secret store (`kvs.getSecret`/`setSecret`) used to sign 8-hour session JWTs; `bindingSecret` — key in the secret store used to derive guest binding ids. Both are installation-scoped server secrets, never sent to clients and not readable from a plain KVS export.
- Caches: `canvasSummary:<accountId>`, `dashboardMeterCache`, `dashboardCreateProjects:<accountId>:<configVersion>`, `epicCanvasTotals:<accountId>`, `jiraBaseUrlCache`, `pinDedupe:<hash>`, `uploadQuota:<identity>:<bucket>`, `guestCodeMisses:<hour>`, and lock keys. These are derived counts, duplicate-submission claims, rate-limit counters or short-lived endpoint metadata.
- The worker keeps a bounded in-memory LRU cache (up to 500 entries) of Atlassian account IDs to display names for the lifetime of the worker; it is not persisted.

**Temporary screenshot uploads (Forge KVS)**

- Base64 chunks of a screenshot or attached file, bound to the uploading session and deletable only by that session, with a 15-minute TTL. They are deleted immediately after the file is attached to the Jira issue, or expire automatically if the upload is abandoned.

**On the Jira issues the app creates**

- The issue property `com.jiratack.metadata`: canvas key and label, the page URL as captured (query string preserved), pin position, CSS selector, optional captured text-change pair and anchor, screenshot/branding version markers, and — for guest-created tickets — the guest's name and email from the invitation, plus the binding and pairing references. The master canvas-index ticket carries its own bookkeeping metadata.
- Labels `jiratack`, and `jiratack-guest` for guest tickets, plus QA labels on QA tickets.
- The issue description: a JiraTack header, the user's text, optional captured console output, QA findings, and a link to the page.
- An optional screenshot, attached files or a screen recording.
- QA tickets also carry the ticket definitions, findings and descriptions the reviewer submitted.

## Data we do not store

- **Page copies.** JiraTack does not keep a separate full copy of page content, DOM, or recordings outside the Jira issue and its attachments. It does retain one dashboard **card preview** image per canvas in Forge KVS (above), and temporary upload chunks for up to 15 minutes while attaching a file to Jira.
- **Console output** is captured only after the user explicitly enables it for a ticket; the page's console is not recorded passively. Captured console output goes into the Jira ticket.
- No analytics, advertising identifiers, tracking pixels or telemetry beacons. Operational usage is logged in Atlassian Forge invocation logs as action name, success flag, duration and hashed/opaque identifiers; it does not record browsing history outside JiraTack pages.
- We do not sell or share data with third parties.

## Network activity

- All Jira traffic goes through Atlassian's `requestJira` API from the Forge app. The app makes no outbound HTTP requests to non-Atlassian services, and no egress permissions are declared.
- The browser client (bookmarklet or extension) talks only to the app's own Forge web triggers and, for an in-browser QA dictionary lookup, fetches the public dictionary files it checks from their published source. Screenshots and files are sent to the app's web trigger in chunks over HTTPS.
- The guest installer page is served from a public web trigger and contains no Jira session or app credentials beyond the one-time code or invitation token in its URL.
- The extension stores its connection token and endpoints in the browser's extension storage; the bookmarklet keeps its session JWT in `sessionStorage` for the tab's origin and its launch token in the bookmark URL.

## Guest links

A guest link is a bearer credential. Anyone holding it can redeem the short guest code for access to create and edit tickets within the canvases the issuer selected, using the issuer's browse access to those canvases. Guest tickets record the invited reviewer's name and email so reviewers know who filed them. Guest invitation links expire after **90 days** (new devices must redeem before then); guest access stays live until the invitation is deactivated or revoked by an admin or sponsor, and pairings are capped at 10 per invitation. Sessions expire after 8 hours and renew while the invitation remains active.

## Data location and retention

- Data is stored in Atlassian Forge infrastructure for the lifetime of the installation. On uninstall, Forge **soft-deletes** KVS data (recoverable for roughly 28–30 days, then purged); reinstalling within that window may restore it.
- **Issues, comments, and attachments the app created in Jira are not Forge storage and are not removed on uninstall.** They persist indefinitely, under the customer's own Jira retention settings. Deleting them is a manual action in Jira.
- Token records expire on their requested TTLs (30 days for canvas tokens; 90 days for personal tokens and guest links); Forge performs deletion asynchronously, so exact expiry is enforced by the stored expiry timestamp, not only the TTL. Revocation applies immediately to new session exchanges, while an existing session JWT remains valid for up to 8 hours.
- Pairings and guest code records have no retention beyond their invitation's lifecycle or their 90-day code TTL; revoked/deactivated invitations stop exchanges immediately.
- Screenshot and attachment upload chunks expire after 15 minutes at most.
- QA drafts are written with a 30-day TTL and expire after 30 days without use; QA decisions are written with a 90-day TTL; submitted wizard ticket links remain until overwritten or the installation is removed.
- Jira issues, properties, descriptions, comments and attachments follow the customer's own Jira retention settings.

## Contact

[TODO: support contact / privacy contact]
