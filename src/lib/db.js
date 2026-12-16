'use strict';
// src/lib/db.js — SQLite via node:sqlite. WAL mode, foreign keys ON.
// Schema is versioned in SCHEMA_VERSION; migrations are additive.

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

const SCHEMA_VERSION = 3;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ── Users & auth ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','finance','cbo','viewer','client')),
  client_id INTEGER REFERENCES clients(id),
  password_hash TEXT,              -- scrypt: salt$N$r$p$hash (hex)
  totp_secret TEXT,                -- base32, encrypted at rest with ASSET key? keep simple: base32
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','locked')),
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ── Clients ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  company TEXT,
  email TEXT,
  country TEXT,                    -- ISO 3166-1 alpha-2
  billing_currency TEXT NOT NULL DEFAULT 'USD',
  default_fx_rate_basis TEXT,      -- informational: what FX basis they settle on
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Virtual accounts at collection providers (Skydo / Infinity). One or more
-- per client; payments arriving into a VA auto-attribute to that client.
CREATE TABLE IF NOT EXISTS virtual_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  provider TEXT NOT NULL CHECK (provider IN ('skydo','infinity','manual')),
  currency TEXT NOT NULL,
  va_number TEXT NOT NULL,
  va_label TEXT,                   -- e.g. "ACH New York"
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL,
  UNIQUE (provider, va_number, currency)
);

-- ── Invoices ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_no TEXT NOT NULL UNIQUE,           -- INV-2026-00001
  client_id INTEGER NOT NULL REFERENCES clients(id),
  currency TEXT NOT NULL,
  amount_due INTEGER NOT NULL CHECK (amount_due > 0),      -- minor units
  amount_settled INTEGER NOT NULL DEFAULT 0 CHECK (amount_settled >= 0),
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN
    ('draft','sent','partially_paid','paid','overpaid','void','uncollectible')),
  due_date TEXT NOT NULL,
  description TEXT,
  purpose_code TEXT,                          -- RBI purpose code for export services
  issued_at TEXT NOT NULL,
  paid_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_client ON invoices(client_id, status);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

-- Deliverables attached to an invoice. status drives the pay-to-unlock flow:
--   locked   → only watermarked preview accessible
--   unlocked → clean asset accessible via signed link
CREATE TABLE IF NOT EXISTS deliverables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'video' CHECK (kind IN ('video','image','file')),
  preview_path TEXT,            -- watermarked preview (public-safe)
  clean_path TEXT,              -- clean asset (never served publicly)
  duration_seconds REAL,
  file_size INTEGER,
  file_sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'locked' CHECK (status IN ('locked','unlocked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ── Payments (normalised across all sources) ────────────────────────────────
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK (provider IN ('skydo','infinity','manual','adjustment')),
  provider_payment_id TEXT,      -- provider's own id, when known
  -- Idempotency: (provider, provider_payment_id) must be unique when present
  va_id INTEGER REFERENCES virtual_accounts(id),
  client_id INTEGER REFERENCES clients(id),   -- resolved via VA or review
  amount INTEGER NOT NULL CHECK (amount > 0), -- minor units, CREDIT currency
  currency TEXT NOT NULL,
  settled_inr INTEGER,           -- INR minor units actually credited to bank
  fx_rate REAL,                  -- units INR per unit currency at conversion
  fee_minor INTEGER,             -- provider fee (minor units, payment currency)
  payer_name TEXT,
  payer_reference TEXT,          -- free text from narration
  payer_country TEXT,
  payment_date TEXT NOT NULL,    -- value date (ISO date)
  received_at TEXT NOT NULL,     -- when our system saw it
  status TEXT NOT NULL DEFAULT 'unallocated' CHECK (status IN
    ('unallocated','allocated','review','matched','orphan','refunded','reversed')),
  fira_ref TEXT,                 -- FIRA document reference
  raw_payload TEXT,              -- original event/row (JSON) for audit
  source TEXT NOT NULL DEFAULT 'webhook' CHECK (source IN
    ('webhook','csv_import','manual_entry','adjustment','api')),
  ingested_by_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, provider_payment_id)
);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
CREATE INDEX IF NOT EXISTS idx_payments_client ON payments(client_id);
CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(payment_date);

