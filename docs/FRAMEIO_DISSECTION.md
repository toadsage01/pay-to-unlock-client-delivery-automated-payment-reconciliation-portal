# Frame.io dissection — verified architecture facts (public sources)

Research date: 2026-11-16. Public engineering sources only (blogs, docs,
talks, job posts, HTTP headers). Every claim carries its source class:
[blog] / [devdocs] / [jobpost] / [headers] / [talk].

## Backend

- **Elixir monolith on PostgreSQL + Redis + OpenSearch, on AWS.** The entire
  backend + API was rewritten from scratch in Elixir in 2018 with the DB
  migrated to PostgreSQL [blog: blog.frame.io/2018/12/20/year-in-review-2018].
  Corroborated by `server: Cowboy` headers on api.frame.io and
  accounts.frame.io [headers], an Adobe job post listing "Elixir, Postgres,
  OpenSearch, Redis, and AWS on the backend" [jobpost], and a Senior Backend
  Engineer interview [secondary].
- **Public API is REST + JSON:API-style `{data}` envelopes with `include=`
  composition** (`https://api.frame.io/v4/...`, `api-version: 4.0` header)
  [devdocs + headers]. No public GraphQL; the front end talks GraphQL/Apollo
  internally [jobpost: "React, Next.js, Apollo Client, TypeScript, GraphQL
  Codegen, Styled Components"].
- 2018 scale markers: 12.4M assets / 5.6 PB, 8.8M comments, 3B API
  requests, 1.3M transcode tasks, 421 deploys [blog].

## Front end + auth

- `app.frame.io` is **Next.js (App Router / RSC) on Vercel** (`server:
  Vercel`, `x-vercel-id`, RSC `vary` headers, deployment label
  `frameio-next-web-app-801-0`) [headers]; Vercel case study confirms Edge
  Network, skew protection, preview deploys, "performance is a feature"
  [blog: vercel.com/customers/frameio-never-drop-the-illusion].
- `accounts.frame.io` is a **separate Elixir/Phoenix service** (Cowboy,
  `_auth_key` Guardian-style JWT session, Adobe IMS SSO via imslib) [headers].
- V4 API auth: Adobe IMS OAuth 2.0 (server-to-server `client_credentials`,
  user flows incl. PKCE; ~1h bearer tokens + refresh) [devdocs].

## Storage + delivery (the part to copy exactly)

- **All media in S3; clients upload directly via presigned multipart URLs**
  (~25 MB default part size, parts ≤10,000, PUT with `x-amz-acl: private`;
  buckets use **S3 Transfer Acceleration**:
  `frameio-uploads-*.s3-accelerate.amazonaws.com`) [devdocs]. The app never
  proxies media bytes.
- **CDN is CloudFront** (`assets.frame.io` → `server: CloudFront`) [headers].
- **Upload lifecycle is an explicit state machine**:
  `created → uploaded → transcoded/ready`, with a `file.ready` webhook when
  all transcodes finish [devdocs].
- **Rendition ladder** per file: `original` (signed URL), `high_quality`
  (up to 2160p), `efficient` (smallest, mobile), legacy 180p, **HLS manifest**
  for the streaming player, **WebP scrub-sheet sprite** for scrubbing,
  `thumbnail` (≤540px PNG, watermarked per account settings) [devdocs].
  Signed URLs are temporary — clients must re-request.
- Transcoder tech itself: not publicly named (Elastic Transcoder vs
  MediaConvert vs custom fleet — unknown) [not-found].

## The comment model (frame-denominated — the load-bearing design)

Exact public V4 fields [devdocs: comments/create + glossary]:
- `text`; `timestamp` = **frame number, not seconds** ("Despite the name,
  the field holds a frame number"); API also accepts timecode strings like
  `00:00:02:12` via `timestamp_as_timecode`.
- `duration` in frames (range comments); `anchor {x,y}` **normalized 0–1**
  overlay position; `annotation` = stringified JSON geometry; `page` (PDFs);
  `mentions`, `links`, `attachments` (≤6 via presigned S3); `completed`,
  `completed_at`, `completer_id`.
- **Frame accuracy is computed client-side** from the asset's frame rate;
  the server just stores integers. Store frames, render timecodes.

## Shares (review links) as first-class resources

Per-share toggles [devdocs: shares/create]: `commenting_enabled`,
`downloading_enabled`, `captions_enabled`, `drm_enabled`,
`forensic_watermark_enabled`, passphrase, expiration, `enabled`,
`show_all_asset_versions`. Watermark burn-in is applied per-viewer for
external reviewers (TPN-style) [devdocs + C2C post].

## Webhooks (copy the mechanics)

- HMAC-SHA256 signature: `X-Frameio-Signature: v0=...` over
  `v0:timestamp:body` + `X-Frameio-Request-Timestamp` [devdocs].
- Delivery: 3 attempts total, exponential backoff starting 15s; 4xx/429/500
  never retried; >5s timeout retried [devdocs].
- Payload is deliberately thin: `{type, resource{id,type}, account,
  workspace, project, user}` — "no additional information beyond the
  resource ID" [devdocs].
- Limits: 1,000/min, 20,000/hr per account — over-limit events are
  **dropped, not queued** [devdocs].
- Events: `file.created/upload.completed/ready/updated/deleted/versioned`,
  `comment.*` (incl. `comment.completed`), `share.*` (incl.
  `share.viewed`), `metadata.value.updated`, `collection.*`, etc.

## V3 → V4 platform changes

- Teams → **workspaces**; monolithic "asset" split into **files, folders,
  version stacks**; comments, attachments, metadata, permissions became
  first-class resources [devdocs: migration guide].
- V4: Collections (dynamic saved views), unified player across file types,
  new metadata framework, support for images/design/PDF [Adobe announcement
  + blog]. Announced 2024-04, GA 2024-10.

## Camera to Cloud (C2C)

- Devices (Teradek/RED/ARRI/Sound Devices) push low-bandwidth H.264 proxies
  with matching timecode over LTE; clips appear "seconds after cut" [blog:
  2021 C2C intro].
- Device auth = **OAuth 2 device-style 6-digit code**; hierarchy OAuth App →
  Device Model → ProjectDevice → Project; devices are **write-only** [devdocs].
- Realtime upload: presigned S3 part URLs minted *on demand while the camera
  is still recording*, ~25 MB chunks, 60s grace period on final part
  [devdocs].

## The 10 load-bearing facts to copy in our work system

1. Modular monolith (their Elixir/Phoenix on PG+Redis) — for us: one Node
   service, Postgres-ready; soft-realtime comments over WebSockets later.
2. All media in object storage; browser PUTs directly to presigned URLs —
   the app never proxies bytes.
3. Upload as explicit state machine `created → uploaded → ready` with
   events at each transition.
4. Transcode pipeline producing a rendition ladder + HLS + scrub-sheet
   sprites + thumbnails, all behind short-lived signed URLs.
5. **Comments are frame-denominated integers** (client computes from fps;
   timecode strings are an API convenience only).
6. `anchor {x,y}` normalized 0–1 + stringified-JSON annotation geometry —
   resolution-independent overlays.
7. REST with `{data}` envelopes + `include=`; HMAC-SHA256 webhooks
   (`v0:timestamp:body`, 3 attempts, backoff 15s, drop-don't-queue).
8. Review links = first-class resources with per-share toggles (commenting,
   download, watermark, passphrase, expiry).
9. Device-style OAuth for write-only capture clients (our future C2C-ish
   uploader can reuse this).
10. Performance-as-a-feature front end posture (optimistic UI, prefetch,
    never cache media URLs past their signature TTL).

## Sources

Primary: blog.frame.io (2018 year-in-review; 2021 C2C; 2023 Storage
Connect; 2024 V4 GA), developer.frame.io V4 reference (comments, files,
shares, webhooks, upload guides, glossary, llms.txt) + C2C docs, Adobe V4
news post, Vercel customer story, Adobe job post (Jobgether), AWS Summit
NYC 2019 talk listing + VICE/Frame.io AWS video, direct HTTP headers of
app.frame.io / accounts.frame.io / api.frame.io / assets.frame.io /
picture.frame.io. Medium `frame-io-engineering` exists but blocks fetching
(403) — existence verified only.

See `docs/INTEGRATIONS.md` for the agency-stack context and where this
system plugs into the pay-to-unlock portal + ClickUp release automation.
