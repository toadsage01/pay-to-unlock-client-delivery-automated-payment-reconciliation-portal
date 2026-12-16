# Security

## Threat model

| # | Threat | Control |
| --- | --- | --- |
| 1 | Forged payment notification (attacker unlocks videos without paying) | HMAC-SHA256 webhook signature over `timestamp.body`, constant-time compare, per-provider secrets |
| 2 | Replay of a captured valid webhook | ±300s timestamp window **and** unique `event_id` (blocks in-window replays and provider retries) |
| 3 | Duplicate payment allocation (double-apply) | DB `UNIQUE(provider, provider_payment_id)` + transactional status machine + idempotent `processPayment` |
| 4 | Stolen clean asset URL | Tokens are HMAC-signed, expiring (1h portal / 24h staff), stored **hashed**, revocable; clean files live outside the web root and are never served by path |
| 5 | Privilege escalation | RBAC matrix per role; every mutating route checks a specific permission; client portal rows are scoped by `client_id` |
| 6 | Session hijacking | HttpOnly + SameSite=Lax (+Secure in prod) cookies, 8h expiry, server-side session store, logout-everywhere on lockout |
| 7 | CSRF | Per-session token required on every state-changing POST (webhooks exempt — they authenticate via HMAC, not cookies). Multipart forms carry it in the action URL query since their bodies are streamed (the app logs only the path; reverse-proxy access logs may record the query — the token is session-bound and dies with the session) |
| 8 | Credential stuffing / brute force | Per-user+IP rate limit (default 10/15min) with account lockout and session invalidation |
| 9 | Password DB leak | scrypt (N=2^15, r=8, p=1, 64 MiB) with per-user salt |
| 10 | 2FA bypass | TOTP (RFC 6238, ±1 step window); 2FA failures count toward lockout |
| 11 | XSS | Server-side escaping everywhere; strict CSP (`default-src 'none'`); no innerHTML usage |
| 12 | Clickjacking | `X-Frame-Options: DENY` + `frame-ancestors 'none'` |
| 13 | MIME sniffing | `X-Content-Type-Options: nosniff` |
| 14 | Path traversal on uploads/downloads | `streamFile` normalises and must resolve inside the assets root; filenames sanitised in Content-Disposition |
| 15 | Oversized payloads | 10 MB JSON/form, 2 GB video upload, 20 MB CSV caps (413) |
| 16 | Insider mistake / fraud | Immutable audit log (actor, action, before/after JSON, IP) on every state change; manual unlocks require a reason and are flagged in the audit feed |
| 17 | Secret reuse across subsystems | Independent HKDF subkeys derived from three separate root secrets (session / webhook / link) |
| 18 | Timing side channels | `crypto.timingSafeEqual` for signatures, CSRF tokens, TOTP codes |
| 19 | Download link leaks via the release log | Links in ClickUp messages are minted at send time; the DB keeps only token hashes and a redacted message preview; failed attempts' links are revoked; relock revokes all |
| 20 | Wrong client receives files | Destination is per client and audited (`release.settings_update`); shadow mode allows verification before live; the bot posts only to channels it has been invited to |
| 21 | Pre-payment access to non-video files | Non-video deliverables have no preview; legacy preview==clean rows are refused while locked |
| 22 | Hostile spreadsheet upload | `.xlsx` reader caps each part (64 MB inflated) and rows (100k), does no DTD/entity expansion, 20 MB upload cap |

## Secrets

All secrets come from env (`.env` in dev, real secret manager in prod):

| Secret | Used for | Rotation |
| --- | --- | --- |
| `SESSION_SECRET` | HKDF root for session subkey | Rotating logs everyone out |
| `LINK_SIGNING_KEY` | HKDF root for webhook-verify + link-signing subkeys | Rotating invalidates outstanding links + webhook relay must be updated |
| `ASSET_ENCRYPTION_KEY` | HKDF root for asset-at-rest subkey | Reserve for at-rest encryption rollout |
| `SKYDO_WEBHOOK_SECRET` / `INFINITY_WEBHOOK_SECRET` | Provider-side webhook HMAC | Rotate at provider + here |
| `BOOTSTRAP_ADMIN_PASSWORD` | First-boot admin only | Change after first login; rotate by env + restart |
| `CLICKUP_API_TOKEN` | Personal token of a dedicated bot user (not a person's account) — can post wherever that user is a member | Regenerate in ClickUp → update env → restart; dead releases can then be retried |

Generate with:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Production fail-fast:** `config.js` refuses to start with missing/short
secrets when `NODE_ENV=production`.

## Hardening checklist for deployment

- [ ] `NODE_ENV=production` (enables HSTS, Secure cookies, fail-fast secrets)
- [ ] TLS termination in front (nginx/Caddy); HTTP→HTTPS redirect
- [ ] `.env` mode `600`, owned by the service user; never committed
- [ ] Change the bootstrap admin password immediately after first login
- [ ] Enable TOTP 2FA for every staff account (per-user `totp_secret`)
- [ ] Restrict `/webhooks/*` at the edge to known relay/provider IPs if possible
- [ ] Backups: `data/portal.db` + WAL (see OPERATIONS.md) + assets directory
- [ ] Monitor: alert on `webhook_events.status='rejected'` spikes and
      `payments.status='orphan'` growth
- [ ] Keep ffmpeg and Node.js patched (both are in the trust boundary —
      ffmpeg processes uploaded media)

## What is deliberately NOT exposed

- The portal never serves `assets/clean/*` by path — only via signed tokens
  after an unlock, with the deliverable verified unlocked at download time.
- Webhook raw bodies are stored capped (20 KB) and only for audit/forensics.
- Error pages in production hide stack traces; JSON errors collapse to
  `"internal error"`.

## Incident response quick reference

| Symptom | First action |
| --- | --- |
| Suspicious webhook accepted | `webhook_events` → find by event_id; payment → set `orphan`, relock affected invoices (`relock()`), rotate provider secret |
| Clean file leaked | `asset_links` → revoke tokens; rotate `LINK_SIGNING_KEY`; audit `download_events` for anomalies |
| Staff account compromise | Disable user (`status='disabled'`), `destroyUserSessions`, force password + TOTP reset, review `audit_log` for the actor |
| Wrong auto-apply shipped | Allocations are audited; reverse by moving allocation + `relock` + invoice status correction, then tighten `RECON_AUTO_APPLY_THRESHOLD` if needed |
