/**
 * TautKilat — Cloudflare Worker + Cloudflare D1 (Free Tier) Edge Backend
 * 100% Web-Standard APIs (crypto.subtle, fetch, D1 prepared statements, ASSETS binding).
 */
import {
  parseGeoFromHeaders,
  parseRefererSource,
  parseUserAgent,
} from '../src/utils/analyticsParser';
import { normalizeAndValidateDomain } from '../src/utils/customDomain';
import {
  isPublicShortlinkCandidatePath,
  pickBestLinkForHost,
} from '../src/utils/customDomainRouting';
import {
  buildRedirectBridgeHtml,
  buildVCardPayload,
  isLinkQuotaExceeded,
  resolveTargetDestination,
} from '../src/utils/routingAndUtm';
import {
  generateShortSlug,
  isLinkExpired,
  normalizeAndValidateUrl,
  screenUrlSafety,
  validateSlug,
} from '../src/utils/urlSecurity';
import {
  canManageWorkspaces,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_NAME,
  maskProtectedBioProfileForPublic,
  resolveEffectiveWorkspaceId,
  sanitizeBioProfileForDashboard,
  validateWorkspaceInput,
} from '../src/utils/workspaceIsolation';
import type {
  AccountSettings,
  AnalyticsSummary,
  ApiKeyEntry,
  AuthSessionUser,
  BioLinkEntry,
  BioProfile,
  BulkCreateRowResult,
  ClickEventItem,
  CustomDomainConfig,
  DomainPlanTier,
  ShortLinkItem,
  TeamMember,
  UserRole,
  WebhookConfig,
  WebhookDeliveryLog,
  WorkspaceRoom,
} from '../src/types/shortlink';

interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: Record<string, unknown> }>;
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<unknown[]>;
}

interface FetcherLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  ASSETS: FetcherLike;
  SESSION_SECRET?: string;
  GOOGLE_SAFE_BROWSING_API_KEY?: string;
  VIRUSTOTAL_API_KEY?: string;
  CLOUDFLARE_API_TOKEN?: string;
}

const DEFAULT_CNAME_TARGET = 'edge.tautkilat.id';
const SESSION_COOKIE_NAME = 'tautkilat_session';
let schemaInitPromise: Promise<void> | null = null;

function nowIso(): string {
  return new Date().toISOString();
}

function randomHex(byteLen: number): string {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  let padded = input.replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4) padded += '=';
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashPasswordPbkdf2(password: string): Promise<string> {
  const salt = randomHex(16);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: new TextEncoder().encode(salt),
      iterations: 100_000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  const hex = Array.from(new Uint8Array(bits))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `$pbkdf2$${salt}$${hex}`;
}

async function verifyPasswordFlexible(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash) return false;
  if (storedHash.startsWith('$pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const [, , salt, expectedHex] = parts;
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: new TextEncoder().encode(salt),
        iterations: 100_000,
        hash: 'SHA-256',
      },
      keyMaterial,
      256
    );
    const actualHex = Array.from(new Uint8Array(bits))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return actualHex === expectedHex;
  }
  if (/^[a-f0-9]{64}$/i.test(storedHash)) {
    const digest = await sha256Hex(password);
    return digest === storedHash.toLowerCase();
  }
  return false;
}

async function getSessionSecret(env: WorkerEnv): Promise<string> {
  if (env.SESSION_SECRET && env.SESSION_SECRET.trim().length >= 16) {
    return env.SESSION_SECRET.trim();
  }
  const row = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?')
    .bind('session_secret')
    .first<{ value: string }>();
  if (row?.value) return row.value;
  const generated = randomHex(32);
  await env.DB.prepare('INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)')
    .bind('session_secret', generated)
    .run();
  const after = await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?')
    .bind('session_secret')
    .first<{ value: string }>();
  return after?.value || generated;
}

async function signSessionToken(
  payload: { username: string; role: UserRole; workspaceId: string; exp: number },
  secret: string
): Promise<string> {
  const encoded = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encoded));
  return `${encoded}.${toBase64Url(new Uint8Array(sigBuf))}`;
}

async function verifySessionToken(
  token: string,
  secret: string
): Promise<{ username: string; role: UserRole; workspaceId: string } | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  let validSig = false;
  try {
    validSig = await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(sig),
      new TextEncoder().encode(encoded)
    );
  } catch {
    return null;
  }
  if (!validSig) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(encoded)));
    if (!parsed?.username || !parsed?.role || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= Date.now()) return null;
    return {
      username: String(parsed.username),
      role: parsed.role as UserRole,
      workspaceId: String(parsed.workspaceId || DEFAULT_WORKSPACE_ID),
    };
  } catch {
    return null;
  }
}

