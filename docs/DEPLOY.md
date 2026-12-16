# Deployment

## Requirements

- **Node.js ≥ 24** (`node:sqlite` is required; verify with
  `node -e "require('node:sqlite')"`)
- **ffmpeg + ffprobe** on `PATH` (watermarking + probing)
- ~2 GB RAM for upload processing; disk for SQLite + media
- TLS terminator (nginx, Caddy, or a cloud LB) — the app itself is HTTP

## Install

```bash
git clone <this-repo> /srv/portal
cd /srv/portal

# no npm install — zero dependencies by design
cp .env.example .env
node scripts/fill-secrets.js   # or: npm run secrets — generates the 3 hex keys
chmod 600 .env
$EDITOR .env                   # set NODE_ENV=production, BASE_URL, admin credentials
```

> In **development** you can skip all of that: the app auto-generates missing
> or placeholder secrets on first boot and persists them to `.env` (mode 600).
> In **production** it refuses to start until real secrets are set.
> Secrets belong only in `.env` (gitignored) — never in source files.

Minimum production `.env`:

```ini
NODE_ENV=production
PORT=3000
BASE_URL=https://portal.example.com
SESSION_SECRET=<64 hex — from fill-secrets.js>
LINK_SIGNING_KEY=<64 hex — from fill-secrets.js>
ASSET_ENCRYPTION_KEY=<64 hex — from fill-secrets.js>
BOOTSTRAP_ADMIN_EMAIL=cbo@yourcompany.com
BOOTSTRAP_ADMIN_PASSWORD=<strong>
DB_PATH=data/portal.db
ASSET_LINK_TTL_SECONDS=86400
```

Generate secrets:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Reverse proxy (nginx)

```nginx
server {
  listen 443 ssl http2;
  server_name portal.example.com;

  # certs...

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 2g;     # video masters
    proxy_read_timeout 300s;     # watermarking can take a while on big files
  }
}
```

## systemd unit

`/etc/systemd/system/portal.service`:

```ini
[Unit]
Description=Pay-to-unlock reconciliation portal
After=network.target

[Service]
User=portal
Group=portal
WorkingDirectory=/srv/portal
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
# hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/srv/portal/data /srv/portal/logs /srv/portal/uploads /srv/portal/assets
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now portal
curl -s http://127.0.0.1:3000/healthz   # {"ok":true}
```

## First boot

1. Log in as the bootstrap admin, **change the password immediately**,
   enable TOTP (see OPERATIONS.md).
2. Create staff users (finance, CBO, viewer) and client portal users.
3. Register clients + their virtual account numbers
   (Skydo/Infinity dashboards → the VA each client pays into).
4. Create the first invoice and upload a deliverable to validate the
   watermarking pipeline end-to-end (a 1-minute MP4 is enough).

## Ingestion wiring

### Export import (.xlsx / .csv — works today, no provider support needed)

Skydo dashboard → download the payment report (Excel is fine) → Portal →
Payments → Import export. Same for Infinity (transactions export). Re-importing
the same file is safe (duplicates skipped).

### ClickUp release automation (v1.1)

1. Create a dedicated ClickUp user for the portal (e.g. "Praper Delivery Bot"),
   generate its personal token (Settings → Apps → API token, `pk_…`).
2. Invite that user to each client channel it should post in.
3. Env: `CLICKUP_API_TOKEN`, `CLICKUP_WORKSPACE_ID`, optional
   `CLICKUP_SHADOW_CHANNEL_ID` / `CLICKUP_FINANCE_CHANNEL_ID`, keep
   `RELEASE_MODE=shadow` for the first run. Outbound HTTPS to
   `api.clickup.com` must be allowed from the server.
4. In production, `RELEASE_MODE=live` refuses to boot without the token and
   workspace id.

Recommended rhythm: end of each business day (IST) + on-demand. The import
screen shows auto-applied vs review counts immediately.

### Webhooks (ready when providers offer them, or via relay today)

Endpoint: `POST https://portal.example.com/webhooks/skydo`
(or `/webhooks/infinity`)

Headers:
```
Content-Type: application/json
X-Portal-Timestamp: <unix seconds>
X-Portal-Signature: <hex HMAC-SHA256 of "${timestamp}.${body}" with the shared secret>
X-Portal-Event-Id: <unique id>
```

Body:
```json
{
  "type": "payment.credited",
  "event_id": "skydo-evt-123",
  "data": {
    "payment_id": "SKY-88123",
    "va_number": "SKY-EUR-88012345",
    "amount": "4500.00",
    "currency": "EUR",
    "payer_name": "Acme Studios GmbH",
    "payer_reference": "INV-2026-00001",
    "settled_inr": "418950.00",
    "fx_rate": "93.1",
    "fee": "19.00",
    "payment_date": "2026-11-10",
    "payer_country": "DE",
    "fira_ref": "FIRA-99182"
  }
}
```

Responses: `201` created (+ `recon` outcome), `200` duplicate/ignored,
`401` bad signature/timestamp, `422` validation failed (detail included).

If you build an internal relay (e.g. parsing provider notification emails and
re-signing them with `SKYDO_WEBHOOK_SECRET`), the portal treats it exactly
like a provider-native webhook. Keep the relay's signing secret separate per
provider.

## Upgrades

```bash
cd /srv/portal
sudo systemctl stop portal
git pull --ff-only
node --test --test-concurrency=1 "test/unit/*.test.js"   # optional pre-flight
sudo systemctl start portal
```

Schema migrations are additive and run automatically on boot
(`SCHEMA_VERSION` in the `meta` table). **Always take a DB backup first.**

Upgrading to 1.1 (schema v3): new tables only; existing data untouched.
`RELEASE_MODE` defaults to `shadow`, so nothing is sent to clients until you
switch it to `live`. Invoices already unlocked before the upgrade get no
automatic release; use **Send links to client** on the invoice if needed.

## Backups

```bash
# consistent snapshot (WAL-aware)
sqlite3 data/portal.db ".backup '/backup/portal-$(date +%F).db'"
# plus the media
tar czf /backup/assets-$(date +%F).tgz assets/ uploads/
```

Nightly cron + offsite copy. Restore = stop service, replace `data/portal.db`
and `assets/`, start. Test the restore path quarterly.

## Monitoring

- `GET /healthz` — liveness (no auth, no info)
- JSON logs (`logs/app.log` + stdout): alert on `level:error`
- Watch metrics: review-queue depth, orphan count, webhook rejects
- Disk: `assets/` grows with every deliverable (clean + preview)
