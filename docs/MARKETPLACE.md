# JiraTack Marketplace Listing

Draft copy for the Atlassian Marketplace listing. Review and finalise before submission.

## App name

JiraTack

## Tagline

Drop pins on web pages. Turn them into Jira tickets.

## Short description

JiraTack lets QA and product teams pin issues directly on the pages they are reviewing. Click a spot on the page, describe the problem, and JiraTack creates a Jira ticket with the page URL, pin position, and optional screenshot and console output.

## Highlights

- **Browser extension recommended** — works on strict-CSP sites where bookmarklets are blocked. A **bookmarklet** is also included as a no-install option for reviewers.
- Pin issues on any web page; each pin becomes a real Jira ticket with page URL, position, CSS selector, optional screenshot, attachments and captured console output.
- Three ways to share access: a per-canvas bookmarklet, a personal bookmarklet/extension launcher, and a guest link for external reviewers.
- Canvas dashboard aggregates pins across projects, with per-canvas ticket and URL counts.
- Epic and issue panels show related pins without leaving Jira.
- Guest links are seat-gated, scoped to chosen canvases, and expire after **90 days**; guest access can be deactivated or revoked immediately, with up to 10 paired browsers per invitation.
- Revocable tokens: canvas (30 days), personal (90 days), guest (90 days).
- Optional **QA pack** (Spelling, Grammar, Readability, Copy diff, Link checker, Missing assets, Accessibility, Network, Large assets, Style guide and Page hygiene) assigned per user by a Jira admin; each person can hide the tools in their own browser.
- No custom fields and no schema changes. Pin data lives in a Jira issue property, so the app installs and works without touching your field configuration.

## Categories

- [TODO: select Marketplace categories, e.g. Testing, Developer Tools]

## Permissions justification

Forge app scopes:

- `read:jira-work`, `write:jira-work` — read issue data and create/update JiraTack tickets.
- `read:jira-user` — resolve assignees, participants and the admin's QA user search.
- `storage:app` — store installation configuration, token records, review state and short-lived screenshot/upload chunks.

No `manage:jira-project` or `manage:jira-configuration` scope is requested: the app creates no custom fields and never touches screens or field configuration.

The optional browser extension (Chrome, Edge, Firefox) requests:

- `storage` — holds the connection token and endpoints.
- `scripting` — injects the JiraTack SDK into the tab the reviewer opens, and the sign-in relay on Jira origins.
- `activeTab` — grants the toolbar click access to the current tab.
- `host_permissions: ["<all_urls>"]` — re-injects the overlay after a navigation the reviewer starts from inside JiraTack, and keeps screenshot capture working after that navigation (D40). The SDK is injected only on demand, never as a declared content script.
- `tabCapture` and `offscreen` (Chrome) — records the current tab when the reviewer explicitly chooses Record screen.

The extension's sign-in relay is limited to `*.atlassian.net` and `*.hello.atlassian-dev.net`; the extension is connected from the JiraTack dashboard with one click.

## What the app does not do

- No page content is proxied to a third-party server. Data stays in Atlassian Forge storage, Jira, and the reviewer's browser.
- No external egress: the Forge app declares no outbound HTTP to non-Atlassian services.
- No custom fields, screens, workflows or field-configuration changes.
- No analytics or advertising trackers.

## Known limitation to disclose

The bookmarklet loads its client script from the app's own web-trigger domain, which strict Content-Security-Policy sites (for example GitHub, Google account pages, LinkedIn) can block; on those sites the bookmarklet will not open. **Use the browser extension there** — it runs the same overlay in the page without depending on the page's script policy. Safari is not supported by the extension; Safari users can use the bookmarklet on pages that permit it. See `docs/EXTENSION.md` and `docs/DECISIONS.md` D22/D32/D39/D40.

## Support

- Support URL: [TODO]
- Documentation: [TODO]

## Privacy

See [PRIVACY.md](./PRIVACY.md).

## Screenshots

- [TODO: Canvas dashboard]
- [TODO: Pin mode on a web page]
- [TODO: Epic panel]
- [TODO: Issue panel]
- [TODO: Guest link flow]

## Pricing

Per Jira user, per month — not per app user, and guests are free.

| Jira users | Standard | With the QA edition |
|---|---|---|
| 1–10 | $6.00 / user | $8.00 / user |
| 11–50 | $5.00 / user | $6.50 / user |
| 51–250 | $4.00 / user | $5.20 / user |
| 250+ | $2.50–3.00 / user | $3.25–3.90 / user |

Annual billing is discounted. External reviewers — clients and guests — are unlimited and free on every tier.

The QA edition enables the QA toolset for the installation. A Jira admin assigns QA access to specific people on the admin page's **People with QA access** list; each allocated person sees the tools by default and can hide them in their own browser. Guests never receive the QA pack.
