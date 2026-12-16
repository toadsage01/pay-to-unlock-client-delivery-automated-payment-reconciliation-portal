# Pay-to-Unlock Client Delivery & Automated Payment Reconciliation Portal

An enterprise-grade portal that **automatically reconciles incoming client
payments and releases un-watermarked video deliverables the moment payment is
confirmed** — replacing the manual "check the bank, confirm, send the file"
routine that burns finance/CBO hours across time zones.

Built for cross-border collections via **Skydo** and **Infinity (YC W24)**
virtual accounts (RBI-authorised platforms with INR settlement + FIRA), with a
provider abstraction that covers **webhooks, dashboard CSV import, and manual
entry** — because neither provider exposes a public developer API today, the
portal ingests all three paths into one reconciliation engine.

```
client pays into virtual account
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│ ingestion: signed webhook · CSV import · manual entry    │
│ (HMAC-SHA256 + timestamp window + event-id idempotency)  │
└──────────────────────────────────────────────────────────┘
        │ normalised payments table (single source of truth)
        ▼
┌──────────────────────────────────────────────────────────┐
│ reconciliation engine: ordered rule cascade              │
│   exact ref → fuzzy ref (amount-fit ranked) → VA+amount  │
│   → subset-sum → partial → amount+name                   │
│ confidence ≥ 0.90 auto-applies · 0.70–0.90 review queue  │
└──────────────────────────────────────────────────────────┘
        │ invoice fully paid?
        ▼
┌──────────────────────────────────────────────────────────┐
│ pay-to-unlock: deliverable locked → unlocked             │
│ client portal: watermarked preview → signed clean link   │
│ (expiring HMAC tokens, download-audited, revocable)      │
└──────────────────────────────────────────────────────────┘
        │ same transaction: release written to the outbox
        ▼
┌──────────────────────────────────────────────────────────┐
│ release dispatcher → client's ClickUp channel            │
│ fresh signed links · retries/backoff · dead-letter       │
│ shadow mode (compose, never send) → live                 │
└──────────────────────────────────────────────────────────┘
```

## Highlights

| Area | What you get |
| --- | --- |
| **Payments** | Normalised multi-provider payments (Skydo, Infinity, manual), virtual-account → client attribution, INR settlement + FX + fee tracking, FIRA references |
| **Reconciliation** | Ordered rule cascade with confidence scoring, FX tolerance bands, partial/overpayment handling, grouped (subset-sum) payments, ambiguity guard, human review queue |
| **Pay-to-unlock** | ffmpeg-burnt watermarked previews, locked clean masters, automatic unlock on full payment, short-lived signed download links, relock on reversal |
| **Security** | scrypt passwords, TOTP 2FA (RFC 6238), session + CSRF protection, RBAC (admin/finance/cbo/viewer/client), login rate limiting + lockout, HMAC webhooks with replay protection, immutable audit trail, strict CSP |
| **Client release** | Unlocked files are announced in the client's ClickUp channel automatically (transactional outbox, retries, dead-letter, shadow mode for rollout, task-comment fallback) |
| **Finance ops** | Excel/CSV provider exports imported as-is, VA registration with back-attribution of stuck payments, daily digest to a finance channel, per-currency receivables |
| **Ops** | Zero npm dependencies (Node.js core only — no supply-chain risk), SQLite WAL, structured JSON logs, health endpoint, 104-test suite |

## Quick start

```bash
# Requirements: Node.js ≥ 24 (node:sqlite), ffmpeg on PATH
cp .env.example .env          # placeholders are fine in dev — see note below
node scripts/seed.js --force  # demo data + demo logins (dev only)
npm start                     # http://localhost:3000
```

> **Secrets in development:** you do not need to fill `SESSION_SECRET`,
> `LINK_SIGNING_KEY` or `ASSET_ENCRYPTION_KEY` for a local run. On first boot
> the app detects missing/placeholder values, generates strong random
> secrets, writes them into `.env` (mode 600), and prints what it did.
> Never edit secrets into `src/lib/config.js` — that file is committed;
> secrets live only in `.env` (gitignored). In **production** the app
> refuses to start until real secrets are set. To pre-fill manually:
> `npm run secrets` (or `node scripts/fill-secrets.js`).

Demo logins (after seeding):

| Role | Email | Password |
| --- | --- | --- |
| admin | admin@example.com | Admin#Demo123 |
| finance | finance@example.com | Finance#Demo123 |
| cbo | cbo@example.com | Cbo#Demo123 |
| client | client@acme.example | Client#Demo123 |

Simulate an incoming payment (signed webhook):

```bash
node scripts/simulate-payment.js --provider skydo \
  --va SKY-EUR-88012345 --amount 4500.00 --currency EUR \
  --ref "INV-2026-00001" --inr 418950.00 --fx 93.1 --payer "Acme Studios GmbH"
# → {"ok":true,"paymentId":1,"recon":"auto_applied"}
```

