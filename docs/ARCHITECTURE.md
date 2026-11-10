# Architecture

## Design goals

1. **No silent errors.** Money state changes are transactional, idempotent, and
   audit-logged. A payment can never double-apply; a failed webhook never
   half-ingests.
2. **Provider-agnostic.** Skydo and Infinity have no public APIs today; the
   system must work with CSV exports and manual entry now, and adopt webhooks
   later with zero engine changes.
3. **Human-in-the-loop only where judgment is needed.** High-confidence
   matches auto-apply; genuine ambiguity goes to a review queue with ranked
   candidates — not a blank form.
4. **Zero runtime dependencies.** Node.js core modules only (`node:http`,
   `node:sqlite`, `node:crypto`, `node:child_process` for ffmpeg). No npm
   supply chain, no build step, no lockfile drift.

## Data model

```
clients 1──* virtual_accounts        (provider VA → client attribution)
clients 1──* invoices 1──* deliverables 1──* unlocks / download_events / asset_links
payments *──1 virtual_accounts (nullable)   (normalised across providers)
payments 1──* allocations *──1 invoices     (many-to-many: partials, grouped)
payments 1──* match_candidates              (every suggestion, accepted or not)
webhook_events                             (ingestion audit + idempotency)
audit_log                                  (immutable who-did-what)
users / sessions                           (staff + client portal logins)
```

All amounts are **integer minor units** (paise/cents) with an explicit
currency column. Never floats. FX is stored as a rate alongside the settled
INR value.

### State machines

**Invoice:** `draft → sent → partially_paid → paid → overpaid`
(closed set also includes `void`, `uncollectible`). `paid_at` is set once,
on the first transition to `paid`.

**Deliverable:** `locked → unlocked` (+ `relock` on payment reversal, which
also revokes every signed link). Transitions are audited with
actor/reason/timestamp; unlocks record whether they were automatic
(`invoice_paid` / `invoice_overpaid`) or manual.

**Payment:** `unallocated → (matched|review|orphan) → allocated`.
Duplicate provider events never create a second row
(`UNIQUE(provider, provider_payment_id)` + `webhook_events.event_id`).

## Ingestion paths

| Path | Auth | Idempotency |
| --- | --- | --- |
| `POST /webhooks/:provider` | HMAC-SHA256 over `timestamp.body` + ±5 min window | event-id + provider payment id |
| CSV import (Payments → Import CSV) | staff session + CSRF + RBAC `payment.import` | provider payment id |
| Manual entry | staff session + CSRF + RBAC `payment.manual` | generated id; always starts in review |

All three converge on the same `insertPayment` normalisation and the same
reconciliation engine.

## Reconciliation engine

`processPayment(paymentId)` runs inside one SQLite transaction:

1. **Build candidates** (`buildCandidates`) — ordered cascade, each stage only
   runs if the previous produced nothing actionable:
   - **S1 reference-driven.** Exact open-invoice reference wins outright and
     suppresses fuzzy interpretations (sequential invoice numbers are
     edit-distance-1 apart — a known real-world trap). Exact reference to a
     *closed* invoice → review candidate ("possible duplicate payment").
     Fuzzy/contains hits compete by amount-fit.
   - **S2 VA + exact amount** (payment currency = invoice currency).
   - **S3 subset-sum** across the client's open invoices (grouped payment),
     emitted as a single composite candidate carrying the full allocation plan.
   - **S4 partial** (≥20% of an open invoice, same currency) — review tier.
   - **S5 amount + unique client-name attribution** (no VA, name ≥ 0.85
     similarity, unique exact-amount match).
2. **Score & persist.** Every candidate is written to `match_candidates`
   (audit), with confidence and a JSON "why" detail.
3. **Decide.** Best candidate ≥ 0.90 and not ambiguous → `applyMatch`
   (auto). Ambiguity = second candidate within 0.05 confidence AND comparable
   amount-fit rank. Otherwise → review queue (0.70–0.90) or orphan.

### Amount handling

- **Tolerance band:** `max(200 minor units, 0.5%)` absorbs FX rounding and
  provider fee deductions.
- **Overpayment:** allocate capped at outstanding; remainder stays on the
  payment; invoice marked `overpaid`.
- **Partial:** allocation records the received amount; invoice →
  `partially_paid`; deliverables stay locked.
- **Cross-currency:** payment value is converted to INR via `settled_inr` or
  `fx_rate` when comparing against INR invoices.

### Confidence table

| Rule | Confidence | Outcome |
| --- | --- | --- |
| exact_ref (+amount fit) | 0.98–0.99 | auto |
| va_client_amount | 0.95 | auto |
| ref_contains / ref_fuzzy (amount fit) | 0.93–0.94 | auto |
| exact_ref_overpay | 0.92 | auto (capped) |
| subset (unique) | 0.91 | auto (composite) |
| exact_ref_partial (≥20%) | 0.91 | auto (partial) |
| amount_client (unique name) | 0.91 | auto |
| ref_fuzzy_overpay / partial | 0.89–0.90 | auto/review boundary |
| partial (no reference) | 0.75 | review |
| ref_paid_invoice / tiny payment | 0.70–0.75 | review |

Thresholds live in env (`RECON_*`) — the finance team can tighten or loosen
without a deploy.

## Pay-to-unlock flow

1. **Upload:** staff upload the master → stored outside the web root
   (`assets/clean/`), ffmpeg burns a diagonal `PREVIEW — NOT FOR CLIENT USE`
   watermark + timecode into `assets/watermarked/`. Deliverable row created
   `locked`.
2. **Client portal:** watermarked preview streams (range requests supported);
   clean path 404s while locked.
3. **Unlock:** automatic when an invoice reaches `paid`/`overpaid`
   (inside the same transaction as the allocation), or manual by CBO/finance
   (audited, reason required).
4. **Download:** client POSTs → portal mints an HMAC-signed token
   (`deliverableId.expiry.random.sig`), stored **hashed**; GET streams the
   clean file, records a `download_event`, and enforces expiry/revocation.
   Tokens: 1h from portal, 24h staff-issued; relock revokes all.

## Webhook security

- HMAC-SHA256 over `${timestamp}.${rawBody}` (constant-time compare)
- ±300s timestamp window (configurable) — rejects replays
- `event_id` uniqueness — blocks replays *inside* the window and provider
  retries
- Every event (valid or rejected) recorded in `webhook_events` with payload
  hash + raw body (capped) for forensics
- Providers authenticate with per-provider secrets (`SKYDO_WEBHOOK_SECRET`,
  `INFINITY_WEBHOOK_SECRET`), HKDF-derived portal key as fallback for the
  relay/internal path

## Testing

42 tests (node:test): money/util, auth (scrypt, TOTP, lockout), reconciliation
(15 scenarios incl. fuzzy traps, subset, overpay, cross-currency, idempotency),
and HTTP integration (webhook security, CSRF, RBAC, the full
upload→lock→pay→unlock→download flow, CSV imports for both providers, manual
unlock + relock revocation). Integration tests boot a real server on a random
port against a throwaway DB.

## Known limitations

- Single-process deployment (SQLite WAL). Horizontal scale-out needs a queue
  + Postgres migration; the module boundaries (`providers/`, `lib/recon.js`)
  are designed for that move.
- Non-video deliverables are not watermarked (preview = clean file); the
  pipeline is video-first by design.
- No email notifications yet (review-queue digest is the obvious next step).
