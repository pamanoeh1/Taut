-- ============================================================================
-- TautKilat — Cloudflare D1 (SQLite Edge) Free Tier Database Schema
-- Teroptimasi untuk lookup pengalihan sub-10ms, isolasi ruangan multi-tenant,
-- proteksi password bio link, dan kuota gratis D1 (5M read/hari, 100k write/hari).
--
-- Cara menjalankan migrasi ke D1:
--   npx wrangler d1 execute tautkilat-db --remote --file=./d1/schema.sql
--   (atau --local untuk pengujian lokal)
-- ============================================================================

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('super_admin', 'member')),
  workspace_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_accounts_workspace ON accounts (workspace_id);

CREATE TABLE IF NOT EXISTS workspace_settings (
  workspace_id TEXT PRIMARY KEY,
  active_domain TEXT NOT NULL DEFAULT '',
  custom_domains_json TEXT NOT NULL DEFAULT '[]',
  zapier_hook_secret TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS links (
  slug TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  link_type TEXT NOT NULL DEFAULT 'url',
  target_url TEXT NOT NULL,
  title TEXT NOT NULL,
  custom_domain TEXT NOT NULL DEFAULT '',
  redirect_type INTEGER NOT NULL DEFAULT 302,
  is_active INTEGER NOT NULL DEFAULT 1,
  has_password INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL DEFAULT '',
  max_clicks INTEGER NULL,
  interstitial_enabled INTEGER NOT NULL DEFAULT 0,
  tracking_pixels_json TEXT NULL,
  og_meta_json TEXT NULL,
  utm_json TEXT NULL,
  geo_rules_json TEXT NULL,
  device_rules_json TEXT NULL,
  ab_variants_json TEXT NULL,
  time_rule_json TEXT NULL,
  vcard_json TEXT NULL,
  safety_status TEXT NOT NULL DEFAULT 'safe',
  safety_reason TEXT NOT NULL DEFAULT '',
  safety_engine TEXT NOT NULL DEFAULT 'Heuristik Lokal',
  click_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_links_workspace_created ON links (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_links_domain_slug ON links (custom_domain, slug);

CREATE TABLE IF NOT EXISTS clicks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  slug TEXT NOT NULL,
  country TEXT NOT NULL,
  city TEXT NOT NULL,
  device TEXT NOT NULL,
  os TEXT NOT NULL,
  browser TEXT NOT NULL,
  referer TEXT NOT NULL,
  variant_label TEXT NULL,
  routed_by TEXT NULL,
  latency_ms REAL NOT NULL DEFAULT 0,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_clicks_workspace_slug_time ON clicks (workspace_id, slug, created_at DESC);

CREATE TABLE IF NOT EXISTS bios (
  handle TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  theme TEXT NOT NULL DEFAULT 'cobalt',
  template_id TEXT NOT NULL DEFAULT 'minimal-card',
  custom_domain TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  background_image_url TEXT NOT NULL DEFAULT '',
  background_overlay TEXT NOT NULL DEFAULT 'dark',
  items_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bios_workspace_updated ON bios (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys (key_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_workspace ON api_keys (workspace_id);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  target_url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '["link.clicked"]',
  secret TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhooks_workspace ON webhooks (workspace_id);

CREATE TABLE IF NOT EXISTS webhook_logs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  webhook_id TEXT NOT NULL,
  event TEXT NOT NULL,
  target_url TEXT NOT NULL,
  status_code INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_logs_workspace ON webhook_logs (workspace_id, created_at DESC);

-- Ruangan / Database Default (Idempotent Seed)
INSERT OR IGNORE INTO workspaces (id, name, description, created_by, created_at, updated_at)
VALUES (
  'default',
  'Ruang Utama',
  'Ruangan database utama bawaan sistem',
  'admin',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