Run the test suite:

```bash
npm test    # 104 tests: unit + full HTTP integration (boots real servers, real multipart uploads)
```

## How the finance team uses it

1. **Create the client + invoice** in the portal (or via the API), attach the
   video master — the system watermarks a preview and locks the clean file.
2. **Send the client their portal link** (or invoice page). They see the
   watermarked preview immediately.
3. **Client pays** into their dedicated virtual account (Skydo ACH/SEPA/FPS or
   Infinity global account).
4. **Payment lands in the portal** via any ingestion path:
   - automated webhook (when the provider — or an email-to-webhook relay —
     pushes `payment.credited`), or
   - the finance team uploads the provider's dashboard export as downloaded,
     Excel or CSV (Payments → Import export), or
   - rare manual entry (goes straight to review).
5. **The engine matches it.** Exact reference + amount auto-applies in
   seconds; anything ambiguous waits in the review queue with ranked
   candidates and one-click accept.
6. **Invoice fully paid ⇒ deliverable unlocks automatically.** The client
   downloads the clean master through an expiring signed link (24h staff /
   1h portal). Time zones stop mattering.
7. **The client is told, in ClickUp.** The unlock queues a release that posts
   the download links (7-day default) to the client's project channel. Finance
   does nothing. Anything that can't be delivered shows up under
   **Releases** and in the daily digest.

### Rolling out release automation

1. Set `CLICKUP_API_TOKEN` (bot user's `pk_…` token, bot invited to client
   channels) and `CLICKUP_WORKSPACE_ID`; optionally `CLICKUP_SHADOW_CHANNEL_ID`.
2. Leave `RELEASE_MODE=shadow`. On each client's page set where they live in
   ClickUp (List/Folder/Space id) and press **Check channel**.
3. For a week or two, compare the shadow messages with what CBO sends by hand.
4. Switch to `RELEASE_MODE=live` and restart. See OPERATIONS.md → Releases.

## Manual overrides (audit-logged)

- CBO/finance can manually unlock a deliverable (requires a reason; audited
  with actor, reason, and timestamp).
- Review queue: accept / reject candidates, allocate to a different invoice.
- Payments can be marked reviewed-orphan when no invoice applies.

## Repository layout

```
src/
  server.js             HTTP wiring, bootstrap, routes
  lib/
    config.js           env + validation (fails fast in prod)
    db.js               SQLite schema (versioned) + migrations
    auth.js             scrypt, TOTP, sessions, lockout
    rbac.js             permission matrix
    crypto.js           HKDF subkeys, HMAC helpers
    recon.js            the reconciliation engine
    unlock.js           deliverable state machine (+ release outbox hook)
    release.js          client release outbox + dispatcher
    digest.js           daily finance digest
    scheduler.js        minute-level jobs (digest)
    clients.js          VA registration + back-attribution
    xlsx.js             zero-dep .xlsx reader for provider exports
    assets.js           ffmpeg watermarking, signed links
    http.js             router, security headers, CSRF
    audit.js            immutable audit writer
    logger.js           JSON logs
  integrations/
    clickup.js          ClickUp v3 Chat / v2 task-comment client
  providers/
    base.js             webhook verify + CSV parse + header detection
    skydo.js            Skydo adapter (webhook + CSV)
    infinity.js         Infinity adapter (webhook + CSV)
    manual.js           manual entry adapter
  routes/               server-rendered pages + actions + portal
scripts/                seed, payment simulator, digest
test/                   unit + integration (node:test)
docs/                   ARCHITECTURE, SECURITY, DEPLOY, OPERATIONS
```

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — data model, state machines,
  reconciliation rules and confidences, ingestion paths
- [`docs/SECURITY.md`](docs/SECURITY.md) — threat model and controls
- [`docs/DEPLOY.md`](docs/DEPLOY.md) — production deployment guide
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — runbook: reviews, imports,
  releases, client setup, webhook relay setup, backups, disaster recovery
- [`CHANGELOG.md`](CHANGELOG.md) — what changed in each version

## Provider reality check (researched 2026-11)

| | Skydo | Infinity (YC W24) |
| --- | --- | --- |
| Model | Virtual accounts (ACH/SEPA/FPS + 10 more), flat fees | Global Account, 30+ currencies, 0.5% flat (custom > $50k) |
| Settlement | ~1-day INR, zero FX margin claimed | ~1-day INR, live rate, no markup claimed |
| FIRA | Automated per transaction | Free digital FIRA per withdrawal |
| Public API/webhooks | None found | None found |

Because no public APIs exist, **export import (.xlsx/.csv) is the primary production ingestion
path today**; the webhook endpoints are ready for provider-native integrations
or an internal relay (see OPERATIONS.md). Fees above are live marketing claims —
verify before relying on them.

## License

Proprietary — internal tool.