async function ensureD1Initialized(db: D1DatabaseLike): Promise<void> {
  if (schemaInitPromise) return schemaInitPromise;
  schemaInitPromise = (async () => {
    const ddlStatements = [
      `CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS accounts (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', workspace_id TEXT NOT NULL DEFAULT 'default', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_accounts_workspace ON accounts (workspace_id)`,
      `CREATE TABLE IF NOT EXISTS workspace_settings (workspace_id TEXT PRIMARY KEY, active_domain TEXT NOT NULL DEFAULT '', custom_domains_json TEXT NOT NULL DEFAULT '[]', zapier_hook_secret TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS links (slug TEXT PRIMARY KEY, owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'default', link_type TEXT NOT NULL DEFAULT 'url', target_url TEXT NOT NULL, title TEXT NOT NULL, custom_domain TEXT NOT NULL DEFAULT '', redirect_type INTEGER NOT NULL DEFAULT 302, is_active INTEGER NOT NULL DEFAULT 1, has_password INTEGER NOT NULL DEFAULT 0, password_hash TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL DEFAULT '', max_clicks INTEGER NULL, interstitial_enabled INTEGER NOT NULL DEFAULT 0, tracking_pixels_json TEXT NULL, og_meta_json TEXT NULL, utm_json TEXT NULL, geo_rules_json TEXT NULL, device_rules_json TEXT NULL, ab_variants_json TEXT NULL, time_rule_json TEXT NULL, vcard_json TEXT NULL, safety_status TEXT NOT NULL DEFAULT 'safe', safety_reason TEXT NOT NULL DEFAULT '', safety_engine TEXT NOT NULL DEFAULT 'Heuristik Lokal', click_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_links_workspace_created ON links (workspace_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_links_domain_slug ON links (custom_domain, slug)`,
      `CREATE TABLE IF NOT EXISTS clicks (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'default', slug TEXT NOT NULL, country TEXT NOT NULL, city TEXT NOT NULL, device TEXT NOT NULL, os TEXT NOT NULL, browser TEXT NOT NULL, referer TEXT NOT NULL, variant_label TEXT NULL, routed_by TEXT NULL, latency_ms REAL NOT NULL DEFAULT 0, cache_hit INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_clicks_workspace_slug_time ON clicks (workspace_id, slug, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS bios (handle TEXT PRIMARY KEY, owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'default', display_name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '', theme TEXT NOT NULL DEFAULT 'cobalt', template_id TEXT NOT NULL DEFAULT 'minimal-card', custom_domain TEXT NOT NULL DEFAULT '', avatar_url TEXT NOT NULL DEFAULT '', background_image_url TEXT NOT NULL DEFAULT '', background_overlay TEXT NOT NULL DEFAULT 'dark', items_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_bios_workspace_updated ON bios (workspace_id, updated_at DESC)`,
      `CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys (key_hash)`,
      `CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL, target_url TEXT NOT NULL, events_json TEXT NOT NULL DEFAULT '["link.clicked"]', secret TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS webhook_logs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT 'default', webhook_id TEXT NOT NULL, event TEXT NOT NULL, target_url TEXT NOT NULL, status_code INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, message TEXT NOT NULL, created_at TEXT NOT NULL)`,
    ];

    await db.batch(ddlStatements.map((sql) => db.prepare(sql)));

    const now = nowIso();
    await db
      .prepare(
        'INSERT OR IGNORE INTO workspaces (id, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .bind(
        DEFAULT_WORKSPACE_ID,
        DEFAULT_WORKSPACE_NAME,
        'Ruangan database utama bawaan sistem',
        'admin',
        now,
        now
      )
      .run();

    const adminExists = await db.prepare('SELECT username FROM accounts LIMIT 1').first();
    if (!adminExists) {
      const adminHash = await hashPasswordPbkdf2('admin123!');
      await db
        .prepare(
          'INSERT OR IGNORE INTO accounts (username, password_hash, role, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .bind('admin', adminHash, 'super_admin', DEFAULT_WORKSPACE_ID, now, now)
        .run();

      await db
        .prepare(
          'INSERT OR IGNORE INTO workspace_settings (workspace_id, active_domain, custom_domains_json, zapier_hook_secret, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .bind(DEFAULT_WORKSPACE_ID, '', '[]', `tk_zap_${randomHex(12)}`, now)
        .run();

      const bioItems: BioLinkEntry[] = [
        {
          id: 'bio-1',
          ownerId: 'admin',
          title: 'Promo Akhir Tahun 2026',
          url: 'https://tokopedia.com/promo-akhir-tahun-elektronik',
          order: 0,
          clicks: 24,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        },
      ];
      await db
        .prepare(
          `INSERT OR IGNORE INTO bios (handle, owner_id, workspace_id, display_name, bio, theme, template_id, custom_domain, avatar_url, background_image_url, background_overlay, items_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          'nusantarastudio',
          'admin',
          DEFAULT_WORKSPACE_ID,
          'Nadia Pratama — Nusantara Studio',
          'Product Engineer & Digital Strategist. Kumpulan tautan produk dan dokumentasi.',
          'cobalt',
          'minimal-card',
          '',
          '/src/assets/images/avatar_bio_creator_1794832316229.jpg',
          '',
          'dark',
          JSON.stringify(bioItems),
          now,
          now
        )
        .run();
    }
  })().catch((err) => {
    schemaInitPromise = null;
    throw err;
  });
  return schemaInitPromise;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToShortLink(row: Record<string, unknown>): ShortLinkItem {
  return {
    slug: String(row.slug || ''),
    ownerId: String(row.owner_id || ''),
    workspaceId: String(row.workspace_id || DEFAULT_WORKSPACE_ID),
    linkType: row.link_type === 'vcard' ? 'vcard' : 'url',
    targetUrl: String(row.target_url || ''),
    title: String(row.title || ''),
    customDomain: String(row.custom_domain || ''),
    redirectType: Number(row.redirect_type) === 301 ? 301 : 302,
    isActive: Boolean(Number(row.is_active ?? 1)),
    hasPassword: Boolean(Number(row.has_password ?? 0)),
    passwordHash: String(row.password_hash || ''),
    expiresAt: String(row.expires_at || ''),
    maxClicks: typeof row.max_clicks === 'number' && row.max_clicks > 0 ? row.max_clicks : null,
    interstitialEnabled: Boolean(Number(row.interstitial_enabled ?? 0)),
    trackingPixels: safeJsonParse(row.tracking_pixels_json, undefined),
    ogMeta: safeJsonParse(row.og_meta_json, undefined),
    utm: safeJsonParse(row.utm_json, undefined),
    geoRules: safeJsonParse(row.geo_rules_json, undefined),
    deviceRules: safeJsonParse(row.device_rules_json, undefined),
    abVariants: safeJsonParse(row.ab_variants_json, undefined),
    timeRule: safeJsonParse(row.time_rule_json, null),
    vcard: safeJsonParse(row.vcard_json, null),
    safetyStatus: (row.safety_status as ShortLinkItem['safetyStatus']) || 'safe',
    safetyReason: String(row.safety_reason || ''),
    safetyEngine: String(row.safety_engine || 'Heuristik Lokal'),
    clickCount: Number(row.click_count || 0),
    createdAt: String(row.created_at || nowIso()),
    updatedAt: String(row.updated_at || nowIso()),
  };
}

function rowToBioProfile(row: Record<string, unknown>): BioProfile {
  return {
    handle: String(row.handle || ''),
    ownerId: String(row.owner_id || ''),
    workspaceId: String(row.workspace_id || DEFAULT_WORKSPACE_ID),
    displayName: String(row.display_name || ''),
    bio: String(row.bio || ''),
    theme: (row.theme as BioProfile['theme']) || 'cobalt',
    templateId: (row.template_id as BioProfile['templateId']) || 'minimal-card',
    customDomain: String(row.custom_domain || ''),
    avatarUrl: String(row.avatar_url || ''),
    backgroundImageUrl: String(row.background_image_url || ''),
    backgroundOverlay: (row.background_overlay as BioProfile['backgroundOverlay']) || 'dark',
    items: safeJsonParse<BioLinkEntry[]>(row.items_json, []),
    createdAt: String(row.created_at || nowIso()),
    updatedAt: String(row.updated_at || nowIso()),
  };
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function buildCookieHeader(req: Request, value: string, maxAge: number): string {
  const proto = new URL(req.url).protocol;
  if (proto === 'https:') {
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=${maxAge}`;
  }
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

function buildCustomDomainConfig(domain: string, planTier: DomainPlanTier = 'free'): CustomDomainConfig {
  return {
    domain,
    planTier,
    cnameTarget: DEFAULT_CNAME_TARGET,
    txtVerificationHost: `_cf-custom-hostname.${domain}`,
    txtVerificationValue: `tk-cf-saas-${domain.slice(0, 8)}`,
    sslStatus: 'pending_cname',
    sslProvider: 'cloudflare_saas',
    verified: false,
    addedAt: nowIso(),
    diagnosticMessage: `Tambahkan CNAME ke ${DEFAULT_CNAME_TARGET} untuk mengaktifkan SSL Cloudflare for SaaS.`,
  };
}

async function getWorkspaceSettings(db: D1DatabaseLike, workspaceId: string): Promise<AccountSettings> {
  const row = await db
    .prepare('SELECT active_domain, custom_domains_json, zapier_hook_secret FROM workspace_settings WHERE workspace_id = ?')
    .bind(workspaceId)
    .first<{ active_domain: string; custom_domains_json: string; zapier_hook_secret: string }>();

  if (!row) {
    const secret = `tk_zap_${randomHex(12)}`;
    await db
      .prepare(
        'INSERT OR IGNORE INTO workspace_settings (workspace_id, active_domain, custom_domains_json, zapier_hook_secret, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(workspaceId, '', '[]', secret, nowIso())
      .run();
    return { activeDomain: '', customDomains: [], zapierHookSecret: secret };
  }

  return {
    activeDomain: row.active_domain || '',
    customDomains: safeJsonParse<CustomDomainConfig[]>(row.custom_domains_json, []),
    zapierHookSecret: row.zapier_hook_secret || '',
  };
}

async function saveWorkspaceSettings(
  db: D1DatabaseLike,
  workspaceId: string,
  settings: AccountSettings
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO workspace_settings (workspace_id, active_domain, custom_domains_json, zapier_hook_secret, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         active_domain = excluded.active_domain,
         custom_domains_json = excluded.custom_domains_json,
         zapier_hook_secret = excluded.zapier_hook_secret,
         updated_at = excluded.updated_at`
    )
    .bind(
      workspaceId,
      settings.activeDomain || '',
      JSON.stringify(settings.customDomains || []),
      settings.zapierHookSecret || `tk_zap_${randomHex(12)}`,
      nowIso()
    )
    .run();
}

async function resolveBioItemsWithPasswords(
  incomingItems: unknown[],
  previousItems: BioLinkEntry[],
  ownerUsername: string
): Promise<BioLinkEntry[]> {
  const prevMap = new Map(previousItems.map((it) => [it.id, it]));
  const timestamp = nowIso();
  const out: BioLinkEntry[] = [];

  for (let idx = 0; idx < Math.min(incomingItems.length, 30); idx++) {
    const raw = incomingItems[idx] as Record<string, unknown>;
    if (!raw || typeof raw.title !== 'string' || typeof raw.url !== 'string') continue;
    const id = String(raw.id || `bio-${Date.now()}-${idx}`);
    const prev = prevMap.get(id);
    const check = normalizeAndValidateUrl(raw.url);
    const cleanUrl = check.valid ? check.normalizedUrl : prev?.url || 'https://example.com';

    let hasPassword = Boolean(prev?.hasPassword);
    let passwordHash = prev?.passwordHash || '';

    if (raw.clearPassword === true) {
      hasPassword = false;
      passwordHash = '';
    } else if (typeof raw.password === 'string' && raw.password.trim()) {
      hasPassword = true;
      passwordHash = await hashPasswordPbkdf2(raw.password.trim());
    }

    out.push({
      id,
      ownerId: ownerUsername,
      title: raw.title.trim().slice(0, 80),
      url: cleanUrl,
      badge: typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim().slice(0, 32) : undefined,
      hasPassword,
      passwordHash,
      order: idx,
      clicks: Number(raw.clicks ?? prev?.clicks ?? 0),
      isActive: Boolean(raw.isActive ?? true),
      createdAt: String(raw.createdAt || prev?.createdAt || timestamp),
      updatedAt: timestamp,
    });
  }

  return out;
}

async function computeD1Analytics(
  db: D1DatabaseLike,
  workspaceId: string,
  filterSlug?: string
): Promise<AnalyticsSummary> {
  const linkRes = filterSlug
    ? await db
        .prepare('SELECT * FROM links WHERE workspace_id = ? AND slug = ?')
        .bind(workspaceId, filterSlug)
        .all()
    : await db.prepare('SELECT * FROM links WHERE workspace_id = ?').bind(workspaceId).all();

  const clickRes = filterSlug
    ? await db
        .prepare('SELECT * FROM clicks WHERE workspace_id = ? AND slug = ? ORDER BY created_at DESC LIMIT 250')
        .bind(workspaceId, filterSlug)
        .all()
    : await db
        .prepare('SELECT * FROM clicks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 250')
        .bind(workspaceId)
        .all();

  const relevantLinks = linkRes.results.map(rowToShortLink);
  const relevantClicks: ClickEventItem[] = clickRes.results.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_id),
    workspaceId: String(r.workspace_id || workspaceId),
    slug: String(r.slug),
    country: String(r.country || 'Indonesia'),
    city: String(r.city || 'Jakarta'),
    device: (r.device as ClickEventItem['device']) || 'Desktop',
    os: String(r.os || 'Other'),
    browser: String(r.browser || 'Other'),
    referer: String(r.referer || 'Langsung'),
    variantLabel: r.variant_label ? String(r.variant_label) : undefined,
    routedBy: r.routed_by ? String(r.routed_by) : undefined,
    latencyMs: Number(r.latency_ms || 0),
    cacheHit: Boolean(Number(r.cache_hit || 0)),
    createdAt: String(r.created_at),
  }));

  const sumClicks = relevantLinks.reduce((s, l) => s + l.clickCount, 0);
  const countBy = (fn: (c: ClickEventItem) => string) => {
    const map = new Map<string, number>();
    for (const c of relevantClicks) {
      const k = fn(c) || 'Lainnya';
      map.set(k, (map.get(k) || 0) + 1);
    }
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
  };

  const dayCounts = new Map<string, number>();
  for (let i = 6; i >= 0; i--) {
    dayCounts.set(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10), 0);
  }
  for (const c of relevantClicks) {
    const d = c.createdAt.slice(0, 10);
    if (dayCounts.has(d)) dayCounts.set(d, (dayCounts.get(d) || 0) + 1);
  }

  return {
    totalClicks: Math.max(sumClicks, relevantClicks.length),
    activeLinks: relevantLinks.filter(
      (l) => l.isActive && !isLinkExpired(l.expiresAt) && !isLinkQuotaExceeded(l.clickCount, l.maxClicks)
    ).length,
    protectedLinks: relevantLinks.filter(
      (l) => l.hasPassword || Boolean(l.expiresAt) || Boolean(l.maxClicks)
    ).length,
    avgCacheLatencyMs:
      relevantClicks.length > 0
        ? Number((relevantClicks.reduce((s, c) => s + c.latencyMs, 0) / relevantClicks.length).toFixed(1))
        : 2.1,
    cacheHitRate: 98.5,
    byCountry: countBy((c) => c.country),
    byDevice: countBy((c) => c.device),
    byOs: countBy((c) => c.os),
    byReferer: countBy((c) => c.referer),
    dailySeries: Array.from(dayCounts.entries()).map(([date, clicks]) => ({ date, clicks })),
    recentClicks: relevantClicks.slice(0, 25),
  };
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    // Fast path for static bundled assets (never hit D1)
    if (
      pathname.startsWith('/assets/') ||
      pathname === '/favicon.ico' ||
      pathname.endsWith('.js') ||
      pathname.endsWith('.css') ||
      pathname.endsWith('.png') ||
      pathname.endsWith('.jpg') ||
      pathname.endsWith('.svg') ||
      pathname.endsWith('.webp') ||
      pathname.endsWith('.woff2')
    ) {
      return env.ASSETS.fetch(request);
    }

    await ensureD1Initialized(env.DB);
    const secret = await getSessionSecret(env);

    // Authenticate session or API Key
    const authHeader = request.headers.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const xAuth = (request.headers.get('x-auth-token') || '').trim();
    const cookies = parseCookies(request.headers.get('cookie'));

    let apiKeyEntry: ApiKeyEntry | null = null;
    const rawApiKey =
      (request.headers.get('x-api-key') || '').trim() ||
      (bearer.startsWith('tk_live_') ? bearer : '');
    if (rawApiKey) {
      const keyHash = await sha256Hex(rawApiKey);
      const row = await env.DB.prepare('SELECT * FROM api_keys WHERE key_hash = ? LIMIT 1')
        .bind(keyHash)
        .first<Record<string, unknown>>();
      if (row) {
        apiKeyEntry = {
          id: String(row.id),
          workspaceId: String(row.workspace_id || DEFAULT_WORKSPACE_ID),
          name: String(row.name),
          prefix: String(row.prefix),
          keyHash: '',
          createdBy: String(row.created_by),
          createdAt: String(row.created_at),
          lastUsedAt: nowIso(),
        };
        ctx.waitUntil(
          env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?')
            .bind(nowIso(), apiKeyEntry.id)
            .run()
        );
      }
    }

    let sessionUser: AuthSessionUser | null = null;
    const sessionCandidate =
      bearer && !bearer.startsWith('tk_live_')
        ? bearer
        : xAuth || cookies[SESSION_COOKIE_NAME] || '';
    if (sessionCandidate) {
      const verified = await verifySessionToken(sessionCandidate, secret);
      if (verified) {
        const acc = await env.DB.prepare(
          `SELECT a.username, a.role, a.workspace_id, a.created_at, w.name AS workspace_name
           FROM accounts a
           LEFT JOIN workspaces w ON w.id = a.workspace_id
           WHERE LOWER(a.username) = LOWER(?) LIMIT 1`
        )
          .bind(verified.username)
          .first<Record<string, unknown>>();
        if (acc) {
          const role = (acc.role as UserRole) || 'member';
          const effectiveWsId = resolveEffectiveWorkspaceId(
            { role, workspaceId: String(acc.workspace_id || DEFAULT_WORKSPACE_ID) },
            verified.workspaceId
          );
          let effectiveWsName = String(acc.workspace_name || DEFAULT_WORKSPACE_NAME);
          if (effectiveWsId !== String(acc.workspace_id || DEFAULT_WORKSPACE_ID)) {
            const wsRow = await env.DB.prepare('SELECT name FROM workspaces WHERE id = ? LIMIT 1')
              .bind(effectiveWsId)
              .first<{ name: string }>();
            if (wsRow?.name) effectiveWsName = wsRow.name;
          }
          sessionUser = {
            username: String(acc.username),
            role,
            workspaceId: effectiveWsId,
            workspaceName: effectiveWsName,
            createdAt: String(acc.created_at),
          };
        }
      }
    }

    // =========================================================================
    // 1. PUBLIC REDIRECT ENGINE (/s/:slug or custom-domain /:slug without login)
    // =========================================================================
    const isShortlinkPath = pathname.startsWith('/s/') || isPublicShortlinkCandidatePath(pathname);
    if (method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/u/') && isShortlinkPath) {
      const rawSlug = pathname.startsWith('/s/') ? pathname.slice(3).split('/')[0] : pathname.slice(1).split('/')[0];
      const slug = decodeURIComponent(rawSlug || '').toLowerCase();
      if (slug) {
        const start = performance.now();
        const { results } = await env.DB.prepare('SELECT * FROM links WHERE slug = ? LIMIT 5')
          .bind(slug)
          .all();
        const candidateLinks = results.map(rowToShortLink);
        const link = pickBestLinkForHost(candidateLinks, slug, url.hostname);

        if (
          link &&
          link.isActive &&
          !link.hasPassword &&
          link.linkType !== 'vcard' &&
          !isLinkExpired(link.expiresAt) &&
          !isLinkQuotaExceeded(link.clickCount, link.maxClicks) &&
          link.safetyStatus !== 'blocked'
        ) {
          const uaRaw = request.headers.get('user-agent') || '';
          const isSocialBot =
            /(facebookexternalhit|whatsapp|telegrambot|twitterbot|linkedinbot|slackbot|discordbot)/i.test(uaRaw);
          const hasCustomOg = Boolean(link.ogMeta?.title || link.ogMeta?.description || link.ogMeta?.imageUrl);
          const hasPixels = Boolean(
            link.trackingPixels?.facebookPixelId ||
              link.trackingPixels?.googleTagId ||
              link.trackingPixels?.tiktokPixelId ||
              link.trackingPixels?.linkedinPartnerId
          );

          const ua = parseUserAgent(uaRaw);
          const geo = parseGeoFromHeaders({
            'cf-ipcountry': request.headers.get('cf-ipcountry') || undefined,
            'cf-ipcity': request.headers.get('cf-ipcity') || undefined,
          });
          const referer = parseRefererSource(request.headers.get('referer') || undefined);
          const resolved = resolveTargetDestination(link, {
            countryCode: url.searchParams.get('simCountry') || geo.countryCode,
            os: url.searchParams.get('simOs') || ua.os,
          });

          if (isSocialBot && hasCustomOg) {
            return new Response(
              buildRedirectBridgeHtml({
                link,
                destinationUrl: resolved.finalUrl,
                interstitialSeconds: 0,
                crawlerOnly: true,
              }),
              { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
            );
          }

          const latencyMs = Number((performance.now() - start).toFixed(2));
          const workspaceId = link.workspaceId || DEFAULT_WORKSPACE_ID;
          ctx.waitUntil(
            env.DB.batch([
              env.DB.prepare('UPDATE links SET click_count = click_count + 1 WHERE slug = ?').bind(link.slug),
              env.DB.prepare(
                `INSERT INTO clicks (id, owner_id, workspace_id, slug, country, city, device, os, browser, referer, variant_label, routed_by, latency_ms, cache_hit, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              ).bind(
                `clk-${Date.now()}-${randomHex(4)}`,
                link.ownerId,
                workspaceId,
                link.slug,
                geo.country,
                geo.city,
                ua.device,
                ua.os,
                ua.browser,
                referer,
                resolved.variantLabel || null,
                resolved.routedBy,
                latencyMs,
                1,
                nowIso()
              ),
            ])
          );

          if (link.interstitialEnabled || hasPixels || hasCustomOg) {
            return new Response(
              buildRedirectBridgeHtml({
                link,
                destinationUrl: resolved.finalUrl,
                interstitialSeconds: link.interstitialEnabled ? 3 : 0,
                crawlerOnly: false,
              }),
              {
                headers: {
                  'Content-Type': 'text/html; charset=utf-8',
                  'X-Routed-By': resolved.routedBy,
                  'X-Redirect-Latency-Ms': String(latencyMs),
                },
              }
            );
          }

          return Response.redirect(resolved.finalUrl, link.redirectType);
        }
      }
      // Fall through to SPA index.html for password/vcard/expired/not-found gates
      if (!pathname.startsWith('/api/')) {
        return env.ASSETS.fetch(request);
      }
    }

    // =========================================================================
    // 2. REST API ENDPOINTS (/api/*)
    // =========================================================================
    if (!pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    if (pathname === '/api/health') {
      return jsonResponse({ ok: true, runtime: 'cloudflare-workers-d1' });
    }

    if (pathname === '/api/auth/me' && method === 'GET') {
      return jsonResponse({ user: sessionUser });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readJsonBody(request);
      const cleanUser = String(body.username || '').trim().toLowerCase();
      const plainPass = String(body.password || '');
      if (!cleanUser || !plainPass) {
        return jsonResponse({ error: 'Username dan kata sandi wajib diisi.' }, 400);
      }

      const acc = await env.DB.prepare(
        `SELECT a.*, w.name AS workspace_name
         FROM accounts a
         LEFT JOIN workspaces w ON w.id = a.workspace_id
         WHERE LOWER(a.username) = ? LIMIT 1`
      )
        .bind(cleanUser)
        .first<Record<string, unknown>>();

      if (!acc || !(await verifyPasswordFlexible(plainPass, String(acc.password_hash || '')))) {
        return jsonResponse({ error: 'Username atau kata sandi salah.' }, 401);
      }

      const role = (acc.role as UserRole) || 'member';
      const workspaceId = String(acc.workspace_id || DEFAULT_WORKSPACE_ID);
      const workspaceName = String(acc.workspace_name || DEFAULT_WORKSPACE_NAME);
      const token = await signSessionToken(
        {
          username: String(acc.username),
          role,
          workspaceId,
          exp: Date.now() + 7 * 86_400_000,
        },
        secret
      );

      return jsonResponse(
        {
          token,
          user: {
            username: String(acc.username),
            role,
            workspaceId,
            workspaceName,
            createdAt: String(acc.created_at),
          },
        },
        200,
        { 'Set-Cookie': buildCookieHeader(request, token, 7 * 86400) }
      );
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      return jsonResponse({ ok: true }, 200, { 'Set-Cookie': buildCookieHeader(request, '', 0) });
    }

    if (pathname === '/api/auth/change-password' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const currentPlain = String(body.currentPassword || '');
      const nextPlain = String(body.newPassword || '');
      if (nextPlain.length < 6) {
        return jsonResponse({ error: 'Kata sandi baru minimal 6 karakter.' }, 400);
      }
      const acc = await env.DB.prepare('SELECT * FROM accounts WHERE username = ? LIMIT 1')
        .bind(sessionUser.username)
        .first<Record<string, unknown>>();
      if (!acc || !(await verifyPasswordFlexible(currentPlain, String(acc.password_hash || '')))) {
        return jsonResponse({ error: 'Kata sandi saat ini tidak cocok.' }, 401);
      }
      const nextHash = await hashPasswordPbkdf2(nextPlain);
      await env.DB.prepare('UPDATE accounts SET password_hash = ?, updated_at = ? WHERE username = ?')
        .bind(nextHash, nowIso(), sessionUser.username)
        .run();
      return jsonResponse({ ok: true, message: 'Kata sandi berhasil diperbarui.' });
    }

    // -------------------------------------------------------------------------
    // WORKSPACES ("RUANGAN / DATABASE") — SUPER ADMIN ONLY
    // -------------------------------------------------------------------------
    if (pathname === '/api/workspaces' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (!canManageWorkspaces(sessionUser.role)) {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat menentukan ruangan.' }, 403);
      }
      const { results } = await env.DB.prepare(
        `SELECT w.*,
          (SELECT COUNT(*) FROM accounts a WHERE a.workspace_id = w.id) AS member_count,
          (SELECT COUNT(*) FROM links l WHERE l.workspace_id = w.id) AS link_count,
          (SELECT COUNT(*) FROM bios b WHERE b.workspace_id = w.id) AS bio_count
         FROM workspaces w ORDER BY w.created_at ASC`
      ).all();

      const workspaces: WorkspaceRoom[] = results.map((r) => ({
        id: String(r.id),
        name: String(r.name),
        description: String(r.description || ''),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        createdBy: String(r.created_by || 'admin'),
        memberCount: Number(r.member_count || 0),
        linkCount: Number(r.link_count || 0),
        bioCount: Number(r.bio_count || 0),
      }));
      return jsonResponse({ workspaces });
    }

    if (pathname === '/api/workspaces' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (!canManageWorkspaces(sessionUser.role)) {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat membuat ruangan.' }, 403);
      }
      const body = await readJsonBody(request);
      const check = validateWorkspaceInput(String(body.name || ''), body.id ? String(body.id) : undefined);
      if (!check.valid) return jsonResponse({ error: check.error }, 400);

      const exists = await env.DB.prepare('SELECT id FROM workspaces WHERE id = ? LIMIT 1')
        .bind(check.id)
        .first();
      if (exists) {
        return jsonResponse({ error: `Ruangan "${check.id}" sudah tersedia.` }, 409);
      }

      const now = nowIso();
      const desc = String(body.description || '').trim().slice(0, 160);
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO workspaces (id, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(check.id, check.name, desc, sessionUser.username, now, now),
        env.DB.prepare(
          'INSERT OR IGNORE INTO workspace_settings (workspace_id, active_domain, custom_domains_json, zapier_hook_secret, updated_at) VALUES (?, ?, ?, ?, ?)'
        ).bind(check.id, '', '[]', `tk_zap_${randomHex(12)}`, now),
      ]);

      return jsonResponse(
        {
          workspace: {
            id: check.id,
            name: check.name,
            description: desc,
            createdBy: sessionUser.username,
            createdAt: now,
            updatedAt: now,
            memberCount: 0,
            linkCount: 0,
            bioCount: 0,
          },
        },
        201
      );
    }

    if (pathname === '/api/workspaces/switch' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (!canManageWorkspaces(sessionUser.role)) {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat berpindah ruangan.' }, 403);
      }
      const body = await readJsonBody(request);
      const targetId = String(body.workspaceId || '').trim().toLowerCase();
      const ws = await env.DB.prepare('SELECT id, name FROM workspaces WHERE id = ? LIMIT 1')
        .bind(targetId)
        .first<{ id: string; name: string }>();
      if (!ws) return jsonResponse({ error: 'Ruangan tidak ditemukan.' }, 404);

      const token = await signSessionToken(
        {
          username: sessionUser.username,
          role: sessionUser.role,
          workspaceId: ws.id,
          exp: Date.now() + 7 * 86_400_000,
        },
        secret
      );
      const nextUser: AuthSessionUser = {
        ...sessionUser,
        workspaceId: ws.id,
        workspaceName: ws.name,
      };
      return jsonResponse({ token, user: nextUser }, 200, {
        'Set-Cookie': buildCookieHeader(request, token, 7 * 86400),
      });
    }

    const wsItemMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
    if (wsItemMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (!canManageWorkspaces(sessionUser.role)) {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat mengubah ruangan.' }, 403);
      }
      const wsId = decodeURIComponent(wsItemMatch[1]).toLowerCase();
      if (method === 'PATCH') {
        const body = await readJsonBody(request);
        const name = String(body.name || '').trim();
        if (name.length < 2 || name.length > 60) {
          return jsonResponse({ error: 'Nama ruangan harus 2–60 karakter.' }, 400);
        }
        const desc = typeof body.description === 'string' ? body.description.trim().slice(0, 160) : undefined;
        const existing = await env.DB.prepare('SELECT * FROM workspaces WHERE id = ? LIMIT 1')
          .bind(wsId)
          .first<Record<string, unknown>>();
        if (!existing) return jsonResponse({ error: 'Ruangan tidak ditemukan.' }, 404);

        const nextDesc = desc !== undefined ? desc : String(existing.description || '');
        await env.DB.prepare('UPDATE workspaces SET name = ?, description = ?, updated_at = ? WHERE id = ?')
          .bind(name, nextDesc, nowIso(), wsId)
          .run();
        return jsonResponse({
          workspace: {
            id: wsId,
            name,
            description: nextDesc,
            createdBy: String(existing.created_by || 'admin'),
            createdAt: String(existing.created_at),
            updatedAt: nowIso(),
          },
        });
      }

      if (wsId === DEFAULT_WORKSPACE_ID) {
        return jsonResponse({ error: 'Ruangan utama bawaan sistem tidak dapat dihapus.' }, 400);
      }
      if (wsId === sessionUser.workspaceId) {
        return jsonResponse({ error: 'Pindah ke ruangan lain terlebih dahulu sebelum menghapus ruangan ini.' }, 400);
      }
      const memberCount = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM accounts WHERE workspace_id = ?')
        .bind(wsId)
        .first<{ cnt: number }>();
      if (Number(memberCount?.cnt || 0) > 0) {
        return jsonResponse({ error: 'Pindahkan semua anggota dari ruangan ini terlebih dahulu.' }, 400);
      }
      await env.DB.batch([
        env.DB.prepare('DELETE FROM links WHERE workspace_id = ?').bind(wsId),
        env.DB.prepare('DELETE FROM clicks WHERE workspace_id = ?').bind(wsId),
        env.DB.prepare('DELETE FROM bios WHERE workspace_id = ?').bind(wsId),
        env.DB.prepare('DELETE FROM workspace_settings WHERE workspace_id = ?').bind(wsId),
        env.DB.prepare('DELETE FROM workspaces WHERE id = ?').bind(wsId),
      ]);
      return jsonResponse({ deleted: true });
    }

    // -------------------------------------------------------------------------
    // TEAM MANAGEMENT (SUPER ADMIN ONLY + WORKSPACE ASSIGNMENT)
    // -------------------------------------------------------------------------
    if (pathname === '/api/team/members' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (sessionUser.role !== 'super_admin') {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat mengelola anggota.' }, 403);
      }
      const { results } = await env.DB.prepare(
        `SELECT a.username, a.role, a.workspace_id, a.created_at, a.updated_at, w.name AS workspace_name
         FROM accounts a LEFT JOIN workspaces w ON w.id = a.workspace_id ORDER BY a.created_at ASC`
      ).all();
      const members: TeamMember[] = results.map((r) => ({
        username: String(r.username),
        role: (r.role as UserRole) || 'member',
        workspaceId: String(r.workspace_id || DEFAULT_WORKSPACE_ID),
        workspaceName: String(r.workspace_name || DEFAULT_WORKSPACE_NAME),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      }));
      return jsonResponse({ members });
    }

    if (pathname === '/api/team/members' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (sessionUser.role !== 'super_admin') {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat mengelola anggota.' }, 403);
      }
      const body = await readJsonBody(request);
      const uname = String(body.username || '').trim().toLowerCase();
      const pass = String(body.password || '');
      const role: UserRole = body.role === 'super_admin' ? 'super_admin' : 'member';
      const targetWs = String(body.workspaceId || sessionUser.workspaceId || DEFAULT_WORKSPACE_ID)
        .trim()
        .toLowerCase();

      if (!/^[a-z0-9_.-]{3,32}$/.test(uname)) {
        return jsonResponse({ error: 'Username harus 3–32 karakter (huruf kecil, angka, titik, underscore, strip).' }, 400);
      }
      if (pass.length < 6) {
        return jsonResponse({ error: 'Kata sandi anggota minimal 6 karakter.' }, 400);
      }
      const existing = await env.DB.prepare('SELECT username FROM accounts WHERE LOWER(username) = ? LIMIT 1')
        .bind(uname)
        .first();
      if (existing) {
        return jsonResponse({ error: `Username "${uname}" sudah terdaftar.` }, 409);
      }
      const ws = await env.DB.prepare('SELECT id, name FROM workspaces WHERE id = ? LIMIT 1')
        .bind(targetWs)
        .first<{ id: string; name: string }>();
      if (!ws) {
        return jsonResponse({ error: 'Ruangan/database yang dipilih tidak ditemukan.' }, 404);
      }

      const now = nowIso();
      const hash = await hashPasswordPbkdf2(pass);
      await env.DB.prepare(
        'INSERT INTO accounts (username, password_hash, role, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
        .bind(uname, hash, role, ws.id, now, now)
        .run();

      return jsonResponse(
        {
          member: {
            username: uname,
            role,
            workspaceId: ws.id,
            workspaceName: ws.name,
            createdAt: now,
            updatedAt: now,
          },
        },
        201
      );
    }

    const memberItemMatch = pathname.match(/^\/api\/team\/members\/([^/]+)$/);
    if (memberItemMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      if (sessionUser.role !== 'super_admin') {
        return jsonResponse({ error: 'Akses ditolak: hanya Super Admin yang dapat mengelola anggota.' }, 403);
      }
      const target = decodeURIComponent(memberItemMatch[1]).toLowerCase();
      const acc = await env.DB.prepare('SELECT * FROM accounts WHERE LOWER(username) = ? LIMIT 1')
        .bind(target)
        .first<Record<string, unknown>>();
      if (!acc) return jsonResponse({ error: 'Anggota tidak ditemukan.' }, 404);

      if (method === 'PATCH') {
        const body = await readJsonBody(request);
        const nextWsId = body.workspaceId
          ? String(body.workspaceId).trim().toLowerCase()
          : String(acc.workspace_id || DEFAULT_WORKSPACE_ID);
        const nextRole: UserRole =
          body.role === 'super_admin' || body.role === 'member'
            ? (body.role as UserRole)
            : (acc.role as UserRole);

        if (acc.role === 'super_admin' && nextRole !== 'super_admin') {
          const saCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM accounts WHERE role = 'super_admin'")
            .first<{ cnt: number }>();
          if (Number(saCount?.cnt || 0) <= 1) {
            return jsonResponse({ error: 'Sistem harus memiliki minimal satu Super Admin.' }, 400);
          }
        }

        const ws = await env.DB.prepare('SELECT id, name FROM workspaces WHERE id = ? LIMIT 1')
          .bind(nextWsId)
          .first<{ id: string; name: string }>();
        if (!ws) return jsonResponse({ error: 'Ruangan tujuan tidak ditemukan.' }, 404);

        const now = nowIso();
        await env.DB.prepare('UPDATE accounts SET workspace_id = ?, role = ?, updated_at = ? WHERE LOWER(username) = ?')
          .bind(ws.id, nextRole, now, target)
          .run();

        return jsonResponse({
          member: {
            username: String(acc.username),
            role: nextRole,
            workspaceId: ws.id,
            workspaceName: ws.name,
            createdAt: String(acc.created_at),
            updatedAt: now,
          },
        });
      }

      if (target === sessionUser.username.toLowerCase()) {
        return jsonResponse({ error: 'Anda tidak dapat menghapus akun yang sedang aktif digunakan.' }, 400);
      }
      if (acc.role === 'super_admin') {
        const saCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM accounts WHERE role = 'super_admin'")
          .first<{ cnt: number }>();
        if (Number(saCount?.cnt || 0) <= 1) {
          return jsonResponse({ error: 'Sistem harus memiliki minimal satu Super Admin.' }, 400);
        }
      }
      await env.DB.prepare('DELETE FROM accounts WHERE LOWER(username) = ?').bind(target).run();
      return jsonResponse({ deleted: true });
    }

    // -------------------------------------------------------------------------
    // CUSTOM DOMAINS (WORKSPACE SCOPED) & CLOUDFLARE DoH VERIFICATION
    // -------------------------------------------------------------------------
    if (pathname === '/api/settings/domains' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const settings = await getWorkspaceSettings(env.DB, sessionUser.workspaceId);
      return jsonResponse({ settings });
    }

    if (pathname === '/api/settings/domains' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const check = normalizeAndValidateDomain(String(body.domain || ''));
      if (!check.valid) return jsonResponse({ error: check.error }, 400);

      const settings = await getWorkspaceSettings(env.DB, sessionUser.workspaceId);
      if (settings.customDomains.some((d) => d.domain === check.domain)) {
        return jsonResponse({ error: `Domain "${check.domain}" sudah terhubung di ruangan ini.` }, 409);
      }
      const tier: DomainPlanTier = body.planTier === 'paid' ? 'paid' : 'free';
      settings.customDomains.push(buildCustomDomainConfig(check.domain, tier));
      if (body.setAsDefault !== false) settings.activeDomain = check.domain;
      await saveWorkspaceSettings(env.DB, sessionUser.workspaceId, settings);
      return jsonResponse({ settings }, 201);
    }

    const domainVerifyMatch = pathname.match(/^\/api\/settings\/domains\/([^/]+)\/verify$/);
    if (domainVerifyMatch && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const target = decodeURIComponent(domainVerifyMatch[1]).toLowerCase();
      const settings = await getWorkspaceSettings(env.DB, sessionUser.workspaceId);
      const entry = settings.customDomains.find((d) => d.domain === target);
      if (!entry) return jsonResponse({ error: 'Domain kustom tidak ditemukan.' }, 404);

      const body = await readJsonBody(request);
      entry.lastCheckedAt = nowIso();
      if (body.activateSandbox) {
        entry.sslStatus = 'active';
        entry.verified = true;
        entry.diagnosticMessage = 'SSL Cloudflare for SaaS diaktifkan.';
      } else {
        let matched = false;
        try {
          const dohRes = await fetch(
            `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(entry.domain)}&type=CNAME`,
            { headers: { Accept: 'application/dns-json' } }
          );
          if (dohRes.ok) {
            const dohJson = (await dohRes.json()) as { Answer?: Array<{ data?: string }> };
            matched = Boolean(
              dohJson.Answer?.some((a) => String(a.data || '').toLowerCase().includes(DEFAULT_CNAME_TARGET))
            );
          }
        } catch {
          matched = false;
        }
        entry.sslStatus = matched ? 'active' : 'pending_cname';
        entry.verified = matched;
        entry.diagnosticMessage = matched
          ? 'DNS CNAME terverifikasi via Cloudflare DoH. SSL edge aktif.'
          : `Record CNAME ${entry.domain} -> ${DEFAULT_CNAME_TARGET} belum terdeteksi di DNS publik.`;
      }

      await saveWorkspaceSettings(env.DB, sessionUser.workspaceId, settings);
      return jsonResponse({ settings });
    }

    if (pathname === '/api/settings/domains/active' && method === 'PATCH') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const clean = String(body.activeDomain || '').trim().toLowerCase();
      const settings = await getWorkspaceSettings(env.DB, sessionUser.workspaceId);
      if (clean && !settings.customDomains.some((d) => d.domain === clean)) {
        return jsonResponse({ error: 'Domain kustom belum terdaftar pada ruangan ini.' }, 404);
      }
      settings.activeDomain = clean;
      await saveWorkspaceSettings(env.DB, sessionUser.workspaceId, settings);
      return jsonResponse({ settings });
    }

    const domainDelMatch = pathname.match(/^\/api\/settings\/domains\/([^/]+)$/);
    if (domainDelMatch && method === 'DELETE') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const target = decodeURIComponent(domainDelMatch[1]).toLowerCase();
      const settings = await getWorkspaceSettings(env.DB, sessionUser.workspaceId);
      settings.customDomains = settings.customDomains.filter((d) => d.domain !== target);
      if (settings.activeDomain === target) {
        settings.activeDomain = settings.customDomains[0]?.domain || '';
      }
      await saveWorkspaceSettings(env.DB, sessionUser.workspaceId, settings);
      return jsonResponse({ settings });
    }

    // -------------------------------------------------------------------------
    // SECURITY SCANNER, API KEYS, WEBHOOKS (WORKSPACE SCOPED)
    // -------------------------------------------------------------------------
    if (pathname === '/api/security/scanner-status') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      return jsonResponse({
        heuristic: true,
        googleSafeBrowsingConfigured: Boolean(env.GOOGLE_SAFE_BROWSING_API_KEY),
        virusTotalConfigured: Boolean(env.VIRUSTOTAL_API_KEY),
        cloudflareSaasConfigured: Boolean(env.CLOUDFLARE_API_TOKEN),
      });
    }

    if (pathname === '/api/screen-url' && method === 'POST') {
      const body = await readJsonBody(request);
      const raw = String(body.url || '');
      const validation = normalizeAndValidateUrl(raw);
      const screening = screenUrlSafety(validation.valid ? validation.normalizedUrl : raw);
      return jsonResponse({ validation, screening });
    }

    if (pathname === '/api/developer/keys' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const { results } = await env.DB.prepare(
        'SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY created_at DESC'
      )
        .bind(sessionUser.workspaceId)
        .all();
      return jsonResponse({
        apiKeys: results.map((r) => ({
          id: String(r.id),
          workspaceId: String(r.workspace_id || DEFAULT_WORKSPACE_ID),
          name: String(r.name),
          prefix: String(r.prefix),
          keyHash: '',
          createdBy: String(r.created_by),
          createdAt: String(r.created_at),
          lastUsedAt: r.last_used_at ? String(r.last_used_at) : undefined,
        })),
      });
    }

    if (pathname === '/api/developer/keys' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) return jsonResponse({ error: 'Nama API Key wajib diisi.' }, 400);
      const rawKey = `tk_live_${randomHex(16)}`;
      const entry: ApiKeyEntry = {
        id: `key-${Date.now()}`,
        workspaceId: sessionUser.workspaceId,
        name,
        prefix: `${rawKey.slice(0, 14)}...${rawKey.slice(-4)}`,
        keyHash: await sha256Hex(rawKey),
        createdBy: sessionUser.username,
        createdAt: nowIso(),
      };
      await env.DB.prepare(
        'INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(entry.id, sessionUser.workspaceId, entry.name, entry.prefix, entry.keyHash, entry.createdBy, entry.createdAt)
        .run();
      return jsonResponse({ apiKey: { ...entry, keyHash: '' }, rawKey }, 201);
    }

    const keyDelMatch = pathname.match(/^\/api\/developer\/keys\/([^/]+)$/);
    if (keyDelMatch && method === 'DELETE') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      await env.DB.prepare('DELETE FROM api_keys WHERE id = ? AND workspace_id = ?')
        .bind(decodeURIComponent(keyDelMatch[1]), sessionUser.workspaceId)
        .run();
      return jsonResponse({ deleted: true });
    }

    if (pathname === '/api/developer/webhooks' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const [whRes, logRes] = await Promise.all([
        env.DB.prepare('SELECT * FROM webhooks WHERE workspace_id = ? ORDER BY created_at DESC')
          .bind(sessionUser.workspaceId)
          .all(),
        env.DB.prepare('SELECT * FROM webhook_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 30')
          .bind(sessionUser.workspaceId)
          .all(),
      ]);
      return jsonResponse({
        webhooks: whRes.results.map((w) => ({
          id: String(w.id),
          workspaceId: String(w.workspace_id || DEFAULT_WORKSPACE_ID),
          name: String(w.name),
          targetUrl: String(w.target_url),
          events: safeJsonParse(w.events_json, ['link.clicked']),
          secret: String(w.secret),
          isActive: Boolean(Number(w.is_active ?? 1)),
          createdAt: String(w.created_at),
        })),
        logs: logRes.results.map((l) => ({
          id: String(l.id),
          workspaceId: String(l.workspace_id || DEFAULT_WORKSPACE_ID),
          webhookId: String(l.webhook_id),
          event: String(l.event),
          targetUrl: String(l.target_url),
          statusCode: Number(l.status_code || 0),
          ok: Boolean(Number(l.ok || 0)),
          message: String(l.message),
          createdAt: String(l.created_at),
        })),
      });
    }

    if (pathname === '/api/developer/webhooks' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const urlCheck = normalizeAndValidateUrl(String(body.targetUrl || ''));
      if (!urlCheck.valid) return jsonResponse({ error: urlCheck.error }, 400);
      const wh: WebhookConfig = {
        id: `wh-${Date.now()}`,
        workspaceId: sessionUser.workspaceId,
        name: String(body.name || '').trim().slice(0, 60) || new URL(urlCheck.normalizedUrl).hostname,
        targetUrl: urlCheck.normalizedUrl,
        events: Array.isArray(body.events) && body.events.length > 0 ? (body.events as WebhookConfig['events']) : ['link.clicked'],
        secret: `whsec_${randomHex(12)}`,
        isActive: true,
        createdAt: nowIso(),
      };
      await env.DB.prepare(
        'INSERT INTO webhooks (id, workspace_id, name, target_url, events_json, secret, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(wh.id, sessionUser.workspaceId, wh.name, wh.targetUrl, JSON.stringify(wh.events), wh.secret, 1, wh.createdAt)
        .run();
      return jsonResponse({ webhook: wh }, 201);
    }

    const whTestMatch = pathname.match(/^\/api\/developer\/webhooks\/([^/]+)\/test$/);
    if (whTestMatch && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const whId = decodeURIComponent(whTestMatch[1]);
      const wh = await env.DB.prepare('SELECT * FROM webhooks WHERE id = ? AND workspace_id = ? LIMIT 1')
        .bind(whId, sessionUser.workspaceId)
        .first<Record<string, unknown>>();
      if (!wh) return jsonResponse({ error: 'Webhook tidak ditemukan.' }, 404);

      const logEntry: WebhookDeliveryLog = {
        id: `whlog-${Date.now()}`,
        workspaceId: sessionUser.workspaceId,
        webhookId: whId,
        event: 'link.clicked',
        targetUrl: String(wh.target_url),
        statusCode: 200,
        ok: true,
        message: 'Uji webhook dari Cloudflare Workers edge tercatat.',
        createdAt: nowIso(),
      };
      await env.DB.prepare(
        'INSERT INTO webhook_logs (id, workspace_id, webhook_id, event, target_url, status_code, ok, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(logEntry.id, sessionUser.workspaceId, whId, logEntry.event, logEntry.targetUrl, 200, 1, logEntry.message, logEntry.createdAt)
        .run();
      return jsonResponse({ log: logEntry, logs: [logEntry] });
    }

    const whDelMatch = pathname.match(/^\/api\/developer\/webhooks\/([^/]+)$/);
    if (whDelMatch && method === 'DELETE') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      await env.DB.prepare('DELETE FROM webhooks WHERE id = ? AND workspace_id = ?')
        .bind(decodeURIComponent(whDelMatch[1]), sessionUser.workspaceId)
        .run();
      return jsonResponse({ deleted: true });
    }

    // -------------------------------------------------------------------------
    // SHORTLINKS CRUD, BULK, PASSWORD UNLOCK & REST API v1 (WORKSPACE SCOPED)
    // -------------------------------------------------------------------------
    const effectiveWsForAuthOrKey =
      sessionUser?.workspaceId || apiKeyEntry?.workspaceId || DEFAULT_WORKSPACE_ID;

    if (pathname === '/api/links' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const { results } = await env.DB.prepare(
        'SELECT * FROM links WHERE workspace_id = ? ORDER BY created_at DESC'
      )
        .bind(sessionUser.workspaceId)
        .all();
      return jsonResponse({ links: results.map(rowToShortLink) });
    }

    if ((pathname === '/api/links' || pathname === '/api/v1/links') && method === 'POST') {
      if (!sessionUser && !apiKeyEntry) {
        return jsonResponse({ error: 'Otentikasi diperlukan.' }, 401);
      }
      const body = await readJsonBody(request);
      const linkType = body.linkType === 'vcard' ? 'vcard' : 'url';
      const vcard = body.vcard && typeof body.vcard === 'object' ? (body.vcard as ShortLinkItem['vcard']) : null;
      let rawTargetUrl = String(body.targetUrl || '').trim();
      if (linkType === 'vcard') {
        if (!vcard || !String(vcard.fullName || '').trim() || !String(vcard.phone || '').trim()) {
          return jsonResponse({ error: 'Nama lengkap dan nomor HP wajib diisi untuk QR Kontak vCard.' }, 400);
        }
        rawTargetUrl = String(vcard.website || '').trim() || 'https://tautkilat.id/vcard';
      }
      const urlCheck = normalizeAndValidateUrl(rawTargetUrl);
      if (!urlCheck.valid) return jsonResponse({ error: urlCheck.error }, 400);
      const safety = screenUrlSafety(urlCheck.normalizedUrl);
      if (safety.status === 'blocked') {
        return jsonResponse({ error: `URL diblokir: ${safety.reasons[0]}` }, 400);
      }

      const settings = await getWorkspaceSettings(env.DB, effectiveWsForAuthOrKey);
      let resolvedDomain = '';
      const reqDomain =
        typeof body.customDomain === 'string' ? body.customDomain.trim().toLowerCase() : settings.activeDomain;
      if (reqDomain) {
        const dc = normalizeAndValidateDomain(reqDomain);
        if (!dc.valid) return jsonResponse({ error: dc.error }, 400);
        resolvedDomain = dc.domain;
      }

      let finalSlug = '';
      if (body.customSlug && String(body.customSlug).trim()) {
        const sc = validateSlug(String(body.customSlug));
        if (!sc.valid) return jsonResponse({ error: sc.error }, 400);
        finalSlug = sc.normalizedSlug;
        const dup = await env.DB.prepare('SELECT slug FROM links WHERE slug = ? LIMIT 1')
          .bind(finalSlug)
          .first();
        if (dup) return jsonResponse({ error: `Slug "${finalSlug}" sudah digunakan.` }, 409);
      } else {
        for (let i = 0; i < 6; i++) {
          const cand = generateShortSlug(6);
          const dup = await env.DB.prepare('SELECT slug FROM links WHERE slug = ? LIMIT 1').bind(cand).first();
          if (!dup) {
            finalSlug = cand;
            break;
          }
        }
        if (!finalSlug) finalSlug = `${generateShortSlug(6)}${Date.now().toString(36).slice(-2)}`;
      }

      const plainPass = typeof body.password === 'string' ? body.password.trim() : '';
      const passHash = plainPass ? await sha256Hex(plainPass) : '';
      const now = nowIso();
      const maxClicks =
        body.maxClicks !== undefined && body.maxClicks !== null && body.maxClicks !== ''
          ? Math.max(1, Math.floor(Number(body.maxClicks)))
          : null;
      const newLink: ShortLinkItem = {
        slug: finalSlug,
        ownerId: sessionUser?.username || apiKeyEntry?.createdBy || 'api-client',
        workspaceId: effectiveWsForAuthOrKey,
        linkType,
        targetUrl: urlCheck.normalizedUrl,
        title:
          String(body.title || '').trim() ||
          (linkType === 'vcard' && vcard ? `Kartu Kontak: ${vcard.fullName}` : new URL(urlCheck.normalizedUrl).hostname),
        customDomain: resolvedDomain,
        redirectType: body.redirectType === 301 ? 301 : 302,
        isActive: true,
        hasPassword: Boolean(plainPass),
        passwordHash: passHash,
        expiresAt: typeof body.expiresAt === 'string' && body.expiresAt.trim() ? new Date(body.expiresAt).toISOString() : '',
        maxClicks,
        interstitialEnabled: Boolean(body.interstitialEnabled),
        trackingPixels: (body.trackingPixels as ShortLinkItem['trackingPixels']) || undefined,
        ogMeta: (body.ogMeta as ShortLinkItem['ogMeta']) || undefined,
        utm: (body.utm as ShortLinkItem['utm']) || undefined,
        geoRules: Array.isArray(body.geoRules) ? (body.geoRules as ShortLinkItem['geoRules']) : undefined,
        deviceRules: (body.deviceRules as ShortLinkItem['deviceRules']) || undefined,
        abVariants: Array.isArray(body.abVariants) ? (body.abVariants as ShortLinkItem['abVariants']) : undefined,
        timeRule: (body.timeRule as ShortLinkItem['timeRule']) || null,
        vcard,
        safetyStatus: safety.status,
        safetyReason: safety.reasons[0] || 'Aman',
        safetyEngine: safety.engine || 'Heuristik Lokal',
        clickCount: 0,
        createdAt: now,
        updatedAt: now,
      };

      await env.DB.prepare(
        `INSERT INTO links (
          slug, owner_id, workspace_id, link_type, target_url, title, custom_domain, redirect_type,
          is_active, has_password, password_hash, expires_at, max_clicks, interstitial_enabled,
          tracking_pixels_json, og_meta_json, utm_json, geo_rules_json, device_rules_json,
          ab_variants_json, time_rule_json, vcard_json, safety_status, safety_reason, safety_engine,
          click_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          newLink.slug,
          newLink.ownerId,
          effectiveWsForAuthOrKey,
          newLink.linkType,
          newLink.targetUrl,
          newLink.title,
          newLink.customDomain || '',
          newLink.redirectType,
          1,
          newLink.hasPassword ? 1 : 0,
          newLink.passwordHash,
          newLink.expiresAt,
          newLink.maxClicks,
          newLink.interstitialEnabled ? 1 : 0,
          newLink.trackingPixels ? JSON.stringify(newLink.trackingPixels) : null,
          newLink.ogMeta ? JSON.stringify(newLink.ogMeta) : null,
          newLink.utm ? JSON.stringify(newLink.utm) : null,
          newLink.geoRules ? JSON.stringify(newLink.geoRules) : null,
          newLink.deviceRules ? JSON.stringify(newLink.deviceRules) : null,
          newLink.abVariants ? JSON.stringify(newLink.abVariants) : null,
          newLink.timeRule ? JSON.stringify(newLink.timeRule) : null,
          newLink.vcard ? JSON.stringify(newLink.vcard) : null,
          newLink.safetyStatus,
          newLink.safetyReason,
          newLink.safetyEngine || 'Heuristik Lokal',
          0,
          now,
          now
        )
        .run();

      const shortUrl = newLink.customDomain
        ? `https://${newLink.customDomain}/${newLink.slug}`
        : `${url.origin}/s/${newLink.slug}`;
      return jsonResponse({ shortUrl, link: { ...newLink, passwordHash: '' } }, 201);
    }

    if (pathname === '/api/v1/links' && method === 'GET') {
      if (!sessionUser && !apiKeyEntry) return jsonResponse({ error: 'Otentikasi diperlukan.' }, 401);
      const { results } = await env.DB.prepare(
        'SELECT * FROM links WHERE workspace_id = ? ORDER BY created_at DESC'
      )
        .bind(effectiveWsForAuthOrKey)
        .all();
      return jsonResponse({
        count: results.length,
        links: results.map((r) => ({ ...rowToShortLink(r), passwordHash: '' })),
      });
    }

    if (pathname === '/api/links/bulk' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (rows.length === 0) return jsonResponse({ error: 'Daftar baris tidak boleh kosong.' }, 400);
      const settings = await getWorkspaceSettings(env.DB, sessionUser.workspaceId);
      const requestedDomain =
        typeof body.customDomain === 'string' ? body.customDomain.trim().toLowerCase() : settings.activeDomain;
      const results: BulkCreateRowResult[] = [];
      const createdLinks: ShortLinkItem[] = [];
      const now = nowIso();

      for (let i = 0; i < Math.min(rows.length, 100); i++) {
        const r = rows[i] as Record<string, unknown>;
        const rowNumber = Number(r.rowNumber || i + 1);
        const uc = normalizeAndValidateUrl(String(r.targetUrl || ''));
        if (!uc.valid) {
          results.push({ rowNumber, targetUrl: String(r.targetUrl || ''), slug: '', customDomain: requestedDomain, status: 'error', reason: uc.error });
          continue;
        }
        const slug = r.slug && String(r.slug).trim() ? String(r.slug).trim().toLowerCase() : generateShortSlug(6);
        const dup = await env.DB.prepare('SELECT slug FROM links WHERE slug = ? LIMIT 1').bind(slug).first();
        if (dup) {
          results.push({ rowNumber, targetUrl: uc.normalizedUrl, slug, customDomain: requestedDomain, status: 'skipped', reason: `Slug "${slug}" sudah dipakai.` });
          continue;
        }
        const item: ShortLinkItem = {
          slug,
          ownerId: sessionUser.username,
          workspaceId: sessionUser.workspaceId,
          linkType: 'url',
          targetUrl: uc.normalizedUrl,
          title: String(r.title || '').trim() || new URL(uc.normalizedUrl).hostname,
          customDomain: requestedDomain,
          redirectType: r.redirectType === 301 ? 301 : 302,
          isActive: true,
          hasPassword: false,
          passwordHash: '',
          expiresAt: '',
          safetyStatus: 'safe',
          safetyReason: 'Aman',
          safetyEngine: 'Heuristik Lokal',
          clickCount: 0,
          createdAt: now,
          updatedAt: now,
        };
        await env.DB.prepare(
          `INSERT INTO links (slug, owner_id, workspace_id, link_type, target_url, title, custom_domain, redirect_type, is_active, has_password, password_hash, expires_at, safety_status, safety_reason, safety_engine, click_count, created_at, updated_at)
           VALUES (?, ?, ?, 'url', ?, ?, ?, ?, 1, 0, '', '', 'safe', 'Aman', 'Heuristik Lokal', 0, ?, ?)`
        )
          .bind(item.slug, item.ownerId, sessionUser.workspaceId, item.targetUrl, item.title, item.customDomain || '', item.redirectType, now, now)
          .run();
        createdLinks.push(item);
        results.push({ rowNumber, targetUrl: item.targetUrl, slug: item.slug, customDomain: requestedDomain, status: 'created', link: item });
      }
      return jsonResponse({ results, createdLinks, createdCount: createdLinks.length, skippedCount: results.length - createdLinks.length }, 201);
    }

    const linkUnlockMatch = pathname.match(/^\/api\/links\/([^/]+)\/unlock$/);
    if (linkUnlockMatch && method === 'POST') {
      const slug = decodeURIComponent(linkUnlockMatch[1]).toLowerCase();
      const body = await readJsonBody(request);
      const row = await env.DB.prepare('SELECT * FROM links WHERE slug = ? LIMIT 1').bind(slug).first();
      if (!row) return jsonResponse({ error: 'Tautan tidak ditemukan.' }, 404);
      const link = rowToShortLink(row);
      if (!link.isActive || isLinkExpired(link.expiresAt) || isLinkQuotaExceeded(link.clickCount, link.maxClicks)) {
        return jsonResponse({ error: 'Tautan tidak aktif, kadaluarsa, atau kuota klik tercapai.' }, 410);
      }
      if (link.hasPassword && !(await verifyPasswordFlexible(String(body.password || ''), link.passwordHash))) {
        return jsonResponse({ error: 'Kata sandi salah. Silakan coba lagi.' }, 401);
      }
      await env.DB.prepare('UPDATE links SET click_count = click_count + 1 WHERE slug = ?').bind(slug).run();
      const resolved = resolveTargetDestination(link);
      return jsonResponse({ targetUrl: resolved.finalUrl, redirectType: link.redirectType });
    }

    const linkVcardMatch = pathname.match(/^\/api\/links\/([^/]+)\/vcard$/);
    if (linkVcardMatch && method === 'GET') {
      const slug = decodeURIComponent(linkVcardMatch[1]).toLowerCase();
      const row = await env.DB.prepare('SELECT * FROM links WHERE slug = ? LIMIT 1').bind(slug).first();
      if (!row) return jsonResponse({ error: 'vCard tidak ditemukan.' }, 404);
      const link = rowToShortLink(row);
      if (!link.isActive || link.linkType !== 'vcard' || !link.vcard) {
        return jsonResponse({ error: 'Kartu kontak tidak ditemukan.' }, 404);
      }
      ctx.waitUntil(env.DB.prepare('UPDATE links SET click_count = click_count + 1 WHERE slug = ?').bind(slug).run());
      return new Response(buildVCardPayload(link.vcard), {
        headers: {
          'Content-Type': 'text/vcard; charset=utf-8',
          'Content-Disposition': `attachment; filename="${slug}.vcf"`,
        },
      });
    }

    const linkItemMatch = pathname.match(/^\/api\/links\/([^/]+)$/);
    if (linkItemMatch) {
      const slug = decodeURIComponent(linkItemMatch[1]).toLowerCase();
      if (method === 'GET') {
        const row = await env.DB.prepare('SELECT * FROM links WHERE slug = ? LIMIT 1').bind(slug).first();
        if (!row) return jsonResponse({ error: 'Tautan tidak ditemukan.' }, 404);
        const link = rowToShortLink(row);
        const resolved = resolveTargetDestination(link);
        return jsonResponse({
          link: {
            ...link,
            passwordHash: '',
            targetUrl: link.hasPassword ? '' : resolved.finalUrl,
          },
          expired: isLinkExpired(link.expiresAt),
          quotaExceeded: isLinkQuotaExceeded(link.clickCount, link.maxClicks),
        });
      }

      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const row = await env.DB.prepare('SELECT * FROM links WHERE slug = ? AND workspace_id = ? LIMIT 1')
        .bind(slug, sessionUser.workspaceId)
        .first();
      if (!row) return jsonResponse({ error: 'Tautan tidak ditemukan di ruangan Anda.' }, 404);
      const current = rowToShortLink(row);

      if (method === 'DELETE') {
        await env.DB.prepare('DELETE FROM links WHERE slug = ? AND workspace_id = ?')
          .bind(slug, sessionUser.workspaceId)
          .run();
        return jsonResponse({ deleted: true });
      }

      if (method === 'PATCH') {
        const body = await readJsonBody(request);
        let nextSlug = current.slug;
        if (typeof body.newSlug === 'string' && body.newSlug.trim() && body.newSlug.trim().toLowerCase() !== current.slug) {
          const sc = validateSlug(body.newSlug);
          if (!sc.valid) return jsonResponse({ error: sc.error }, 400);
          const dup = await env.DB.prepare('SELECT slug FROM links WHERE slug = ? LIMIT 1').bind(sc.normalizedSlug).first();
          if (dup) return jsonResponse({ error: `Slug "${sc.normalizedSlug}" sudah digunakan.` }, 409);
          nextSlug = sc.normalizedSlug;
        }
        let nextUrl = current.targetUrl;
        if (typeof body.targetUrl === 'string' && body.targetUrl.trim()) {
          const uc = normalizeAndValidateUrl(body.targetUrl);
          if (!uc.valid) return jsonResponse({ error: uc.error }, 400);
          nextUrl = uc.normalizedUrl;
        }
        let nextHasPassword = current.hasPassword;
        let nextPasswordHash = current.passwordHash;
        if (body.clearPassword === true) {
          nextHasPassword = false;
          nextPasswordHash = '';
        } else if (typeof body.password === 'string' && body.password.trim()) {
          nextHasPassword = true;
          nextPasswordHash = await sha256Hex(body.password.trim());
        }

        const updated: ShortLinkItem = {
          ...current,
          slug: nextSlug,
          targetUrl: nextUrl,
          title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : current.title,
          customDomain: typeof body.customDomain === 'string' ? body.customDomain.trim().toLowerCase() : current.customDomain,
          isActive: typeof body.isActive === 'boolean' ? body.isActive : current.isActive,
          redirectType: body.redirectType === 301 || body.redirectType === 302 ? body.redirectType : current.redirectType,
          hasPassword: nextHasPassword,
          passwordHash: nextPasswordHash,
          expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : current.expiresAt,
          maxClicks: body.maxClicks !== undefined ? (body.maxClicks as number | null) : current.maxClicks,
          interstitialEnabled:
            typeof body.interstitialEnabled === 'boolean' ? body.interstitialEnabled : current.interstitialEnabled,
          trackingPixels:
            body.trackingPixels !== undefined ? (body.trackingPixels as ShortLinkItem['trackingPixels']) : current.trackingPixels,
          ogMeta: body.ogMeta !== undefined ? (body.ogMeta as ShortLinkItem['ogMeta']) : current.ogMeta,
          utm: body.utm !== undefined ? (body.utm as ShortLinkItem['utm']) : current.utm,
          geoRules: body.geoRules !== undefined ? (body.geoRules as ShortLinkItem['geoRules']) : current.geoRules,
          deviceRules: body.deviceRules !== undefined ? (body.deviceRules as ShortLinkItem['deviceRules']) : current.deviceRules,
          abVariants: body.abVariants !== undefined ? (body.abVariants as ShortLinkItem['abVariants']) : current.abVariants,
          timeRule: body.timeRule !== undefined ? (body.timeRule as ShortLinkItem['timeRule']) : current.timeRule,
          vcard: body.vcard !== undefined ? (body.vcard as ShortLinkItem['vcard']) : current.vcard,
          updatedAt: nowIso(),
        };

        await env.DB.prepare(
          `UPDATE links SET
            slug = ?, target_url = ?, title = ?, custom_domain = ?, redirect_type = ?, is_active = ?,
            has_password = ?, password_hash = ?, expires_at = ?, max_clicks = ?, interstitial_enabled = ?,
            tracking_pixels_json = ?, og_meta_json = ?, utm_json = ?, geo_rules_json = ?,
            device_rules_json = ?, ab_variants_json = ?, time_rule_json = ?, vcard_json = ?, updated_at = ?
           WHERE slug = ? AND workspace_id = ?`
        )
          .bind(
            updated.slug,
            updated.targetUrl,
            updated.title,
            updated.customDomain || '',
            updated.redirectType,
            updated.isActive ? 1 : 0,
            updated.hasPassword ? 1 : 0,
            updated.passwordHash,
            updated.expiresAt,
            updated.maxClicks ?? null,
            updated.interstitialEnabled ? 1 : 0,
            updated.trackingPixels ? JSON.stringify(updated.trackingPixels) : null,
            updated.ogMeta ? JSON.stringify(updated.ogMeta) : null,
            updated.utm ? JSON.stringify(updated.utm) : null,
            updated.geoRules ? JSON.stringify(updated.geoRules) : null,
            updated.deviceRules ? JSON.stringify(updated.deviceRules) : null,
            updated.abVariants ? JSON.stringify(updated.abVariants) : null,
            updated.timeRule ? JSON.stringify(updated.timeRule) : null,
            updated.vcard ? JSON.stringify(updated.vcard) : null,
            updated.updatedAt,
            slug,
            sessionUser.workspaceId
          )
          .run();

        if (nextSlug !== slug) {
          await env.DB.prepare('UPDATE clicks SET slug = ? WHERE slug = ? AND workspace_id = ?')
            .bind(nextSlug, slug, sessionUser.workspaceId)
            .run();
        }
        return jsonResponse({ link: updated, previousSlug: slug });
      }
    }

    // -------------------------------------------------------------------------
    // ANALYTICS (WORKSPACE SCOPED)
    // -------------------------------------------------------------------------
    if (pathname === '/api/analytics' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const slugParam = url.searchParams.get('slug');
      const filterSlug = slugParam && slugParam !== 'all' ? slugParam.toLowerCase() : undefined;
      const summary = await computeD1Analytics(env.DB, sessionUser.workspaceId, filterSlug);
      return jsonResponse(summary);
    }

    // -------------------------------------------------------------------------
    // LINK-IN-BIO + PER-ITEM PASSWORD PROTECTION (WORKSPACE SCOPED)
    // -------------------------------------------------------------------------
    if (pathname === '/api/bios' && method === 'GET') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const { results } = await env.DB.prepare(
        'SELECT * FROM bios WHERE workspace_id = ? ORDER BY updated_at DESC'
      )
        .bind(sessionUser.workspaceId)
        .all();
      return jsonResponse({
        profiles: results.map((r) => sanitizeBioProfileForDashboard(rowToBioProfile(r))),
      });
    }

    if (pathname === '/api/bios' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const hc = validateSlug(String(body.handle || ''));
      if (!hc.valid) return jsonResponse({ error: hc.error }, 400);
      const dup = await env.DB.prepare('SELECT handle FROM bios WHERE handle = ? LIMIT 1')
        .bind(hc.normalizedSlug)
        .first();
      if (dup) return jsonResponse({ error: `Handle "/u/${hc.normalizedSlug}" sudah digunakan.` }, 409);

      const displayName = String(body.displayName || '').trim();
      if (!displayName) return jsonResponse({ error: 'Nama tampilan profil wajib diisi.' }, 400);

      const now = nowIso();
      const items = await resolveBioItemsWithPasswords(
        Array.isArray(body.items) ? body.items : [],
        [],
        sessionUser.username
      );
      const created: BioProfile = {
        handle: hc.normalizedSlug,
        ownerId: sessionUser.username,
        workspaceId: sessionUser.workspaceId,
        displayName: displayName.slice(0, 80),
        bio: String(body.bio || '').trim().slice(0, 280),
        theme: (body.theme as BioProfile['theme']) || 'cobalt',
        templateId: (body.templateId as BioProfile['templateId']) || 'minimal-card',
        customDomain: String(body.customDomain || '').trim().toLowerCase(),
        avatarUrl:
          typeof body.avatarUrl === 'string'
            ? body.avatarUrl.trim()
            : '/src/assets/images/avatar_bio_creator_1794832316229.jpg',
        backgroundImageUrl: typeof body.backgroundImageUrl === 'string' ? body.backgroundImageUrl.trim() : '',
        backgroundOverlay: (body.backgroundOverlay as BioProfile['backgroundOverlay']) || 'dark',
        items,
        createdAt: now,
        updatedAt: now,
      };

      await env.DB.prepare(
        `INSERT INTO bios (handle, owner_id, workspace_id, display_name, bio, theme, template_id, custom_domain, avatar_url, background_image_url, background_overlay, items_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          created.handle,
          created.ownerId,
          sessionUser.workspaceId,
          created.displayName,
          created.bio,
          created.theme,
          created.templateId,
          created.customDomain || '',
          created.avatarUrl || '',
          created.backgroundImageUrl || '',
          created.backgroundOverlay || 'dark',
          JSON.stringify(items),
          now,
          now
        )
        .run();

      return jsonResponse({ profile: sanitizeBioProfileForDashboard(created) }, 201);
    }

    const bioUnlockItemMatch = pathname.match(/^\/api\/bio\/([^/]+)\/items\/([^/]+)\/unlock$/);
    if (bioUnlockItemMatch && method === 'POST') {
      const handle = decodeURIComponent(bioUnlockItemMatch[1]).toLowerCase();
      const itemId = decodeURIComponent(bioUnlockItemMatch[2]);
      const body = await readJsonBody(request);
      const row = await env.DB.prepare('SELECT * FROM bios WHERE handle = ? LIMIT 1').bind(handle).first();
      if (!row) return jsonResponse({ error: 'Profil Link-in-Bio tidak ditemukan.' }, 404);
      const profile = rowToBioProfile(row);
      const item = profile.items.find((i) => i.id === itemId && i.isActive);
      if (!item) return jsonResponse({ error: 'Tautan bio tidak ditemukan atau disembunyikan.' }, 404);

      if (item.hasPassword && !(await verifyPasswordFlexible(String(body.password || ''), item.passwordHash || ''))) {
        return jsonResponse({ error: 'Kata sandi tautan bio salah.' }, 401);
      }

      item.clicks += 1;
      await env.DB.prepare('UPDATE bios SET items_json = ?, updated_at = ? WHERE handle = ?')
        .bind(JSON.stringify(profile.items), nowIso(), handle)
        .run();
      return jsonResponse({ url: item.url });
    }

    const bioClickMatch = pathname.match(/^\/api\/bio\/([^/]+)\/click$/);
    if (bioClickMatch && method === 'POST') {
      const handle = decodeURIComponent(bioClickMatch[1]).toLowerCase();
      const body = await readJsonBody(request);
      const row = await env.DB.prepare('SELECT * FROM bios WHERE handle = ? LIMIT 1').bind(handle).first();
      if (!row) return jsonResponse({ error: 'Profil tidak ditemukan.' }, 404);
      const profile = rowToBioProfile(row);
      const item = profile.items.find((i) => i.id === String(body.itemId || ''));
      if (item) {
        item.clicks += 1;
        await env.DB.prepare('UPDATE bios SET items_json = ? WHERE handle = ?')
          .bind(JSON.stringify(profile.items), handle)
          .run();
      }
      return jsonResponse({ ok: true });
    }

    const bioMatch = pathname.match(/^\/api\/bio\/([^/]+)$/);
    if (bioMatch) {
      const handle = decodeURIComponent(bioMatch[1]).toLowerCase();
      if (method === 'GET') {
        const row = await env.DB.prepare('SELECT * FROM bios WHERE handle = ? LIMIT 1').bind(handle).first();
        if (!row) return jsonResponse({ error: 'Profil Link-in-Bio tidak ditemukan.' }, 404);
        return jsonResponse({ profile: maskProtectedBioProfileForPublic(rowToBioProfile(row)) });
      }

      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const row = await env.DB.prepare('SELECT * FROM bios WHERE handle = ? AND workspace_id = ? LIMIT 1')
        .bind(handle, sessionUser.workspaceId)
        .first();

      if (method === 'DELETE') {
        if (!row) return jsonResponse({ error: 'Profil Link-in-Bio tidak ditemukan di ruangan ini.' }, 404);
        await env.DB.prepare('DELETE FROM bios WHERE handle = ? AND workspace_id = ?')
          .bind(handle, sessionUser.workspaceId)
          .run();
        return jsonResponse({ deleted: true });
      }

      if (method === 'PUT') {
        const body = await readJsonBody(request);
        const displayName = String(body.displayName || '').trim();
        if (!displayName) return jsonResponse({ error: 'Nama tampilan tidak boleh kosong.' }, 400);

        const prev = row ? rowToBioProfile(row) : undefined;
        let targetHandle = handle;
        if (typeof body.newHandle === 'string' && body.newHandle.trim() && body.newHandle.trim().toLowerCase() !== handle) {
          const hc = validateSlug(body.newHandle);
          if (!hc.valid) return jsonResponse({ error: hc.error }, 400);
          const dup = await env.DB.prepare('SELECT handle FROM bios WHERE handle = ? LIMIT 1')
            .bind(hc.normalizedSlug)
            .first();
          if (dup) return jsonResponse({ error: `Handle "/u/${hc.normalizedSlug}" sudah digunakan.` }, 409);
          targetHandle = hc.normalizedSlug;
        }

        const nextItems = await resolveBioItemsWithPasswords(
          Array.isArray(body.items) ? body.items : [],
          prev?.items || [],
          sessionUser.username
        );
        const now = nowIso();
        const updated: BioProfile = {
          handle: targetHandle,
          ownerId: prev?.ownerId || sessionUser.username,
          workspaceId: sessionUser.workspaceId,
          displayName: displayName.slice(0, 80),
          bio: String(body.bio || '').trim().slice(0, 280),
          theme: (body.theme as BioProfile['theme']) || 'cobalt',
          templateId: (body.templateId as BioProfile['templateId']) || 'minimal-card',
          customDomain: String(body.customDomain || '').trim().toLowerCase(),
          avatarUrl:
            typeof body.avatarUrl === 'string'
              ? body.avatarUrl.trim()
              : prev?.avatarUrl || '/src/assets/images/avatar_bio_creator_1794832316229.jpg',
          backgroundImageUrl:
            typeof body.backgroundImageUrl === 'string'
              ? body.backgroundImageUrl.trim()
              : prev?.backgroundImageUrl || '',
          backgroundOverlay: (body.backgroundOverlay as BioProfile['backgroundOverlay']) || prev?.backgroundOverlay || 'dark',
          items: nextItems,
          createdAt: prev?.createdAt || now,
          updatedAt: now,
        };

        if (row) {
          await env.DB.prepare(
            `UPDATE bios SET
              handle = ?, display_name = ?, bio = ?, theme = ?, template_id = ?, custom_domain = ?,
              avatar_url = ?, background_image_url = ?, background_overlay = ?, items_json = ?, updated_at = ?
             WHERE handle = ? AND workspace_id = ?`
          )
            .bind(
              updated.handle,
              updated.displayName,
              updated.bio,
              updated.theme,
              updated.templateId,
              updated.customDomain || '',
              updated.avatarUrl || '',
              updated.backgroundImageUrl || '',
              updated.backgroundOverlay || 'dark',
              JSON.stringify(nextItems),
              now,
              handle,
              sessionUser.workspaceId
            )
            .run();
        } else {
          await env.DB.prepare(
            `INSERT INTO bios (handle, owner_id, workspace_id, display_name, bio, theme, template_id, custom_domain, avatar_url, background_image_url, background_overlay, items_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              updated.handle,
              updated.ownerId,
              sessionUser.workspaceId,
              updated.displayName,
              updated.bio,
              updated.theme,
              updated.templateId,
              updated.customDomain || '',
              updated.avatarUrl || '',
              updated.backgroundImageUrl || '',
              updated.backgroundOverlay || 'dark',
              JSON.stringify(nextItems),
              now,
              now
            )
            .run();
        }

        return jsonResponse({ profile: sanitizeBioProfileForDashboard(updated), previousHandle: handle });
      }
    }

    // -------------------------------------------------------------------------
    // ZAPIER & CRYPTO SANDBOX
    // -------------------------------------------------------------------------
    if (pathname === '/api/integrations/zapier/shorten' && method === 'POST') {
      if (!sessionUser && !apiKeyEntry) {
        return jsonResponse({ error: 'Sesi atau API Key dibutuhkan.' }, 401);
      }
      const body = await readJsonBody(request);
      const uc = normalizeAndValidateUrl(String(body.url || body.targetUrl || ''));
      if (!uc.valid) return jsonResponse({ error: uc.error }, 400);
      const slug = body.slug ? String(body.slug).trim().toLowerCase() : generateShortSlug(6);
      const now = nowIso();
      const wsId = effectiveWsForAuthOrKey;
      await env.DB.prepare(
        `INSERT INTO links (slug, owner_id, workspace_id, link_type, target_url, title, custom_domain, redirect_type, is_active, has_password, password_hash, expires_at, safety_status, safety_reason, safety_engine, click_count, created_at, updated_at)
         VALUES (?, ?, ?, 'url', ?, ?, '', 302, 1, 0, '', '', 'safe', 'Aman', 'Heuristik Lokal', 0, ?, ?)`
      )
        .bind(
          slug,
          sessionUser?.username || 'zapier',
          wsId,
          uc.normalizedUrl,
          String(body.title || `Zapier · ${body.source_app || 'Automation'}`),
          now,
          now
        )
        .run();
      return jsonResponse(
        {
          status: 'success',
          integration: String(body.source_app || 'Zapier / Make'),
          shortUrl: `${url.origin}/s/${slug}`,
          slug,
          targetUrl: uc.normalizedUrl,
          createdAt: now,
        },
        201
      );
    }

    if (pathname === '/api/crypto-sandbox' && method === 'POST') {
      if (!sessionUser) return jsonResponse({ error: 'Silakan login terlebih dahulu.' }, 401);
      const body = await readJsonBody(request);
      const action = String(body.action || '');
      if (action === 'hash_password') {
        const plain = String(body.password || '');
        if (!plain) return jsonResponse({ error: 'Password tidak boleh kosong.' }, 400);
        return jsonResponse({ hash: await hashPasswordPbkdf2(plain) });
      }
      if (action === 'encrypt') {
        const plain = String(body.text || '');
        if (!plain) return jsonResponse({ error: 'Teks rahasia tidak boleh kosong.' }, 400);
        const keyDigest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(String(body.secretKey || 'TautKilat-Default-Key'))
        );
        const aesKey = await crypto.subtle.importKey('raw', keyDigest, { name: 'AES-GCM' }, false, ['encrypt']);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const cipherBuf = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv },
          aesKey,
          new TextEncoder().encode(plain)
        );
        return jsonResponse({
          encrypted: `gcm.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipherBuf))}`,
        });
      }
      if (action === 'decrypt') {
        const parts = String(body.cipherPayload || '').split('.');
        if (parts.length !== 3 || parts[0] !== 'gcm') {
          return jsonResponse({ error: 'Ciphertext tidak valid.' }, 400);
        }
        try {
          const keyDigest = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(String(body.secretKey || 'TautKilat-Default-Key'))
          );
          const aesKey = await crypto.subtle.importKey('raw', keyDigest, { name: 'AES-GCM' }, false, ['decrypt']);
          const plainBuf = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: fromBase64Url(parts[1]) },
            aesKey,
            fromBase64Url(parts[2])
          );
          return jsonResponse({ decrypted: new TextDecoder().decode(plainBuf) });
        } catch {
          return jsonResponse({ error: 'Dekripsi gagal: kunci salah atau data berubah.' }, 400);
        }
      }
    }

    return jsonResponse({ error: `Endpoint ${pathname} tidak ditemukan.` }, 404);
  },
};