-- ── Reconciliation ──────────────────────────────────────────────────────────
-- Every attempted match lands here (immutable audit trail of decisions).
CREATE TABLE IF NOT EXISTS match_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  invoice_id INTEGER REFERENCES invoices(id),
  rule TEXT NOT NULL,            -- exact_ref / ref_fuzzy / va_client_amount / subset / amount_client / manual
  confidence REAL NOT NULL,      -- 0..1
  detail TEXT,                   -- JSON: why this candidate
  status TEXT NOT NULL DEFAULT 'suggested' CHECK (status IN
    ('suggested','accepted','rejected','superseded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mc_payment ON match_candidates(payment_id);
CREATE INDEX IF NOT EXISTS idx_mc_invoice ON match_candidates(invoice_id);

-- Allocations: how a payment is applied to invoices (supports partial and
-- one-payment-many-invoices). Amounts in INVOICE currency minor units.
CREATE TABLE IF NOT EXISTS allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  fx_rate REAL,
  decided_by TEXT NOT NULL DEFAULT 'engine' CHECK (decided_by IN ('engine','human')),
  decided_by_user_id INTEGER REFERENCES users(id),
  auto_applied INTEGER NOT NULL DEFAULT 0,
  decided_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alloc_payment ON allocations(payment_id);
CREATE INDEX IF NOT EXISTS idx_alloc_invoice ON allocations(invoice_id);

-- ── Asset delivery ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS unlocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deliverable_id INTEGER NOT NULL REFERENCES deliverables(id),
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  unlocked_by TEXT NOT NULL DEFAULT 'system' CHECK (unlocked_by IN ('system','human')),
  unlocked_by_user_id INTEGER REFERENCES users(id),
  reason TEXT,                   -- rule that triggered (e.g. invoice_paid)
  unlocked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_unlocks_deliverable ON unlocks(deliverable_id);

CREATE TABLE IF NOT EXISTS download_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unlock_id INTEGER NOT NULL REFERENCES unlocks(id),
  deliverable_id INTEGER NOT NULL REFERENCES deliverables(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  ip TEXT,
  user_agent TEXT,
  downloaded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dl_deliverable ON download_events(deliverable_id);

-- Signed link audit: every generated link and its status.
CREATE TABLE IF NOT EXISTS asset_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deliverable_id INTEGER NOT NULL REFERENCES deliverables(id),
  token_hash TEXT NOT NULL UNIQUE,   -- sha256 of the token in the URL
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  max_downloads INTEGER,             -- NULL = unlimited until expiry
  download_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  issued_by_user_id INTEGER REFERENCES users(id)
);

-- ── Webhook ingestion audit ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  event_id TEXT,                    -- provider-supplied unique id (X-...-Event-Id)
  event_type TEXT,
  received_at TEXT NOT NULL,
  signature_valid INTEGER NOT NULL,
  timestamp_header TEXT,
  payload_hash TEXT,                -- sha256 of raw body
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending','processed','duplicate','rejected','error')),
  error_detail TEXT,
  raw_body TEXT                     -- kept for audit/forensics
);
CREATE INDEX IF NOT EXISTS idx_we_event ON webhook_events(provider, event_id);

-- ── Audit log (who did what, immutable) ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','system','webhook')),
  actor_id INTEGER,                 -- users.id or NULL for system
  actor_label TEXT,                 -- e.g. email or "skydo-webhook"
  action TEXT NOT NULL,             -- dot-namespace, e.g. invoice.create
  entity_type TEXT NOT NULL,
  entity_id INTEGER,
  before_json TEXT,
  after_json TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);

-- ── Sessions ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,              -- random session id
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  csrf_token TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- ── Review subsystem (Frame.io-alternative work system) ─────────────────────
-- Model mirrors the public Frame.io V4 surfaces (see docs/FRAMEIO_DISSECTION.md):
-- frames are integers; anchors normalized 0–1; annotations are JSON strings.
CREATE TABLE IF NOT EXISTS review_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER REFERENCES clients(id),
  project TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  fps REAL NOT NULL DEFAULT 30,
  mime TEXT NOT NULL DEFAULT 'video/mp4',
  -- explicit upload lifecycle: created → uploaded → ready (mirrors Frame.io
  -- created → uploaded → transcoded/ready; 'error' for failed ingests)
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','uploaded','ready','error')),
  -- version stack slot on a logical asset (Frame.io version stacking)
  version_group TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  approval TEXT NOT NULL DEFAULT 'pending' CHECK (approval IN ('pending','approved','changes_requested')),
  approval_note TEXT,
  approver_id INTEGER REFERENCES users(id),
  approved_at TEXT,
  storage_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_files_client ON review_files(client_id, status);

-- Review links are first-class resources with per-share toggles, passphrase,
-- expiry and version-stack visibility (Frame.io Shares semantics).
CREATE TABLE IF NOT EXISTS review_shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES review_files(id),
  creator_user_id INTEGER REFERENCES users(id),
  slug TEXT NOT NULL UNIQUE,
  passphrase_hash TEXT,            -- sha256 hex; NULL = no passphrase
  commenting_enabled INTEGER NOT NULL DEFAULT 1,
  downloading_enabled INTEGER NOT NULL DEFAULT 1,
  watermark INTEGER NOT NULL DEFAULT 0,
  show_all_versions INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  expires_at TEXT NOT NULL,
  view_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Comments are frame-denominated integers (client computes frames from the
-- asset fps; timecode strings are an input convenience only).
CREATE TABLE IF NOT EXISTS review_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES review_files(id),
  share_id INTEGER REFERENCES review_shares(id),
  user_id INTEGER REFERENCES users(id),       -- internal commenter
  text TEXT NOT NULL,
  timestamp INTEGER NOT NULL,                  -- frame number (NOT seconds)
  duration INTEGER NOT NULL DEFAULT 0,         -- frames; >0 = range comment
  anchor_x REAL NOT NULL DEFAULT 0.5,
  anchor_y REAL NOT NULL DEFAULT 0.5,
  annotation TEXT,                            -- stringified JSON geometry
  author_name TEXT,                            -- reviewer name on share links
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  completer_id INTEGER REFERENCES users(id),
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_comments_file ON review_comments(file_id, status);

