# Integration Notes — verified 2026-11-16

Primary-source research backing the automation roadmap. Full analysis: see the
research report in the project download folder. Facts below are load-bearing
for implementation decisions.

## Payment rails (receive side)

### Skydo (skydo.com) — batch-import provider
- RBI PA-CB framework; Currencycloud/Banking Circle/DBS/HDFC rails.
- Fees: $19 (≤$2k), $29 ($2k–$10k), 0.3% (> $10k) + 18% GST on fee; zero FX
  markup; min $50. Settlement **T+1..T+3 business days** (help centre), not
  the "<24h" marketing claim. Free instant FIRA per payment.
- **No public API, no webhooks** (developer.skydo.com 404; help centre empty
  on the topic). Ingestion = dashboard **Excel payment-report export** → our
  CSV importer. Email/WhatsApp notifications fire when funds arrive at the VA.
- Zoho Books two-way integration (10-min sync) is an indirect event source
  only if the agency keeps books in Zoho.

### Infinity (infinityapp.in) — CSV now, ask about webhooks
- Scalifi Wealth Pvt Ltd, YC W24; AD-I partner-bank model. Flat 0.5% per
  incoming payment (GST-inclusive); cards via QuickLinks 5% (min $5). Settles
  ~24h after arrival at Infinity. Free auto-FIRA.
- Public API + Standard Webhooks (HMAC-SHA256, `webhook-signature` header)
  exist at docs.infinityapp.in — **but documented scope is the payouts
  product** (wallet funding, payees, `deposit.created`). Receive-side (FIRA)
  coverage for India merchants is **unconfirmed** → action: email
  support@infinityapp.in. Until confirmed: dashboard "Export transactions" CSV.

## ClickUp — release automation mechanism (phase 1) — **built in v1.1**

> Implemented in `src/integrations/clickup.js` + `src/lib/release.js` per the
> notes below (no-Bearer token, location find-or-create, `text/md` messages,
> signed link as markdown, task-comment fallback, shadow mode). Tested against
> a local fake of these endpoints; **not yet exercised against the real
> workspace** — the first shadow-mode run with a real token is that check.
> Response bodies are parsed defensively (`data.id` or `id`) because the v3
> reference doesn't document them.

- **v3 Chat API is public but experimental** ("subject to change at any
  time"). Auth: personal token `pk_...` in `Authorization` header **without**
  Bearer prefix (sending Bearer fails with OAUTH_019).
- Key endpoints (base `https://api.clickup.com`):
  - `GET  /api/v3/workspaces/{wid}/chat/channels` — list channels
  - `POST /api/v3/workspaces/{wid}/chat/channels/location` — **find-or-create
    the channel tied to a Space/Folder/List** (200 existing / 201 new) →
    idempotent channel resolution per project
  - `POST /api/v3/workspaces/{wid}/chat/channels/{cid}/messages` — post
    message; body `{ type:"message", content:"…", content_format:"text/md" }`,
    max 40k chars. **No file attachments via API** (open feature request) →
    our signed link as a markdown link is the correct pattern.
  - `POST /api/v3/workspaces/{wid}/chat/messages/{mid}/replies` — thread reply
- Rate limits per token/plan: 100 req/min (Free/Core/Business), 1k (Business
  Plus), 10k (Enterprise). Our load is trivial.
- Plan floor: **Core** ($9/member/mo annual) — Free Chat is capped at 1,000
  messages workspace-wide (non-resetting). Guests in channels: Core 5+2/member
  seats. Business only needed for Chat-automation webhook triggers — our
  direct-API design does not need it.
- Fallbacks if the experimental API regresses: task comments
  (`POST /api/v2/task/{task_id}/comment`), task attachments
  (`POST /api/v2/task/{task_id}/attachment`), ClickUp Automation "Send a
  channel message" (Business+ for webhook trigger). Outbound webhooks
  (`taskCommentPosted` etc.) can shadow-run-compare manual vs auto releases.
- Implementation posture: single module, pinned channel IDs, bot-style user
  invited to each project channel, token as CLICKUP_API_TOKEN env var.

## Frame.io V4 — the replica target (phase 2)

- Pricing (frame.io/pricing, 2026-11-16): Free (2 members/2GB/2 projects);
  **Pro $15/member/mo** (max 5 seats, 2TB+2TB/member) — the tier whose gate
  list defines our MVP: passphrase, expiry, download/comment toggles, branded
  shares, 4K, 1 watermark template. Team $25 (restricted projects, internal
  comments). Enterprise: session/forensic watermark, DRM, SSO.
- Reviewers are always free and unlimited (share-link only, no login) — our
  client model must match this: no client accounts, links + name/email
  identification on first comment.
- **V4 dropped DaVinci Resolve integration** (V3 had it) → marker-EDL/XML
  export from our replica is a real wedge (agency grades in Resolve).
- Approval in Frame.io is just a metadata Status field (Needs Review / In
  Progress / Approved); we will make it an explicit per-version approve /
  request-changes action with an audit log feeding the unlock engine.
- **FreeFrame (MIT, github.com/Techiebutler/freeframe)** already implements
  ~70% of our MVP list (timecoded comments, annotations, HLS, version
  compare, share-link security, Resolve EDL/FCPXML/Premiere XML export).
  → **Audit-before-build: one-day evaluation before writing code.**
- Architecture decision: build as a **separate service in the same product
  family**, sharing this repo's link-signing/crypto/audit libraries; start as
  its own development conversation after the ClickUp release automation ships.

## Refrens — later, poll-or-import class

- REST API exists (refrens.com/api/docs, JWT) but must be **enabled by
  support per account** and invoice-creation-via-API carries an undisclosed
  fee; **no public webhooks**. Domestic collections via Cashfree; intl
  collection 1.5% (max $60) bank / ~4% cards / 1.8% escrow (Tazapay rails).

## Praper Media context (public footprint)

- ~100–110 people, Mohali; ~₹8cr ARR; 95% overseas revenue (80–85% US);
  CBO = client-business team (Ashutosh Gupta, CBO).
- Verified stack: **ClickUp for all project communication (client-visible
  channels), Dropbox for file exchange, Premiere/AE, Resolve for grading.**
  No Frame.io in public materials — review happens inside ClickUp today, so
  the replica is an upgrade, not a rip-and-replace.
- Billing model: monthly retainers / per-project quotes; payment rail not
  publicly disclosed.

## Open questions (none block phase 1)

1. Infinity receive-side webhook/API access? (support email pending)
2. Agency's actual ClickUp plan tier + guest setup? (Decides chat vs
   task-comment destination per client; both are supported.)
3. Refrens API enablement + API fee schedule?
4. Filestage/Krock exact pricing (pages blocked); Vimeo pricing mid-migration.
