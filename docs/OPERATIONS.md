# Operations runbook

Audience: finance team, CBO, and whoever runs the server.

## Daily rhythm (5 minutes)

If the digest is on (`DIGEST_ENABLED=true`), the finance channel in ClickUp
gets a message every morning saying which of these need doing. Otherwise:

1. **Import the export** if any provider notifications arrived since the last
   sync (Payments → Import export). Upload the Skydo/Infinity file exactly as
   downloaded — `.xlsx` or `.csv`. The result screen shows how many
   auto-applied; withdrawals/failed credits are skipped, not errors.
2. **Review queue** (`/review`) — the engine left only judgment calls here.
   For each payment: check the ranked candidates, click **Accept** on the
   right invoice (or open the payment to allocate manually / mark orphan).
3. **Releases** (`/releases`, default tab "attention") — anything blocked,
   failing or dead. Usually empty.
4. **Dashboard glance** — review-queue count, unmatched count, overdue
   receivables (per currency), 30-day collections.

Everything else (unlocking, link minting, telling the client) is automatic.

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
2. Open the client → **Register an account** for each Skydo/Infinity virtual
   account they pay into. Payments into those accounts auto-attribute.
   If money already arrived into that account before you registered it, the
   portal re-checks those payments on the spot and tells you how many matched.
3. **Release to client (ClickUp)** on the same page: pick the List/Folder/Space
   whose chat channel the client is in and paste its id (the number after
   `/li/`, `/f/` or `/s/` in the ClickUp URL). Press **Check channel** — it
   finds (or creates) that channel and posts nothing. If the client works in
   tasks rather than chat, choose *Comment on a task* and give the task id.
   Make sure the ClickUp bot user is a member of the channel.
4. Optional: create their portal user (role `client`, linked to the client
   record) if they want the portal as well as ClickUp.
5. Tell the client: **always put the invoice number in the payment
   reference** — that's what makes reconciliation instant.

## Releases (telling the client their files are ready)

When an invoice is paid (or CBO manually unlocks a file), the portal writes a
*release* and a background worker posts the download links into the client's
ClickUp destination. Each release appears on its invoice and on `/releases`.

| Status | Meaning | What to do |
| --- | --- | --- |
| `pending` / `sending` | Queued / going out now | Nothing |
| `sent` | Posted to the client (live mode) | Nothing |
| `shadowed` | Shadow mode: composed (and posted to the internal shadow channel, if set) but **not** sent to the client | During rollout, compare with what you sent by hand |
| `blocked` | No destination saved for this client, or ClickUp API not configured | Save the client's destination — the release goes out automatically when you save |
| `failed` | ClickUp error that's worth retrying (rate limit, outage); retries on its own with backoff | Nothing, unless it keeps failing |
| `dead` | Gave up: token rejected (401/403), bad request, or retries exhausted | Fix the cause (token, bot not in channel), then **Retry now** |
| `skipped` | Automatic release is turned off for this client, or every file was already sent | Send manually, or use **Resend fresh links** |
| `cancelled` | Files were relocked (e.g. payment reversed) before it went out | Nothing |

- **Resend fresh links** (invoice page) posts new links for every unlocked file
  — use it when a client says a link expired. Old links keep working until
  they expire.
- Links last `RELEASE_LINK_TTL_HOURS` (default 7 days); a client can be given a
  different lifetime on its page.
- If the same invoice unlocks more files later, only the new files are sent.
- Turning a client's *Automatic release* off is the escape hatch for clients
  who must get files another way.

### Going from shadow to live

1. Run in `RELEASE_MODE=shadow` (default). Set every active client's
   destination. With `CLICKUP_SHADOW_CHANNEL_ID` set, each message lands in an
   internal channel exactly as the client would see it.
2. For each manual send CBO does, check the shadow message matched (right
   client, right channel, right files).
3. Set `RELEASE_MODE=live`, restart. Watch `/releases` for the first few days.
4. Rollback = set `RELEASE_MODE=shadow` (or `off`) and restart; nothing else
   changes.

## Finance digest

`DIGEST_ENABLED=true` posts once a day at `DIGEST_TIME` (`DIGEST_TZ`, default
Asia/Kolkata) to `CLICKUP_FINANCE_CHANNEL_ID`: review queue (with age),
unmatched payments, releases needing attention, overdue invoices per currency,
and the last 24 hours of activity. The dashboard's **Post today's finance
digest** button sends it on demand (or shows it on screen if no channel is
configured); `npm run digest` prints it.

## Payment ingestion paths

| Path | When | Notes |
| --- | --- | --- |
| Webhook | Automatic (provider or internal relay) | Zero-touch; response includes the recon outcome |
| Export import (.xlsx / .csv) | Daily/on-demand | Upload the provider's export as downloaded; title rows above the header, Indian number grouping and common date formats are handled; duplicates, withdrawals and failed credits are skipped |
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

-- releases needing a human
SELECT r.id, i.invoice_no, r.status, r.attempts, r.last_error
FROM releases r JOIN invoices i ON i.id = r.invoice_id
WHERE r.status IN ('blocked','failed','dead') ORDER BY r.id;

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
| `RELEASE_MODE` | shadow | `off` / `shadow` / `live` — see Releases |
| `RELEASE_LINK_TTL_HOURS` | 168 | Lifetime of links posted to clients |
| `RELEASE_MAX_ATTEMPTS` | 8 | Attempts before a release is dead |

## Troubleshooting

| Symptom | Diagnosis | Fix |
| --- | --- | --- |
| Webhook 401 "signature mismatch" | Secret mismatch between sender and env | Re-share secret; check for trailing whitespace/newlines in env |
| Webhook 401 "timestamp outside window" | Server clock skew (>5 min) | Install/verify NTP on both sides |
| Payment won't match despite right invoice | Check `match_candidates` for what the engine saw; common causes: reference typo > distance 2, amount below 20% floor, currency mismatch without FX data | Fix data or accept manually in review |
| Preview not watermarked | ffmpeg missing / font files absent | `ffmpeg -version`; install fonts-dejavu; re-upload |
| Upload fails silently | Body > 2 GB or disk full | Check logs for 413; free disk |
| Locked deliverable but invoice paid | Unlock happens in the allocation transaction — if it's still locked, the payment wasn't applied | Check allocations + audit_log for that invoice |
| Release `dead` with 401/403 | ClickUp token revoked/expired, or bot user lacks access | Replace `CLICKUP_API_TOKEN`, restart, **Retry now** |
| Release `dead` / `failed` with 404 | Channel deleted, or bot not a member | If the client has a location set, the cached channel is cleared and re-resolved automatically; otherwise fix the channel id on the client page |
| Import says "not a valid .xlsx" | File is old-format `.xls` or was opened and re-saved oddly | Re-download the export, or save as `.xlsx`/`.csv` |

## Disaster recovery

1. Stop the service.
2. Restore `data/portal.db` from the latest backup (see DEPLOY.md).
3. Restore `assets/` (clean + watermarked files).
4. Start; run `npm test` if unsure of integrity.
5. Reconcile any gap window: re-import provider CSVs for the missing dates
   (idempotent — duplicates are skipped).

RPO = your backup cadence; RTO ≈ minutes (single binary + DB + files).
