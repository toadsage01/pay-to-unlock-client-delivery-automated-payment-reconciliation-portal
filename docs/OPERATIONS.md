# Operations runbook

Audience: finance team, CBO, and whoever runs the server.

## Daily rhythm (5 minutes)

1. **Review queue** (`/review`) — the engine left only judgment calls here.
   For each payment: check the ranked candidates, click **Accept** on the
   right invoice (or open the payment to allocate manually / mark orphan).
2. **Dashboard glance** — review-queue count, unmatched count, overdue
   receivables, 30-day collections.
3. **Import CSV** if any provider notifications arrived since the last sync
   (Payments → Import CSV). The result screen shows how many auto-applied.

Everything else (unlocking, link minting, client access) is automatic.

## Review-queue decision guide

| You see | It means | Do this |
| --- | --- | --- |
| Candidate `ref_paid_invoice` | Reference names an invoice that is already paid/void — likely duplicate payment | Verify with provider dashboard; if truly duplicate, mark orphan and hold as client credit |
| Candidate `partial` (no reference) | Money arrived, no invoice cited, less than an open invoice's balance | Confirm with the client or statement; accept the candidate or allocate manually |
| Two candidates within ~5% confidence | Genuine ambiguity (sequential invoice numbers, same amounts) | Check the narration/payer details on the payment page; pick the right one |
| No candidates (orphan) | Nothing in the system matches | Ask: is it an advance? a new client? wrong account? Create/assign accordingly, or leave orphaned — it stays visible |

Every accept/reject is audit-logged with your account.

## Manual unlock (use sparingly)

`Invoice → Deliverables → Manual unlock`. Requires a reason; audited.
Legitimate cases: client paid out-of-band and the payment can't be reconciled
yet; contractual milestone release. **The engine never requires this for a
matched, paid invoice** — if you're clicking it regularly, something in the
payment ingestion is wrong; investigate that instead.

## Client onboarding

1. **Clients → Add client** (name, currency they're billed in).
2. Get their dedicated VA details from the Skydo/Infinity dashboard and
   register the VA number(s) in the system (via SQL today; per-client VA
   management screen is on the roadmap). Payments into that VA auto-attribute.
3. Create their portal user (role `client`, linked to the client record) and
   share credentials securely.
4. Tell the client: **always put the invoice number in the payment
   reference** — that's what makes reconciliation instant.

## Payment ingestion paths

| Path | When | Notes |
| --- | --- | --- |
| Webhook | Automatic (provider or internal relay) | Zero-touch; response includes the recon outcome |
| CSV import | Daily/on-demand | Export from provider dashboard; duplicate rows skipped |
| Manual entry | Rare (bank-side credit, corrections) | Always lands in review — a human confirms before it applies |

## Issuing a clean file to staff (internal review)

Invoice → deliverable → **Get clean link** → 24-hour signed URL. The link is
download-audited. Do not copy files out of `assets/` directly — that bypasses
the audit trail.

## TOTP 2FA setup (per staff user)

1. Admin generates a secret for the user (base32, 20 bytes).
2. User adds it to any authenticator app
   (`otpauth://totp/Portal:email?secret=<base32>&issuer=Portal`).
3. Admin sets `totp_enabled=1` for the user; next login asks for the code.

(Management UI for this is roadmap; today it's a one-line SQL — see below.)

```sql
-- generate a secret
node -e "console.log(require('crypto').randomBytes(20).toString('base32'))"
-- enable for a user
UPDATE users SET totp_secret='<base32>', totp_enabled=1 WHERE email='finance@example.com';
```

## Common tasks (SQL)

```sql
-- review queue
SELECT p.id, p.provider, p.payer_name, p.payer_reference, p.amount, p.currency
FROM payments p WHERE p.status IN ('review','orphan') ORDER BY p.id DESC;

-- unreconciled payments older than 7 days
SELECT * FROM payments WHERE status IN ('unallocated','review','orphan')
  AND payment_date < date('now','-7 days');

-- who downloaded what
SELECT d.downloaded_at, c.name, dl.title, d.ip
FROM download_events d
JOIN deliverables dl ON dl.id = d.deliverable_id
JOIN clients c ON c.id = d.client_id
ORDER BY d.id DESC LIMIT 50;

-- manual unlocks in the last 30 days (governance check)
SELECT a.occurred_at, a.actor_label, d.title
FROM audit_log a JOIN deliverables d ON d.id = a.entity_id
WHERE a.action = 'deliverable.manual_unlock'
  AND a.occurred_at > datetime('now','-30 days');
```

## Tuning the engine (env, restart to apply)

| Variable | Default | Effect |
| --- | --- | --- |
| `RECON_AUTO_APPLY_THRESHOLD` | 0.90 | Raise to 0.95 for maximum caution; lower to 0.85 to auto-apply more |
| `RECON_REVIEW_THRESHOLD` | 0.70 | Below this = orphan instead of review |
| `RECON_TOLERANCE_ABS` | 200 | Absolute minor-unit tolerance for FX/fee differences |
| `RECON_TOLERANCE_REL` | 0.005 | Relative (0.5%) tolerance |
| `WEBHOOK_MAX_AGE_SECONDS` | 300 | Replay window for webhook timestamps |
| `ASSET_LINK_TTL_SECONDS` | 86400 | Staff-issued clean-link lifetime |

## Troubleshooting

| Symptom | Diagnosis | Fix |
| --- | --- | --- |
| Webhook 401 "signature mismatch" | Secret mismatch between sender and env | Re-share secret; check for trailing whitespace/newlines in env |
| Webhook 401 "timestamp outside window" | Server clock skew (>5 min) | Install/verify NTP on both sides |
| Payment won't match despite right invoice | Check `match_candidates` for what the engine saw; common causes: reference typo > distance 2, amount below 20% floor, currency mismatch without FX data | Fix data or accept manually in review |
| Preview not watermarked | ffmpeg missing / font files absent | `ffmpeg -version`; install fonts-dejavu; re-upload |
| Upload fails silently | Body > 2 GB or disk full | Check logs for 413; free disk |
| Locked deliverable but invoice paid | Unlock happens in the allocation transaction — if it's still locked, the payment wasn't applied | Check allocations + audit_log for that invoice |

## Disaster recovery

1. Stop the service.
2. Restore `data/portal.db` from the latest backup (see DEPLOY.md).
3. Restore `assets/` (clean + watermarked files).
4. Start; run `npm test` if unsure of integrity.
5. Reconcile any gap window: re-import provider CSVs for the missing dates
   (idempotent — duplicates are skipped).

RPO = your backup cadence; RTO ≈ minutes (single binary + DB + files).