-- Viewer activity evidence for share links (Frame.io share.viewed et al.).
-- ── Client release automation (v3) ──────────────────────────────────────────
-- Where a client's final files get announced once their deliverables unlock.
-- destination 'chat' → ClickUp Chat channel (cached channel_id, or resolved
-- from the Space/Folder/List location); 'task_comment' → v2 task comment
-- (fallback for plans/workspaces where Chat isn't used).
CREATE TABLE IF NOT EXISTS release_settings (
  client_id INTEGER PRIMARY KEY REFERENCES clients(id),
  destination TEXT NOT NULL DEFAULT 'chat' CHECK (destination IN ('chat','task_comment')),
  location_type TEXT CHECK (location_type IN ('space','folder','list')),
  location_id TEXT,
  channel_id TEXT,
  task_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  link_ttl_hours INTEGER CHECK (link_ttl_hours IS NULL OR link_ttl_hours BETWEEN 1 AND 2160),
  updated_by_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Transactional outbox: a row is written in the SAME transaction that
-- unlocks deliverables, so a release can never be lost (crash after unlock)
-- or sent for an unlock that rolled back. The dispatcher delivers it later.
CREATE TABLE IF NOT EXISTS releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  trigger TEXT NOT NULL CHECK (trigger IN ('auto','manual','resend')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending','sending','sent','shadowed','blocked','failed','dead','cancelled','skipped')),
  mode TEXT CHECK (mode IN ('live','shadow')),
  destination TEXT CHECK (destination IN ('chat','task_comment','shadow_chat','log_only')),
  target_id TEXT,                 -- channel id / task id actually posted to
  external_id TEXT,               -- ClickUp message/comment id
  message_preview TEXT,           -- what was (or would be) posted, links REDACTED
  link_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_by_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_releases_due ON releases(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_releases_invoice ON releases(invoice_id);
-- At most one open release per invoice: later unlocks fold into it.
CREATE UNIQUE INDEX IF NOT EXISTS uq_releases_open ON releases(invoice_id)
  WHERE status IN ('pending','sending','failed','blocked');

CREATE TABLE IF NOT EXISTS release_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_id INTEGER NOT NULL REFERENCES releases(id),
  deliverable_id INTEGER NOT NULL REFERENCES deliverables(id),
  asset_link_id INTEGER REFERENCES asset_links(id),   -- NULL when nothing was minted (log-only shadow)
  created_at TEXT NOT NULL,
  UNIQUE (release_id, deliverable_id)
);

CREATE TABLE IF NOT EXISTS review_view_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES review_files(id),
  share_id INTEGER REFERENCES review_shares(id),
  event TEXT NOT NULL CHECK (event IN ('viewed','commented','approved','requested_changes')),
  viewer_name TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);
`;

class DB {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA synchronous = FULL');
  }

  migrate() {
    // Bootstrap: meta must exist before we can read the version from it
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('SCHEMA_VERSION');
    const current = row ? Number(row.value) : 0;
    if (current === SCHEMA_VERSION) return false;
    if (current > SCHEMA_VERSION) {
      throw new Error(`DB schema v${current} newer than app v${SCHEMA_VERSION}; upgrade app`);
    }
    const tx = this.db.prepare('BEGIN');
    try {
      tx.run();
      this.db.exec(DDL);
      this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('SCHEMA_VERSION', String(SCHEMA_VERSION));
      this.db.prepare('COMMIT').run();
    } catch (e) {
      try { this.db.prepare('ROLLBACK').run(); } catch { /* already rolled back */ }
      throw e;
    }
    return true;
  }

  /** Run fn inside a transaction; rollback on throw. */
  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* noop */ }
      throw e;
    }
  }

  prepare(sql) { return this.db.prepare(sql); }
  exec(sql) { return this.db.exec(sql); }
  close() { return this.db.close(); }
}

let singleton = null;
function getDb() {
  if (!singleton) {
    singleton = new DB(config.DB_PATH);
    singleton.migrate();
  }
  return singleton;
}

/** Test-only: drop the cached handle so the next getDb() reopens fresh. */
function resetDbForTest() {
  if (singleton) {
    try { singleton.close(); } catch { /* wal files already detached */ }
    singleton = null;
  }
}

module.exports = { DB, getDb, resetDbForTest, SCHEMA_VERSION };
