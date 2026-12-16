# Changelog

## 1.1.0 — finance automation, round 2

Focus: remove the remaining manual steps between "money arrived" and "client
has the files", and fix the finance-facing flows that were broken in the
browser.

### Fixed (these affected finance every day)

- **Import CSV and Manual entry pages were unreachable.** `GET /payments/import`
  and `/payments/manual` were registered after `/payments/:id`, so they
  rendered "Payment not found". Literal routes now come first.
- **Every file upload from the browser failed** (CSV import and deliverable
  upload). Multipart bodies were pre-read by the JSON/form parser — leaving
  the upload handler waiting on an empty stream — and the CSRF check looked for
  the token in a body it couldn't parse (403). Multipart streams are now left
  to the route, and those forms carry the CSRF token in the action URL.
  The existing tests called the importers directly, so neither bug showed up;
  `test/integration/finance-v2.test.js` now drives these forms over real HTTP.
- **Client portal handed out non-video files before payment.** For non-video
  deliverables the "preview" *was* the clean file, streamable by the client
  while locked. Non-video files now have no preview, and legacy rows with
  preview = clean are refused while locked.
- **Dashboard receivables added different currencies together** and labelled
  the sum INR. Open and overdue receivables are now shown per currency.
- **Staff "Preview" button on the invoice page 404'd** (no route). Added.

### Added

- **Client release automation (ClickUp)**, phase 1 of `docs/INTEGRATIONS.md`.
  A payment that unlocks deliverables writes a release to a transactional
  outbox in the same DB transaction. A background dispatcher mints signed
  links and posts them to the client's ClickUp Chat channel, falling back to a
  task comment where Chat isn't used. Retries with backoff, a dead-letter
  state, at most one open release per invoice, relock cancels, links are never
  stored in plaintext. `RELEASE_MODE=shadow` (the default) composes everything
  without contacting the client, so it can run beside the manual process first.
- **Releases page** (`/releases`) and a release log on each invoice:
  Retry for stuck releases, Resend for fresh links.
- **Client page** (`/clients/:id`): register/deactivate virtual accounts (was
  SQL-only). Registering a VA re-checks earlier unattributed payments into it,
  so stuck payments match and unlock without anyone touching them. Also sets
  the ClickUp release destination, with a "Check channel" button that resolves
  the channel without posting.
- **Direct Excel import**: Skydo's `.xlsx` export uploads as-is (zero-dependency
  reader in `src/lib/xlsx.js`). Both importers find the header row below title
  blocks, accept common date formats (`16-Dec-2026`, `16/12/2026`, …) and
  amounts like `$7,200.00` / `₹6,00,480.00`, and quietly skip withdrawals,
  payouts and failed credits instead of listing them as errors.
- **Daily finance digest** to an internal ClickUp channel (review queue,
  unmatched, stuck releases, overdue per currency, last-24h activity), plus
  a dashboard button and `npm run digest`.

### Schema

- v3 (additive, applied automatically on boot): `release_settings`,
  `releases`, `release_items`.
