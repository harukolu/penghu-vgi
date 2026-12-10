/**
 * 澎湖活地名 VGI 調查系統 — 正式上線版伺服器 (Production V1.0)
 * 架構與資安防護摘要：
 * - 零第三方 npm 相依套件（僅採用 Node.js 22+ 內建 http / https / sqlite / crypto / fs / path），大幅縮減供應鏈風險
 * - SQLite WAL 模式持久化資料庫（預設 data/penghu_vgi_prod.sqlite），自動匯入 139 處澎管處基準景點（歸零研究起點計數）
 * - 嚴格「前台填入、後台審核」隔離機制：所有匿名填答進入 pending 佇列，未經核准絕不寫入公開點位資料庫
 * - 公開端點資料最小化（PII 去識別化）：公開 API 絕不回傳受訪者問卷、信箱、稱呼、工作階段編號與原始 IP
 * - 多層惡意攻擊防禦：嚴格 CSP / 安全標頭、CORS 白名單、scrypt + timingSafeEqual 身分驗證、可撤銷 HMAC-SHA256 權杖、
 *   一次性 SSE 票券、editToken 防竄改校驗、隱私雜湊限流防暴力破解、誘捕欄位 (Honeypot)、Prototype Pollution 防護與端點大小上限
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { DatabaseSync } = require('node:sqlite');

/* ---------- 1. 環境設定與密碼雜湊初始化 ---------- */
const PORT = Number(process.env.PORT || 3000);
const NODE_ENV = process.env.NODE_ENV || 'production';
const TRUST_PROXY = String(process.env.TRUST_PROXY || '').toLowerCase() === 'true';
const PUB_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = process.env.SQLITE_PATH ? path.resolve(process.env.SQLITE_PATH) : path.join(DATA_DIR, 'penghu_vgi_prod.sqlite');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const CORS_ALLOWED_ORIGINS = new Set(
  String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean)
);

const TOKEN_SECRET =
  (process.env.TOKEN_SECRET && process.env.TOKEN_SECRET.trim()) ||
  crypto.randomBytes(32).toString('hex');

const RATE_SALT = crypto.randomBytes(32);

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();

function createScryptHash(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyScryptHash(plain, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(plain), salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

let ADMIN_PASSWORD_HASH = (process.env.ADMIN_PASSWORD_HASH || '').trim();
let generatedBootPassword = null;

if (!ADMIN_PASSWORD_HASH) {
  const envPwd = (process.env.ADMIN_PASSWORD || '').trim();
  if (envPwd) {
    ADMIN_PASSWORD_HASH = createScryptHash(envPwd);
  } else {
    generatedBootPassword = crypto.randomBytes(15).toString('base64url');
    ADMIN_PASSWORD_HASH = createScryptHash(generatedBootPassword);
  }
}

function safeStrEq(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) {
    // Run equal-length compare to keep timing constant
    crypto.timingSafeEqual(ba, Buffer.alloc(ba.length));
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

/* ---------- 2. UTC+8 時間引擎與地名輔助 ---------- */
function toUTC8ISO(dateInput) {
  const d = dateInput instanceof Date ? dateInput : (dateInput ? new Date(dateInput) : new Date());
  if (Number.isNaN(d.getTime())) return '';
  const shifted = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`;
}
const nowUTC8ISO = () => toUTC8ISO(new Date());

function parseParentheticalAliases(rawTitle) {
  const raw = String(rawTitle || '').trim();
  const aliases = [];
  const regex = /[（(]([^）)]+)[）)]/g;
  let m;
  while ((m = regex.exec(raw)) !== null) {
    m[1].trim().split(/[、/／,，;；]+/).forEach((part) => {
      const clean = part.trim();
      if (clean && !aliases.includes(clean)) aliases.push(clean);
    });
  }
  let mainName = raw.replace(/\s*[（(][^）)]+[）)]\s*/g, '').trim();
  if (!mainName) mainName = raw;
  return { mainName, parenAliases: aliases, rawTitle: raw };
}

function inPenghuBounds(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= 23.05 && lat <= 23.95 && lon >= 119.15 && lon <= 119.90;
}

function detectTownship(lat, lon) {
  const la = Number(lat), lo = Number(lon);
  if (la < 23.27) return '七美鄉';
  if (la < 23.44) return '望安鄉';
  if (lo < 119.538 && la >= 23.55 && la <= 23.67) return '西嶼鄉';
  if (la >= 23.625) return '白沙鄉';
  if (lo >= 119.605 && la >= 23.54 && la < 23.63) return '湖西鄉';
  return '馬公市';
}

function formatAdminRemark(sub) {
  if (sub && sub.finalConfirmed) {
    const cm = sub.checkoutMeta;
    const extra = cm && (cm.email || cm.opinion || cm.contactName) ? '（含聯絡或意見回饋）' : '';
    return `使用者已點選完成送出（最終確認完訪${extra}）`;
  }
  return '未點選完成送出（前台填答已進入後台待審核佇列）';
}

function cleanStr(val, maxLen) {
  return String(val == null ? '' : val).trim().slice(0, maxLen);
}

/* ---------- 3. SQLite WAL 資料庫初始化與 139 處澎管處景點自動預載 ---------- */
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS places (
    id TEXT PRIMARY KEY,
    public_json TEXT NOT NULL,
    internal_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'approved',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    session_id TEXT,
    place_id TEXT,
    profile_json TEXT NOT NULL DEFAULT '{}',
    data_json TEXT NOT NULL DEFAULT '{}',
    final_confirmed INTEGER NOT NULL DEFAULT 0,
    confirmed_at TEXT NOT NULL DEFAULT '',
    checkout_json TEXT,
    admin_remark TEXT NOT NULL DEFAULT '',
    review_note TEXT NOT NULL DEFAULT '',
    reviewed_at TEXT NOT NULL DEFAULT '',
    edit_token_hash TEXT NOT NULL DEFAULT '',
    user_id TEXT DEFAULT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    survey_profile_json TEXT NOT NULL DEFAULT '{}',
    survey_completed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_subs_status ON submissions (status);
  CREATE INDEX IF NOT EXISTS idx_subs_session ON submissions (session_id);
  CREATE INDEX IF NOT EXISTS idx_subs_type ON submissions (type);

  CREATE TABLE IF NOT EXISTS site_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    config_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
`);

try {
  const subCols = db.prepare('PRAGMA table_info(submissions)').all();
  if (!subCols.some((c) => c.name === 'user_id')) {
    db.exec('ALTER TABLE submissions ADD COLUMN user_id TEXT DEFAULT NULL;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_subs_user ON submissions (user_id);');
} catch (_) {}

function inTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

function getRev() {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'rev'").get();
  return row ? Number(row.value) || 0 : 0;
}

function bumpRev() {
  const next = getRev() + 1;
  db.prepare("INSERT INTO meta (key, value) VALUES ('rev', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(next));
  return next;
}

function getTokenEpoch() {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'token_epoch'").get();
  if (!row) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('token_epoch', '1')").run();
    return 1;
  }
  return Number(row.value) || 1;
}

function bumpTokenEpoch() {
  const next = getTokenEpoch() + 1;
  db.prepare("INSERT INTO meta (key, value) VALUES ('token_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(next));
  return next;
}

function logAudit(actor, action, targetId, summary) {
  db.prepare('INSERT INTO audit_logs (actor, action, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?)').run(
    cleanStr(actor, 60),
    cleanStr(action, 60),
    cleanStr(targetId, 120),
    cleanStr(summary, 300),
    nowUTC8ISO()
  );
}

function loadCanonicalCoreDefaults() {
  const corePath = path.join(PUB_DIR, 'shared', 'core.js');
  const seedPath = path.join(PUB_DIR, 'shared', 'nsa-seed.js');
  const ctx = vm.createContext({
    window: null,
    console,
    Math,
    Date,
    JSON
  });
  ctx.window = ctx;
  ctx.self = ctx;
  if (fs.existsSync(seedPath)) {
    vm.runInContext(fs.readFileSync(seedPath, 'utf8'), ctx);
  }
  if (fs.existsSync(corePath)) {
    vm.runInContext(fs.readFileSync(corePath, 'utf8'), ctx);
  }
  return {
    places: ctx.PenghuCore ? ctx.PenghuCore.DemoStore.buildCleanSeedPlaces ? ctx.PenghuCore.DemoStore.buildCleanSeedPlaces() : null : null,
    seedRaw: ctx.PENGHU_NSA_SEED || [],
    defaultConfig: ctx.PenghuCore ? ctx.PenghuCore.DEFAULT_SITE_CONFIG : {}
  };
}

function buildCleanInitialPlaces(seedArray) {
  const ts = '2026-12-07T00:00:00+08:00';
  return (seedArray || []).map((s, idx) => {
    const parsed = parseParentheticalAliases(s.rawTitle || s.name);
    const aliasList = [];
    parsed.parenAliases.forEach((an, j) => {
      aliasList.push({
        id: `${s.id || ('nsa-' + (idx + 1))}-pa${j}`,
        name: an,
        kind: '別名',
        usage: 'active',
        role: 'official',
        note: `剖析自澎管處原景點名稱括號標註（${parsed.rawTitle}）`,
        endorsements: 0,
        knowledge: { active: 0, passive: 0, unknown: 0 },
        createdAt: ts
      });
    });
    (s.extraAliases || []).forEach((ea, j) => {
      if (ea && ea.name && !aliasList.some((x) => x.name === ea.name)) {
        aliasList.push({
          id: `${s.id || ('nsa-' + (idx + 1))}-ea${j}`,
          name: ea.name,
          kind: '地方俗稱',
          usage: ea.usage || 'active',
          role: ea.role || 'resident',
          note: ea.note || '',
          endorsements: 0,
          knowledge: { active: 0, passive: 0, unknown: 0 },
          createdAt: ts
        });
      }
    });
    return {
      id: s.id || `nsa-${String(idx + 1).padStart(3, '0')}`,
      name: parsed.mainName,
      rawNsaTitle: parsed.rawTitle,
      system: s.system || '馬公本島系統',
      township: s.township || detectTownship(s.lat, s.lon),
      category: s.category || '自然風景類',
      lat: Number(s.lat),
      lon: Number(s.lon),
      intro: s.intro || '',
      source: 'nsa',
      status: 'approved',
      endorsements: 0,
      aliases: aliasList,
      notes: [],
      counts: { resident: 0, tourist: 0, scholar: 0, other: 0 },
      knowledge: { active: 0, passive: 0, unknown: 0 },
      createdAt: ts,
      updatedAt: ts
    };
  });
}

const VALID_CONTRIB_MODES = new Set(['user_choice', 'all_named', 'all_anonymous']);

function resolvePublicContributorName(raw, displayMode) {
  const mode = VALID_CONTRIB_MODES.has(displayMode) ? displayMode : 'user_choice';
  if (!raw || mode === 'all_anonymous') return '';
  if (mode === 'all_named') return cleanStr(raw.contributorName || raw.publicContributorName, 32);
  if (raw.contributorName !== undefined) {
    return (raw.showContributor && raw.contributorName) ? cleanStr(raw.contributorName, 32) : '';
  }
  return cleanStr(raw.publicContributorName, 32);
}

function getCurrentContributorDisplayMode() {
  try {
    const cfgRow = db.prepare('SELECT config_json FROM site_config WHERE id = 1').get();
    if (cfgRow && cfgRow.config_json) {
      const cfg = JSON.parse(cfgRow.config_json);
      if (VALID_CONTRIB_MODES.has(cfg && cfg.publicContributorDisplayMode)) {
        return cfg.publicContributorDisplayMode;
      }
    }
  } catch (_) {}
  return 'user_choice';
}

function sanitizePlaceForPublic(raw, displayMode) {
  const p = JSON.parse(JSON.stringify(raw || {}));
  delete p.createdByProfile;
  delete p.sessionId;
  delete p.subId;
  delete p.confirmedAt;
  delete p.finalConfirmed;
  delete p.adminRemark;
  delete p._appliedCognitions;
  delete p.contributorUserId;
  delete p.contributorName;
  delete p.showContributor;

  p.publicContributorName = displayMode
    ? resolvePublicContributorName(raw, displayMode)
    : cleanStr(raw && raw.publicContributorName, 32);

  p.aliases = Array.isArray(p.aliases)
    ? p.aliases.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind || '地方俗稱',
        usage: a.usage || 'active',
        role: a.role || 'other',
        note: a.note || '',
        endorsements: Number(a.endorsements) || 0,
        knowledge: {
          active: Number(a.knowledge && a.knowledge.active) || 0,
          passive: Number(a.knowledge && a.knowledge.passive) || 0,
          unknown: Number(a.knowledge && a.knowledge.unknown) || 0
        },
        createdAt: a.createdAt || ''
      }))
    : [];

  p.notes = Array.isArray(p.notes)
    ? p.notes.map((n) => ({
        id: n.id,
        targetName: n.targetName || p.name,
        text: n.text || '',
        role: n.role || 'other',
        createdAt: n.createdAt || ''
      }))
    : [];

  const k = p.knowledge || {};
  p.knowledge = {
    active: Number(k.active) || 0,
    passive: Number(k.passive) || 0,
    unknown: Number(k.unknown) || 0
  };
  const c = p.counts || {};
  p.counts = {
    resident: Number(c.resident) || 0,
    tourist: Number(c.tourist) || 0,
    scholar: Number(c.scholar) || 0,
    other: Number(c.other) || 0
  };
  p.endorsements = Number(p.endorsements) || 0;
  return p;
}

function extractInternalMeta(p) {
  const meta = {
    createdByProfile: p.createdByProfile || null,
    sessionId: p.sessionId || null,
    subId: p.subId || null,
    contributorUserId: p.contributorUserId || null,
    contributorName: p.contributorName || '',
    showContributor: Boolean(p.showContributor),
    confirmedAt: p.confirmedAt || '',
    finalConfirmed: Boolean(p.finalConfirmed),
    adminRemark: p.adminRemark || '',
    _appliedCognitions: p._appliedCognitions || {},
    aliasMeta: {},
    noteMeta: {}
  };
  (p.aliases || []).forEach((a) => {
    if (a.sessionId || a.subId || a.finalConfirmed || a.adminRemark) {
      meta.aliasMeta[a.id] = {
        sessionId: a.sessionId || null,
        subId: a.subId || null,
        finalConfirmed: Boolean(a.finalConfirmed),
        adminRemark: a.adminRemark || ''
      };
    }
  });
  (p.notes || []).forEach((n) => {
    if (n.sessionId || n.subId || n.finalConfirmed || n.adminRemark) {
      meta.noteMeta[n.id] = {
        sessionId: n.sessionId || null,
        subId: n.subId || null,
        finalConfirmed: Boolean(n.finalConfirmed),
        adminRemark: n.adminRemark || ''
      };
    }
  });
  return meta;
}

function hydratePlaceForAdmin(row) {
  const pub = sanitizePlaceForPublic(JSON.parse(row.public_json));
  let intl = {};
  try { intl = JSON.parse(row.internal_json || '{}'); } catch (_) {}
  if (intl.createdByProfile) pub.createdByProfile = intl.createdByProfile;
  if (intl.sessionId) pub.sessionId = intl.sessionId;
  if (intl.subId) pub.subId = intl.subId;
  if (intl.contributorUserId) pub.contributorUserId = intl.contributorUserId;
  if (intl.contributorName != null) pub.contributorName = intl.contributorName;
  if (intl.showContributor != null) pub.showContributor = Boolean(intl.showContributor);
  if (intl.confirmedAt) pub.confirmedAt = intl.confirmedAt;
  if (intl.finalConfirmed) pub.finalConfirmed = intl.finalConfirmed;
  if (intl.adminRemark) pub.adminRemark = intl.adminRemark;
  if (intl._appliedCognitions) pub._appliedCognitions = intl._appliedCognitions;
  if (intl.aliasMeta) {
    pub.aliases.forEach((a) => {
      if (intl.aliasMeta[a.id]) Object.assign(a, intl.aliasMeta[a.id]);
    });
  }
  if (intl.noteMeta) {
    pub.notes.forEach((n) => {
      if (intl.noteMeta[n.id]) Object.assign(n, intl.noteMeta[n.id]);
    });
  }
  return pub;
}

function savePlaceRow(fullPlace, displayMode) {
  const mode = displayMode || getCurrentContributorDisplayMode();
  const pub = sanitizePlaceForPublic(fullPlace, mode);
  const intl = extractInternalMeta(fullPlace);
  const ts = fullPlace.updatedAt || nowUTC8ISO();
  pub.updatedAt = ts;
  db.prepare(`
    INSERT INTO places (id, public_json, internal_json, status, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      public_json = excluded.public_json,
      internal_json = excluded.internal_json,
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(pub.id, JSON.stringify(pub), JSON.stringify(intl), pub.status || 'approved', ts);
}

function rowToSub(r) {
  return {
    id: r.id,
    type: r.type,
    status: r.status,
    sessionId: r.session_id || null,
    userId: r.user_id || null,
    placeId: r.place_id || null,
    profile: JSON.parse(r.profile_json || '{}'),
    data: JSON.parse(r.data_json || '{}'),
    finalConfirmed: Boolean(r.final_confirmed),
    confirmedAt: r.confirmed_at || '',
    checkoutMeta: r.checkout_json ? JSON.parse(r.checkout_json) : null,
    adminRemark: r.admin_remark || '',
    reviewNote: r.review_note || '',
    reviewedAt: r.reviewed_at || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function syncSubmissionInDb(sub) {
  if (!sub || sub.type === 'checkout' || sub.type === 'survey') return false;
  const role = (sub.profile && sub.profile.role) || 'other';
  const now = nowUTC8ISO();
  const isApproved = sub.status === 'approved';
  sub.adminRemark = formatAdminRemark(sub);

  if (sub.type === 'place') {
    const d = sub.data || {};
    const pid = sub.placeId || `crowd-${sub.id}`;
    sub.placeId = pid;
    const row = db.prepare('SELECT public_json, internal_json FROM places WHERE id = ?').get(pid);
    if (!isApproved) {
      if (row) db.prepare('DELETE FROM places WHERE id = ?').run(pid);
      return true;
    }
    if (row) {
      const pl = hydratePlaceForAdmin(row);
      pl.status = 'approved';
      pl.finalConfirmed = Boolean(sub.finalConfirmed);
      if (sub.confirmedAt) pl.confirmedAt = sub.confirmedAt;
      pl.adminRemark = sub.adminRemark;
      savePlaceRow(pl);
      return true;
    }

    const parsed = parseParentheticalAliases(d.name);
    const aliases = [];
    parsed.parenAliases.forEach((an, j) => {
      aliases.push({
        id: `${pid}-pa${j}`,
        name: an,
        kind: '別名',
        usage: 'active',
        role,
        note: '',
        endorsements: 1,
        knowledge: { active: 1, passive: 0, unknown: 0 },
        createdAt: sub.createdAt,
        sessionId: sub.sessionId || null,
        subId: sub.id,
        finalConfirmed: Boolean(sub.finalConfirmed),
        adminRemark: sub.adminRemark
      });
    });
    (d.aliases || []).filter((a) => a && a.name).forEach((a, j) => {
      if (!aliases.some((x) => x.name === a.name)) {
        const u = a.usage || 'active';
        aliases.push({
          id: `${pid}-al${j}`,
          name: a.name,
          kind: '地方俗稱',
          usage: u,
          role,
          note: a.note || '',
          endorsements: 1,
          knowledge: { active: u === 'passive' ? 0 : 1, passive: u === 'passive' ? 1 : 0, unknown: 0 },
          createdAt: sub.createdAt,
          sessionId: sub.sessionId || null,
          subId: sub.id,
          finalConfirmed: Boolean(sub.finalConfirmed),
          adminRemark: sub.adminRemark
        });
      }
    });

    const pc = VALID_LEVELS.has(d.cognition) ? d.cognition : (d.usage === 'passive' ? 'passive' : 'active');
    const introTxt = d.desc || d.intro || '';
    savePlaceRow({
      id: pid,
      name: parsed.mainName,
      rawNsaTitle: d.name,
      system: d.system || '群眾外包新增點位',
      township: d.township || detectTownship(d.lat, d.lon),
      category: d.category || '其他地景或地標',
      lat: Number(d.lat),
      lon: Number(d.lon),
      intro: introTxt,
      source: 'crowd',
      status: 'approved',
      subId: sub.id,
      sessionId: sub.sessionId || null,
      contributorUserId: sub.userId || null,
      contributorName: cleanStr(d.contributorName, 32),
      showContributor: Boolean(d.showContributor),
      finalConfirmed: Boolean(sub.finalConfirmed),
      confirmedAt: sub.confirmedAt || '',
      adminRemark: sub.adminRemark,
      endorsements: pc === 'unknown' ? 0 : 1,
      aliases,
      notes: [],
      counts: { resident: 0, tourist: 0, scholar: 0, other: 0, [role]: 1 },
      knowledge: { active: pc === 'active' ? 1 : 0, passive: pc === 'passive' ? 1 : 0, unknown: pc === 'unknown' ? 1 : 0 },
      createdByProfile: sub.profile || {},
      createdAt: sub.createdAt,
      updatedAt: now
    });
    return true;
  }

  const row = db.prepare('SELECT public_json, internal_json FROM places WHERE id = ?').get(sub.placeId);
  if (!row) return false;
  const p = hydratePlaceForAdmin(row);
  p.counts = p.counts || { resident: 0, tourist: 0, scholar: 0, other: 0 };

  if (sub.type === 'alias') {
    const d = sub.data || {};
    const aliasId = d.aliasId || `al-${sub.id}`;
    d.aliasId = aliasId;
    p.aliases = p.aliases || [];
    const aIdx = p.aliases.findIndex((a) => a.id === aliasId);
    if (!isApproved) {
      if (aIdx >= 0) {
        p.aliases.splice(aIdx, 1);
        p.counts[role] = Math.max(0, (Number(p.counts[role]) || 0) - 1);
        p.updatedAt = now;
        savePlaceRow(p);
      }
      return true;
    }
    if (aIdx >= 0) {
      p.aliases[aIdx].finalConfirmed = Boolean(sub.finalConfirmed);
      p.aliases[aIdx].adminRemark = sub.adminRemark;
      savePlaceRow(p);
      return true;
    }
    const au = d.usage || 'active';
    p.aliases.push({
      id: aliasId,
      name: d.name,
      kind: d.kind || '地方俗稱',
      usage: au,
      role,
      note: d.note || '',
      endorsements: 1,
      knowledge: { active: au === 'passive' ? 0 : 1, passive: au === 'passive' ? 1 : 0, unknown: 0 },
      createdAt: sub.createdAt,
      sessionId: sub.sessionId || null,
      subId: sub.id,
      finalConfirmed: Boolean(sub.finalConfirmed),
      adminRemark: sub.adminRemark
    });
    p.counts[role] = (Number(p.counts[role]) || 0) + 1;
    p.updatedAt = now;
    savePlaceRow(p);
    return true;
  }

  if (sub.type === 'note') {
    const d = sub.data || {};
    const noteId = d.noteId || `nt-${sub.id}`;
    d.noteId = noteId;
    p.notes = p.notes || [];
    const nIdx = p.notes.findIndex((n) => n.id === noteId);
    if (!isApproved) {
      if (nIdx >= 0) {
        p.notes.splice(nIdx, 1);
        p.counts[role] = Math.max(0, (Number(p.counts[role]) || 0) - 1);
        p.updatedAt = now;
        savePlaceRow(p);
      }
      return true;
    }
    if (nIdx >= 0) {
      p.notes[nIdx].finalConfirmed = Boolean(sub.finalConfirmed);
      p.notes[nIdx].adminRemark = sub.adminRemark;
      savePlaceRow(p);
      return true;
    }
    p.notes.push({
      id: noteId,
      targetName: d.targetName || p.name,
      text: d.note,
      role,
      createdAt: sub.createdAt,
      sessionId: sub.sessionId || null,
      subId: sub.id,
      finalConfirmed: Boolean(sub.finalConfirmed),
      adminRemark: sub.adminRemark
    });
    p.counts[role] = (Number(p.counts[role]) || 0) + 1;
    p.updatedAt = now;
    savePlaceRow(p);
    return true;
  }

  if (sub.type === 'cognition' || sub.type === 'knowledge' || sub.type === 'endorse') {
    const d = sub.data || {};
    p._appliedCognitions = p._appliedCognitions || {};
    const target =
      d.targetType === 'alias' && (d.targetAliasId || d.targetName)
        ? (p.aliases || []).find((a) => a.id === d.targetAliasId || a.name === d.targetName)
        : p;
    if (!target) return false;
    target.knowledge = target.knowledge || { active: 0, passive: 0, unknown: 0 };

    const prev = p._appliedCognitions[sub.id];
    const prevLv = prev ? (typeof prev === 'string' ? prev : prev.level) : null;

    if (!isApproved) {
      if (prevLv) {
        target.knowledge[prevLv] = Math.max(0, (Number(target.knowledge[prevLv]) || 0) - 1);
        if (prevLv !== 'unknown') target.endorsements = Math.max(0, (Number(target.endorsements) || 0) - 1);
        p.counts[role] = Math.max(0, (Number(p.counts[role]) || 0) - 1);
        delete p._appliedCognitions[sub.id];
        p.updatedAt = now;
        savePlaceRow(p);
      }
      return true;
    }

    const newLv = ['active', 'passive', 'unknown'].includes(d.level) ? d.level : 'active';
    if (!prevLv) {
      target.knowledge[newLv] = (Number(target.knowledge[newLv]) || 0) + 1;
      if (newLv !== 'unknown') target.endorsements = (Number(target.endorsements) || 0) + 1;
      p.counts[role] = (Number(p.counts[role]) || 0) + 1;
      p._appliedCognitions[sub.id] = { level: newLv, targetType: d.targetType || 'primary', targetAliasId: d.targetAliasId || null };
      p.updatedAt = now;
      savePlaceRow(p);
    } else if (prevLv !== newLv) {
      target.knowledge[prevLv] = Math.max(0, (Number(target.knowledge[prevLv]) || 0) - 1);
      if (prevLv !== 'unknown') target.endorsements = Math.max(0, (Number(target.endorsements) || 0) - 1);
      target.knowledge[newLv] = (Number(target.knowledge[newLv]) || 0) + 1;
      if (newLv !== 'unknown') target.endorsements = (Number(target.endorsements) || 0) + 1;
      p._appliedCognitions[sub.id] = { level: newLv, targetType: d.targetType || 'primary', targetAliasId: d.targetAliasId || null };
      p.updatedAt = now;
      savePlaceRow(p);
    }
    return true;
  }

  return false;
}

const coreDefaults = loadCanonicalCoreDefaults();

(function initSeedIfNeeded() {
  const placeCnt = db.prepare('SELECT COUNT(*) AS cnt FROM places').get().cnt;
  if (placeCnt === 0) {
    const initial = buildCleanInitialPlaces(coreDefaults.seedRaw);
    inTransaction(() => {
      for (const p of initial) savePlaceRow(p);
      bumpRev();
    });
  }
  const cfgRow = db.prepare('SELECT id FROM site_config WHERE id = 1').get();
  if (!cfgRow) {
    db.prepare('INSERT INTO site_config (id, config_json, updated_at) VALUES (1, ?, ?)').run(
      JSON.stringify(coreDefaults.defaultConfig || {}),
      nowUTC8ISO()
    );
  }
  getTokenEpoch();
})();

/* ---------- 4. 資安防禦：標頭、CORS、JSON 清理、速率限制、Token 與一次性 SSE 票券 ---------- */
const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://wmts.nlsc.gov.tw https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://server.arcgisonline.com",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://wmts.nlsc.gov.tw https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://server.arcgisonline.com",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

const revokedJtis = new Map();
const sseTickets = new Map();
const rateBuckets = new Map();
const adminSseClients = new Set();
const publicSseClients = new Set();

function hashClientIp(req) {
  let ip = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
  if (TRUST_PROXY && req.headers['x-forwarded-for']) {
    ip = String(req.headers['x-forwarded-for']).split(',')[0].trim() || ip;
  }
  return crypto.createHmac('sha256', RATE_SALT).update(ip).digest('hex').slice(0, 24);
}

function checkRateLimit(bucketKey, maxHits, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(bucketKey);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(bucketKey, b);
  }
  b.count++;
  const remaining = Math.max(0, maxHits - b.count);
  return {
    allowed: b.count <= maxHits,
    remaining,
    retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000))
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (now >= v.resetAt) rateBuckets.delete(k);
  }
  for (const [jti, exp] of revokedJtis.entries()) {
    if (now >= exp) revokedJtis.delete(jti);
  }
  for (const [t, info] of sseTickets.entries()) {
    if (now >= info.exp) sseTickets.delete(t);
  }
}, 5 * 60 * 1000).unref();

function createAdminToken(username) {
  const exp = Date.now() + 8 * 60 * 60 * 1000;
  const payload = {
    role: 'admin',
    scope: 'admin',
    sub: username,
    jti: crypto.randomBytes(12).toString('hex'),
    epoch: getTokenEpoch(),
    exp
  };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(b64).digest('base64url');
  return { token: `${b64}.${sig}`, expiresAt: toUTC8ISO(exp) };
}

function verifyAdminToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(b64).digest('base64url');
  if (!safeStrEq(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (data.role !== 'admin' || data.scope !== 'admin' || !data.exp || data.exp <= Date.now()) return null;
    if (revokedJtis.has(data.jti)) return null;
    if (Number(data.epoch) !== getTokenEpoch()) return null;
    return data;
  } catch {
    return null;
  }
}

function createMemberToken(userObj) {
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const payload = {
    role: 'member',
    scope: 'member',
    uid: userObj.id,
    email: userObj.email,
    jti: crypto.randomBytes(12).toString('hex'),
    exp
  };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(b64).digest('base64url');
  return { token: `${b64}.${sig}`, expiresAt: toUTC8ISO(exp) };
}

function verifyMemberToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(b64).digest('base64url');
  if (!safeStrEq(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (data.role !== 'member' || data.scope !== 'member' || !data.uid || !data.exp || data.exp <= Date.now()) return null;
    if (revokedJtis.has(data.jti)) return null;
    return data;
  } catch {
    return null;
  }
}

function getAuthenticatedMember(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const claims = verifyMemberToken(token);
  if (!claims) return null;
  const row = db.prepare('SELECT id, email, display_name, survey_profile_json, survey_completed, updated_at FROM users WHERE id = ?').get(claims.uid);
  if (!row) return null;
  let surv = {};
  try { surv = JSON.parse(row.survey_profile_json || '{}'); } catch (_) {}
  return {
    id: row.id,
    email: row.email,
    provider: 'email',
    displayName: row.display_name || '',
    surveyProfile: surv,
    surveyCompleted: Boolean(row.survey_completed && surv && surv.role),
    updatedAt: row.updated_at || ''
  };
}

function getCorsHeaders(req, res) {
  const origin = req.headers.origin ? String(req.headers.origin).trim().replace(/\/$/, '') : '';
  const host = req.headers.host ? String(req.headers.host).trim() : '';
  const headers = { 'Vary': 'Origin' };
  if (!origin) return { headers, allowed: true };

  const sameHostOrigin =
    origin === `http://${host}` ||
    origin === `https://${host}`;

  if (sameHostOrigin || CORS_ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, Accept';
    headers['Access-Control-Max-Age'] = '600';
    return { headers, allowed: true };
  }
  return { headers, allowed: false };
}

function applySecurityHeaders(req, res, extraHeaders) {
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.socket && req.socket.encrypted) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
}

function sendJson(req, res, statusCode, body, extraHeaders) {
  const { headers: cors } = getCorsHeaders(req, res);
  applySecurityHeaders(req, res, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors, extraHeaders || {}));
  res.statusCode = statusCode;
  res.end(JSON.stringify(body));
}

function sanitizeJsonObject(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(sanitizeJsonObject);
  const clean = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    clean[k] = sanitizeJsonObject(v);
  }
  return clean;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length']);
    if (isFinite(cl) && cl > maxBytes) {
      req.pause();
      const err = new Error('請求內容超過安全大小上限');
      err.statusCode = 413;
      reject(err);
      return;
    }
    let total = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        req.pause();
        const err = new Error('請求內容超過安全大小上限');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        resolve(sanitizeJsonObject(parsed));
      } catch {
        const err = new Error('JSON 格式無效');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function requireAdmin(req, res) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const claims = verifyAdminToken(token);
  if (!claims) {
    sendJson(req, res, 401, { ok: false, error: '未授權或管理憑證已失效，請重新登入研究管理後台。' });
    return null;
  }
  return claims;
}

function broadcastPublic(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of publicSseClients) {
    try { res.write(frame); } catch (_) { publicSseClients.delete(res); }
  }
}

function broadcastAdmin(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of adminSseClients) {
    try { res.write(frame); } catch (_) { adminSseClients.delete(res); }
  }
}

/* ---------- 5. 公開資料驗證工具 ---------- */
const VALID_ROLES = new Set(['resident', 'tourist', 'scholar', 'other']);
const VALID_LEVELS = new Set(['active', 'passive', 'unknown']);
const VALID_USAGE = new Set(['active', 'passive']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeProfile(raw) {
  const pf = raw && typeof raw === 'object' ? raw : {};
  return {
    id: cleanStr(pf.id, 64),
    role: VALID_ROLES.has(pf.role) ? pf.role : 'other',
    age: cleanStr(pf.age || pf.ageRange, 32),
    ageRange: cleanStr(pf.ageRange || pf.age, 32),
    gender: cleanStr(pf.gender, 32),
    edu: cleanStr(pf.edu, 32),
    region: cleanStr(pf.region, 60),
    lang: cleanStr(pf.lang, 100),
    familiarity: cleanStr(pf.familiarity, 16),
    township: cleanStr(pf.township, 32),
    yearsRange: cleanStr(pf.yearsRange, 32),
    visits: cleanStr(pf.visits, 32),
    org: cleanStr(pf.org, 120),
    field: cleanStr(pf.field, 120),
    desc: cleanStr(pf.desc, 200),
    consent: Boolean(pf.consent)
  };
}

function validateSessionId(sid) {
  const clean = cleanStr(sid, 80);
  if (!clean || !/^[a-zA-Z0-9_-]{8,80}$/.test(clean)) return '';
  return clean;
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

/* ---------- 6. HTTP 路由分派 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8'
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = u.pathname;
  const ipHash = hashClientIp(req);

  // API CORS & preflight handling
  if (pathname.startsWith('/api/')) {
    const cors = getCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      if (!cors.allowed) {
        sendJson(req, res, 403, { ok: false, error: '來源網域未列入允許存取白名單。' });
        return;
      }
      applySecurityHeaders(req, res, cors.headers);
      res.statusCode = 204;
      res.end();
      return;
    }
    if (!cors.allowed && (req.method !== 'GET' || pathname.startsWith('/api/admin/'))) {
      sendJson(req, res, 403, { ok: false, error: '跨網域來源未經授權。' });
      return;
    }
  }

  /* ----- A. 系統健康檢查 ----- */
  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(req, res, 200, {
      ok: true,
      mode: 'api',
      version: '1.0.0',
      rev: getRev(),
      time: nowUTC8ISO()
    });
    return;
  }

  /* ----- B. 公開前台初始化資料（不含任何未審資料或個資） ----- */
  if (pathname === '/api/public/bootstrap' && req.method === 'GET') {
    const rl = checkRateLimit(`pub_get:${ipHash}`, 180, 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '讀取過於頻繁，請稍候再試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    const cfgRow = db.prepare('SELECT config_json FROM site_config WHERE id = 1').get();
    const config = cfgRow ? JSON.parse(cfgRow.config_json) : coreDefaults.defaultConfig;
    const displayMode = VALID_CONTRIB_MODES.has(config && config.publicContributorDisplayMode)
      ? config.publicContributorDisplayMode
      : 'user_choice';
    const rows = db.prepare("SELECT public_json, internal_json FROM places WHERE status = 'approved' ORDER BY rowid ASC").all();
    const places = rows.map((r) => sanitizePlaceForPublic(hydratePlaceForAdmin(r), displayMode));
    sendJson(
      req,
      res,
      200,
      { ok: true, rev: getRev(), places, config },
      { 'Cache-Control': 'no-store' }
    );
    return;
  }

  /* ----- C. 公開 SSE 即時更新通知（僅含版本號與時間） ----- */
  if (pathname === '/api/public/events' && req.method === 'GET') {
    const cors = getCorsHeaders(req, res);
    applySecurityHeaders(
      req,
      res,
      Object.assign(
        {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        },
        cors.headers
      )
    );
    res.writeHead(200);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, rev: getRev() })}\n\n`);
    publicSseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      publicSseClients.delete(res);
    });
    return;
  }

  /* ----- C2. 一般參與者免費帳號註冊、登入、個人名稱與填答紀錄追蹤 ----- */
  if (pathname === '/api/public/auth/register' && req.method === 'POST') {
    const rl = checkRateLimit(`pub_reg:${ipHash}`, 15, 15 * 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '註冊請求過於頻繁，請稍候再試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    try {
      const body = await readJsonBody(req, 16 * 1024);
      const email = cleanStr(body.email, 120).toLowerCase();
      const password = String(body.password || '');
      const displayName = cleanStr(body.displayName, 32);
      if (!email || !EMAIL_RE.test(email)) {
        sendJson(req, res, 400, { ok: false, error: '請輸入有效的電子信箱格式。' });
        return;
      }
      if (password.length < 8 || password.length > 128) {
        sendJson(req, res, 400, { ok: false, error: '密碼長度需為 8 至 128 個字元。' });
        return;
      }
      const dup = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (dup) {
        sendJson(req, res, 409, { ok: false, error: '此電子信箱已完成註冊，請直接登入。' });
        return;
      }
      const now = nowUTC8ISO();
      const uid = `usr-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
      const pwdHash = createScryptHash(password);
      db.prepare(`
        INSERT INTO users (id, email, password_hash, display_name, survey_profile_json, survey_completed, created_at, updated_at)
        VALUES (?, ?, ?, ?, '{}', 0, ?, ?)
      `).run(uid, email, pwdHash, displayName, now, now);

      const userObj = { id: uid, email, provider: 'email', displayName, surveyProfile: {}, surveyCompleted: false, updatedAt: now };
      const issued = createMemberToken(userObj);
      sendJson(req, res, 200, { ok: true, token: issued.token, expiresAt: issued.expiresAt, user: userObj });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/public/auth/login' && req.method === 'POST') {
    const rl = checkRateLimit(`pub_login:${ipHash}`, 10, 15 * 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '登入錯誤次數過多，請於 15 分鐘後重試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    try {
      const body = await readJsonBody(req, 16 * 1024);
      const email = cleanStr(body.email, 120).toLowerCase();
      const password = String(body.password || '');
      const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!row || !verifyScryptHash(password, row.password_hash)) {
        sendJson(req, res, 401, { ok: false, error: '電子信箱或密碼錯誤。' });
        return;
      }
      rateBuckets.delete(`pub_login:${ipHash}`);
      let surv = {};
      try { surv = JSON.parse(row.survey_profile_json || '{}'); } catch (_) {}
      const userObj = {
        id: row.id,
        email: row.email,
        provider: 'email',
        displayName: row.display_name || '',
        surveyProfile: surv,
        surveyCompleted: Boolean(row.survey_completed && surv && surv.role),
        updatedAt: row.updated_at || ''
      };
      const issued = createMemberToken(userObj);
      sendJson(req, res, 200, { ok: true, token: issued.token, expiresAt: issued.expiresAt, user: userObj });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/public/auth/logout' && req.method === 'POST') {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const claims = verifyMemberToken(token);
    if (claims && claims.jti) revokedJtis.set(claims.jti, claims.exp);
    sendJson(req, res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/public/me' && req.method === 'GET') {
    const member = getAuthenticatedMember(req);
    if (!member) {
      sendJson(req, res, 401, { ok: false, error: '請先登入帳號後再查詢個人紀錄。' });
      return;
    }
    const rows = db.prepare(`
      SELECT * FROM submissions
      WHERE user_id = ? AND type IN ('place', 'alias', 'note', 'cognition')
      ORDER BY created_at DESC LIMIT 200
    `).all(member.id);
    const submissions = rows.map(rowToSub);
    sendJson(req, res, 200, { ok: true, user: member, profile: member, submissions }, { 'Cache-Control': 'no-store' });
    return;
  }

  if (pathname === '/api/public/me' && req.method === 'PUT') {
    const member = getAuthenticatedMember(req);
    if (!member) {
      sendJson(req, res, 401, { ok: false, error: '請先登入帳號後再更新個人設定。' });
      return;
    }
    try {
      const body = await readJsonBody(req, 32 * 1024);
      const now = nowUTC8ISO();
      const hasDisp = body.displayName != null;
      const nextDisp = hasDisp ? cleanStr(body.displayName, 32) : member.displayName;
      const hasSurv = body.surveyProfile != null && typeof body.surveyProfile === 'object';
      const nextSurv = hasSurv ? sanitizeProfile(body.surveyProfile) : member.surveyProfile;
      const nextSurvDone = hasSurv ? Boolean(nextSurv && nextSurv.role) : member.surveyCompleted;

      let placesTouched = false;
      let rev = getRev();
      inTransaction(() => {
        db.prepare(`
          UPDATE users
          SET display_name = ?, survey_profile_json = ?, survey_completed = ?, updated_at = ?
          WHERE id = ?
        `).run(nextDisp, JSON.stringify(nextSurv || {}), nextSurvDone ? 1 : 0, now, member.id);

        if (hasDisp) {
          const pendPlaces = db.prepare("SELECT id, data_json FROM submissions WHERE user_id = ? AND type = 'place' AND status = 'pending'").all(member.id);
          for (const pr of pendPlaces) {
            let d = {};
            try { d = JSON.parse(pr.data_json || '{}'); } catch (_) {}
            d.contributorName = nextDisp;
            db.prepare('UPDATE submissions SET data_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(d), now, pr.id);
          }

          const allPlaces = db.prepare('SELECT id, public_json, internal_json FROM places').all();
          const mode = getCurrentContributorDisplayMode();
          for (const r of allPlaces) {
            const hp = hydratePlaceForAdmin(r);
            if (hp.contributorUserId === member.id) {
              hp.contributorName = nextDisp;
              hp.updatedAt = now;
              savePlaceRow(hp, mode);
              placesTouched = true;
            }
          }
        }
        rev = bumpRev();
      });

      if (placesTouched) {
        broadcastPublic('sync', { rev, updatedAt: now });
        broadcastAdmin('sync', { rev, updatedAt: now });
      }
      const nextUser = {
        id: member.id,
        email: member.email,
        provider: 'email',
        displayName: nextDisp,
        surveyProfile: nextSurv || {},
        surveyCompleted: nextSurvDone,
        updatedAt: now
      };
      sendJson(req, res, 200, { ok: true, user: nextUser, profile: nextUser, updatedAt: now, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/public/claim-session' && req.method === 'POST') {
    const member = getAuthenticatedMember(req);
    if (!member) {
      sendJson(req, res, 401, { ok: false, error: '請先登入帳號。' });
      return;
    }
    try {
      const body = await readJsonBody(req, 8 * 1024);
      const sid = validateSessionId(body.sessionId);
      if (!sid) {
        sendJson(req, res, 400, { ok: false, error: '工作階段識別碼無效。' });
        return;
      }
      const now = nowUTC8ISO();
      let claimed = 0;
      inTransaction(() => {
        const resUp = db.prepare('UPDATE submissions SET user_id = ?, updated_at = ? WHERE session_id = ? AND user_id IS NULL').run(member.id, now, sid);
        claimed = Number(resUp && resUp.changes) || 0;
        if (member.displayName) {
          const pend = db.prepare("SELECT id, data_json FROM submissions WHERE user_id = ? AND session_id = ? AND type = 'place' AND status = 'pending'").all(member.id, sid);
          for (const pr of pend) {
            let d = {};
            try { d = JSON.parse(pr.data_json || '{}'); } catch (_) {}
            d.contributorName = member.displayName;
            db.prepare('UPDATE submissions SET data_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(d), now, pr.id);
          }
        }
      });
      sendJson(req, res, 200, { ok: true, claimed });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  /* ----- D. 受訪者基本背景問卷寫入 ----- */
  if (pathname === '/api/public/survey' && req.method === 'POST') {
    const rl = checkRateLimit(`pub_post:${ipHash}`, 45, 10 * 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '短時間送出過於頻繁，請稍候再試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    try {
      const body = await readJsonBody(req, 64 * 1024);
      if (cleanStr(body.hp_website, 100)) {
        sendJson(req, res, 400, { ok: false, error: '無效請求格式。' });
        return;
      }
      const sid = validateSessionId(body.sessionId);
      if (!sid) {
        sendJson(req, res, 400, { ok: false, error: '工作階段識別碼無效。' });
        return;
      }
      const member = getAuthenticatedMember(req);
      const profile = sanitizeProfile(body.profile || body.respondent);
      if (!VALID_ROLES.has(profile.role)) {
        sendJson(req, res, 400, { ok: false, error: '填答者身分別無效。' });
        return;
      }
      const surveyId = `survey-${sid}`;
      const now = nowUTC8ISO();
      let rev = 0;

      inTransaction(() => {
        const prev = db.prepare('SELECT created_at, final_confirmed, confirmed_at, checkout_json, user_id FROM submissions WHERE id = ?').get(surveyId);
        const finalConfirmed = prev ? Boolean(prev.final_confirmed) : false;
        const checkoutMeta = prev && prev.checkout_json ? JSON.parse(prev.checkout_json) : null;
        const remark = formatAdminRemark({ finalConfirmed, checkoutMeta });
        db.prepare(`
          INSERT INTO submissions (
            id, type, status, session_id, place_id, profile_json, data_json,
            final_confirmed, confirmed_at, checkout_json, admin_remark, user_id, created_at, updated_at
          ) VALUES (?, 'survey', 'recorded', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            profile_json = excluded.profile_json,
            data_json = excluded.data_json,
            admin_remark = excluded.admin_remark,
            user_id = COALESCE(submissions.user_id, excluded.user_id),
            updated_at = excluded.updated_at
        `).run(
          surveyId,
          sid,
          JSON.stringify(profile),
          JSON.stringify({ questionnaireCompleted: true }),
          finalConfirmed ? 1 : 0,
          (prev && prev.confirmed_at) || '',
          prev && prev.checkout_json ? prev.checkout_json : null,
          remark,
          member ? member.id : (prev && prev.user_id) || null,
          (prev && prev.created_at) || now,
          now
        );
        if (member) {
          db.prepare('UPDATE users SET survey_profile_json = ?, survey_completed = 1, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(profile), now, member.id);
        }
        rev = bumpRev();
      });

      broadcastAdmin('submission', { id: surveyId, type: 'survey', rev });
      sendJson(req, res, 200, { ok: true, id: surveyId, createdAt: now, updatedAt: now, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  /* ----- E. 受訪者填答寫入（嚴格寫入待審佇列 pending，支援 editToken 安全更新） ----- */
  if (pathname === '/api/public/submit' && req.method === 'POST') {
    const rl = checkRateLimit(`pub_post:${ipHash}`, 45, 10 * 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '短時間送出過於頻繁，請稍候再試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    try {
      const body = await readJsonBody(req, 64 * 1024);
      if (cleanStr(body.hp_website, 100)) {
        sendJson(req, res, 400, { ok: false, error: '無效請求格式。' });
        return;
      }
      const now = nowUTC8ISO();
      const member = getAuthenticatedMember(req);

      // Update existing pending submission (place | alias | note | cognition; requires editToken OR owner member JWT)
      if (body.subId) {
        const subId = cleanStr(body.subId, 80);
        const editToken = cleanStr(body.editToken, 128);
        const existing = db.prepare('SELECT * FROM submissions WHERE id = ?').get(subId);
        if (!existing) {
          sendJson(req, res, 404, { ok: false, error: '找不到對應之待審紀錄。' });
          return;
        }
        if (existing.status !== 'pending') {
          sendJson(req, res, 409, { ok: false, error: '此筆紀錄已完成審核，無法由公開前台修改。' });
          return;
        }
        const tokenAuthorized = Boolean(editToken && existing.edit_token_hash && safeStrEq(sha256Hex(editToken), existing.edit_token_hash));
        const memberAuthorized = Boolean(member && existing.user_id && existing.user_id === member.id);
        if (!tokenAuthorized && !memberAuthorized) {
          sendJson(req, res, 403, { ok: false, error: '編輯權限驗證失敗。' });
          return;
        }

        const prevData = JSON.parse(existing.data_json || '{}');
        const patch = body.data && typeof body.data === 'object' ? body.data : {};
        let nextData = Object.assign({}, prevData);

        if (existing.type === 'cognition') {
          const patchLv = patch.level || patch.cognition;
          const nextLevel = VALID_LEVELS.has(patchLv) ? patchLv : prevData.level || 'active';
          nextData = Object.assign({}, prevData, {
            level: nextLevel,
            cognition: nextLevel,
            note: patch.note != null ? cleanStr(patch.note, 500) : prevData.note || ''
          });
        } else if (existing.type === 'alias') {
          const nm = cleanStr(patch.name != null ? patch.name : (patch.aliasName != null ? patch.aliasName : prevData.name), 80);
          if (!nm) {
            sendJson(req, res, 400, { ok: false, error: '請輸入別名或地方俗稱。' });
            return;
          }
          const nextUsage = VALID_USAGE.has(patch.usage) ? patch.usage : (prevData.usage || 'active');
          nextData = Object.assign({}, prevData, {
            aliasId: prevData.aliasId || cleanStr(patch.aliasId, 80) || '',
            name: nm,
            aliasName: nm,
            kind: cleanStr(patch.kind, 24) || prevData.kind || '地方俗稱',
            targetName: prevData.targetName || cleanStr(patch.targetName, 100),
            usage: nextUsage,
            cognition: VALID_LEVELS.has(patch.cognition) ? patch.cognition : nextUsage,
            note: patch.note != null ? cleanStr(patch.note, 400) : (prevData.note || '')
          });
        } else if (existing.type === 'note') {
          const noteTxt = cleanStr(patch.note != null ? patch.note : prevData.note, 1000);
          if (!noteTxt) {
            sendJson(req, res, 400, { ok: false, error: '請輸入田野備註內容。' });
            return;
          }
          nextData = Object.assign({}, prevData, {
            targetName: prevData.targetName || cleanStr(patch.targetName, 100),
            kind: '田野備註',
            note: noteTxt
          });
        } else if (existing.type === 'place') {
          const name = cleanStr(patch.name != null ? patch.name : (patch.mainName != null ? patch.mainName : prevData.name), 100);
          const lat = patch.lat != null ? Number(patch.lat) : Number(prevData.lat);
          const lon = patch.lon != null ? Number(patch.lon) : Number(prevData.lon);
          if (!name) {
            sendJson(req, res, 400, { ok: false, error: '請輸入景點地名名稱。' });
            return;
          }
          if (!inPenghuBounds(lat, lon)) {
            sendJson(req, res, 400, { ok: false, error: '座標超出澎湖群島研究範圍（緯度 23.05–23.95、經度 119.15–119.90）。' });
            return;
          }
          const rawAliases = Array.isArray(patch.aliases)
            ? patch.aliases
            : Array.isArray(patch.extraAliases)
              ? patch.extraAliases.map((s) => ({ name: s }))
              : (Array.isArray(prevData.aliases) ? prevData.aliases : []);
          const aliases = rawAliases.slice(0, 10).map((a) => ({
            name: cleanStr(typeof a === 'string' ? a : (a && a.name), 80),
            usage: VALID_USAGE.has(a && a.usage) ? a.usage : 'active',
            note: cleanStr(a && a.note, 250)
          })).filter((a) => a.name);
          const parsedPl = parseParentheticalAliases(name);
          const nextDesc = patch.desc != null || patch.intro != null
            ? cleanStr(patch.desc != null ? patch.desc : patch.intro, 1200)
            : (prevData.desc || prevData.intro || '');
          const nextCogn = VALID_LEVELS.has(patch.cognition)
            ? patch.cognition
            : (prevData.cognition || (VALID_USAGE.has(patch.usage) ? patch.usage : prevData.usage) || 'active');
          const nextUsage = VALID_USAGE.has(patch.usage)
            ? patch.usage
            : (nextCogn === 'passive' ? 'passive' : (prevData.usage || 'active'));
          const contribName = member
            ? (member.displayName || cleanStr(patch.contributorName, 32) || cleanStr(prevData.contributorName, 32))
            : cleanStr(prevData.contributorName, 32);
          const showContrib = (member || existing.user_id)
            ? (patch.showContributor != null ? Boolean(patch.showContributor) : Boolean(prevData.showContributor))
            : false;
          nextData = Object.assign({}, prevData, {
            name,
            mainName: parsedPl.mainName,
            parenAliases: parsedPl.parenAliases,
            extraAliases: Array.isArray(patch.extraAliases) ? patch.extraAliases.map((s) => cleanStr(s, 80)).filter(Boolean) : aliases.map((a) => a.name),
            usage: nextUsage,
            cognition: nextCogn,
            aliases,
            township: cleanStr(patch.township, 32) || prevData.township || detectTownship(lat, lon),
            category: cleanStr(patch.category, 40) || prevData.category || '其他地景或地標',
            system: '群眾外包新增點位',
            lat: Number(lat.toFixed(6)),
            lon: Number(lon.toFixed(6)),
            desc: nextDesc,
            intro: nextDesc,
            contributorName: contribName,
            showContributor: showContrib
          });
        } else {
          sendJson(req, res, 400, { ok: false, error: '此紀錄類型不支援公開編輯。' });
          return;
        }

        const remark = formatAdminRemark({ finalConfirmed: false });

        let rev = 0;
        inTransaction(() => {
          db.prepare('UPDATE submissions SET data_json = ?, final_confirmed = 0, admin_remark = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(nextData), remark, now, subId);
          rev = bumpRev();
        });

        broadcastAdmin('submission', { id: subId, type: existing.type, isUpdate: true, name: nextData.targetName || nextData.mainName || nextData.name || '', rev });
        sendJson(req, res, 200, { ok: true, id: subId, data: nextData, updatedAt: now, rev });
        return;
      }

      // Create new pending submission
      const sid = validateSessionId(body.sessionId);
      if (!sid) {
        sendJson(req, res, 400, { ok: false, error: '工作階段識別碼無效。' });
        return;
      }
      const type = cleanStr(body.type, 24);
      if (!['place', 'alias', 'cognition', 'note'].includes(type)) {
        sendJson(req, res, 400, { ok: false, error: '不支援的填答類型。' });
        return;
      }
      const profile = sanitizeProfile(body.profile || body.respondent);
      const rawData = body.data && typeof body.data === 'object' ? body.data : {};
      let placeId = body.placeId ? cleanStr(body.placeId, 80) : null;
      let cleanData = {};

      if (type === 'place') {
        const name = cleanStr(rawData.name || rawData.mainName, 100);
        const lat = Number(rawData.lat);
        const lon = Number(rawData.lon);
        if (!name) {
          sendJson(req, res, 400, { ok: false, error: '請輸入景點地名名稱。' });
          return;
        }
        if (!inPenghuBounds(lat, lon)) {
          sendJson(req, res, 400, { ok: false, error: '座標超出澎湖群島研究範圍（緯度 23.05–23.95、經度 119.15–119.90）。' });
          return;
        }
        const rawAliases = Array.isArray(rawData.aliases)
          ? rawData.aliases
          : Array.isArray(rawData.extraAliases)
            ? rawData.extraAliases.map((s) => ({ name: s }))
            : [];
        const aliases = rawAliases.slice(0, 10).map((a) => ({
          name: cleanStr(typeof a === 'string' ? a : (a && a.name), 80),
          usage: VALID_USAGE.has(a && a.usage) ? a.usage : 'active',
          note: cleanStr(a && a.note, 250)
        })).filter((a) => a.name);
        const parsedPl = parseParentheticalAliases(name);
        const nextCogn = VALID_LEVELS.has(rawData.cognition)
          ? rawData.cognition
          : (VALID_USAGE.has(rawData.usage) ? rawData.usage : 'active');
        const nextUsage = VALID_USAGE.has(rawData.usage)
          ? rawData.usage
          : (nextCogn === 'passive' ? 'passive' : 'active');
        const descTxt = cleanStr(rawData.desc || rawData.intro, 1200);
        cleanData = {
          name,
          mainName: parsedPl.mainName,
          parenAliases: parsedPl.parenAliases,
          extraAliases: Array.isArray(rawData.extraAliases) ? rawData.extraAliases.map((s) => cleanStr(s, 80)).filter(Boolean) : aliases.map((a) => a.name),
          usage: nextUsage,
          cognition: nextCogn,
          aliases,
          township: cleanStr(rawData.township, 32) || detectTownship(lat, lon),
          category: cleanStr(rawData.category, 40) || '其他地景或地標',
          system: '群眾外包新增點位',
          lat: Number(lat.toFixed(6)),
          lon: Number(lon.toFixed(6)),
          desc: descTxt,
          intro: descTxt,
          contributorName: member ? (member.displayName || cleanStr(rawData.contributorName, 32)) : '',
          showContributor: Boolean(member && rawData.showContributor)
        };
      } else {
        if (!placeId) {
          sendJson(req, res, 400, { ok: false, error: '缺少對應點位編號。' });
          return;
        }
        const placeExists = db.prepare('SELECT id FROM places WHERE id = ?').get(placeId);
        if (!placeExists) {
          sendJson(req, res, 404, { ok: false, error: '對應點位不存在或尚未核准公開。' });
          return;
        }
        if (type === 'alias') {
          const nm = cleanStr(rawData.name || rawData.aliasName, 80);
          if (!nm) {
            sendJson(req, res, 400, { ok: false, error: '請輸入別名或地方俗稱。' });
            return;
          }
          cleanData = {
            aliasId: cleanStr(rawData.aliasId, 80) || '',
            name: nm,
            kind: cleanStr(rawData.kind, 24) || '地方俗稱',
            targetName: cleanStr(rawData.targetName, 100),
            usage: VALID_USAGE.has(rawData.usage) ? rawData.usage : 'active',
            note: cleanStr(rawData.note, 400)
          };
        } else if (type === 'cognition') {
          const lv = rawData.level || rawData.cognition;
          if (!VALID_LEVELS.has(lv)) {
            sendJson(req, res, 400, { ok: false, error: '認知等級代碼無效。' });
            return;
          }
          const tAliasId = rawData.targetAliasId || (rawData.targetType === 'alias' ? rawData.targetId : null);
          cleanData = {
            level: lv,
            targetType: rawData.targetType === 'alias' ? 'alias' : 'primary',
            targetAliasId: tAliasId ? cleanStr(tAliasId, 80) : null,
            targetName: cleanStr(rawData.targetName, 100),
            note: cleanStr(rawData.note, 400)
          };
        } else if (type === 'note') {
          const noteTxt = cleanStr(rawData.note, 1000);
          if (!noteTxt) {
            sendJson(req, res, 400, { ok: false, error: '請輸入田野備註內容。' });
            return;
          }
          cleanData = {
            targetName: cleanStr(rawData.targetName, 100),
            note: noteTxt
          };
        }
      }

      const subId = `sub-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
      if (type === 'place') placeId = `crowd-${subId}`;
      if (type === 'alias' && !cleanData.aliasId) cleanData.aliasId = `al-${subId}`;
      const editToken = crypto.randomBytes(16).toString('hex');
      const editTokenHash = sha256Hex(editToken);
      const remark = '未點選完成送出（前台填答已進入後台待審核佇列）';

      let rev = 0;
      inTransaction(() => {
        db.prepare(`
          INSERT INTO submissions (
            id, type, status, session_id, place_id, profile_json, data_json,
            final_confirmed, confirmed_at, checkout_json, admin_remark,
            edit_token_hash, user_id, created_at, updated_at
          ) VALUES (?, ?, 'pending', ?, ?, ?, ?, 0, '', NULL, ?, ?, ?, ?, ?)
        `).run(
          subId,
          type,
          sid,
          placeId,
          JSON.stringify(profile),
          JSON.stringify(cleanData),
          remark,
          editTokenHash,
          member ? member.id : null,
          now,
          now
        );
        rev = bumpRev();
      });

      broadcastAdmin('submission', { id: subId, type, isUpdate: false, name: cleanData.targetName || cleanData.name || '', rev });
      sendJson(req, res, 200, {
        ok: true,
        id: subId,
        placeId,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
        editToken,
        rev
      });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  /* ----- F. 受訪者完訪最終確認送出 ----- */
  if (pathname === '/api/public/checkout' && req.method === 'POST') {
    const rl = checkRateLimit(`pub_post:${ipHash}`, 45, 10 * 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '短時間送出過於頻繁，請稍候再試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    try {
      const body = await readJsonBody(req, 64 * 1024);
      if (cleanStr(body.hp_website, 100)) {
        sendJson(req, res, 400, { ok: false, error: '無效請求格式。' });
        return;
      }
      const sid = validateSessionId(body.sessionId);
      if (!sid) {
        sendJson(req, res, 400, { ok: false, error: '工作階段識別碼無效。' });
        return;
      }
      const member = getAuthenticatedMember(req);
      const leaveContact = Boolean(body.leaveContact);
      const contactName = leaveContact ? cleanStr(body.contactName, 80) : '';
      const email = leaveContact ? cleanStr(body.email, 120) : '';
      const opinion = leaveContact ? cleanStr(body.opinion, 1200) : '';

      if (leaveContact && email && !EMAIL_RE.test(email)) {
        sendJson(req, res, 400, { ok: false, error: '電子信箱格式無效。' });
        return;
      }

      const now = nowUTC8ISO();
      const profile = sanitizeProfile(body.profile);
      const breakdown = body.breakdown && typeof body.breakdown === 'object' ? {
        cognition: Number(body.breakdown.cognition) || 0,
        alias: Number(body.breakdown.alias) || 0,
        place: Number(body.breakdown.place) || 0,
        note: Number(body.breakdown.note) || 0
      } : {};
      const totalCount = Number(body.totalCount) || 0;

      const checkoutMeta = {
        confirmedAt: now,
        totalCount,
        leaveContact,
        contactName,
        email,
        opinion
      };
      const remark = formatAdminRemark({ finalConfirmed: true, checkoutMeta });
      const checkoutId = `checkout-${sid}`;
      const checkoutData = {
        totalCount,
        breakdown,
        leaveContact,
        contactName,
        email,
        opinion
      };

      let rev = 0;
      inTransaction(() => {
        const prev = db.prepare('SELECT created_at FROM submissions WHERE id = ?').get(checkoutId);
        db.prepare(`
          INSERT INTO submissions (
            id, type, status, session_id, place_id, profile_json, data_json,
            final_confirmed, confirmed_at, checkout_json, admin_remark, user_id, created_at, updated_at
          ) VALUES (?, 'checkout', 'recorded', ?, NULL, ?, ?, 1, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            profile_json = excluded.profile_json,
            data_json = excluded.data_json,
            final_confirmed = 1,
            confirmed_at = excluded.confirmed_at,
            checkout_json = excluded.checkout_json,
            admin_remark = excluded.admin_remark,
            user_id = COALESCE(submissions.user_id, excluded.user_id),
            updated_at = excluded.updated_at
        `).run(
          checkoutId,
          sid,
          JSON.stringify(profile),
          JSON.stringify(checkoutData),
          now,
          JSON.stringify(checkoutMeta),
          remark,
          member ? member.id : null,
          (prev && prev.created_at) || now,
          now
        );

        db.prepare(`
          UPDATE submissions
          SET final_confirmed = 1, confirmed_at = ?, checkout_json = ?, admin_remark = ?,
              user_id = COALESCE(user_id, ?)
          WHERE session_id = ? AND id != ?
        `).run(now, JSON.stringify(checkoutMeta), remark, member ? member.id : null, sid, checkoutId);

        rev = bumpRev();
      });

      broadcastAdmin('submission', { id: checkoutId, type: 'checkout', totalCount, rev });
      sendJson(req, res, 200, { ok: true, id: checkoutId, confirmedAt: now, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  /* ----- G. 管理端登入 / 登出（scrypt + timingSafeEqual + 失敗鎖定） ----- */
  if (pathname === '/api/admin/login' && req.method === 'POST') {
    const rl = checkRateLimit(`adm_login:${ipHash}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
      sendJson(req, res, 429, { ok: false, error: '管理員登入錯誤次數過多，請於 15 分鐘後重試。' }, { 'Retry-After': String(rl.retryAfterSec) });
      return;
    }
    try {
      const body = await readJsonBody(req, 16 * 1024);
      const user = cleanStr(body.username, 64);
      const pass = String(body.password || '');
      const userOk = safeStrEq(user, ADMIN_USERNAME);
      const passOk = verifyScryptHash(pass, ADMIN_PASSWORD_HASH);
      if (!userOk || !passOk) {
        logAudit(user || 'unknown', 'login_failed', '', '管理員帳號或密碼驗證失敗');
        sendJson(req, res, 401, { ok: false, error: '帳號或密碼錯誤。' });
        return;
      }
      // Reset failed bucket on success
      rateBuckets.delete(`adm_login:${ipHash}`);
      const issued = createAdminToken(user);
      logAudit(user, 'login_success', '', '登入研究管理後台');
      sendJson(req, res, 200, { ok: true, token: issued.token, expiresAt: issued.expiresAt, username: user });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    try {
      const body = await readJsonBody(req, 8 * 1024);
      revokedJtis.set(claims.jti, claims.exp);
      if (body && body.revokeAll) {
        bumpTokenEpoch();
        logAudit(claims.sub, 'revoke_all_tokens', '', '登出並撤銷所有發行中之管理員權杖');
      } else {
        logAudit(claims.sub, 'logout', '', '登出研究管理後台');
      }
      sendJson(req, res, 200, { ok: true });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  /* ----- H. 管理端一次性 SSE 票券與即時推播 ----- */
  if (pathname === '/api/admin/sse-ticket' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    const ticket = crypto.randomBytes(24).toString('hex');
    sseTickets.set(ticket, { sub: claims.sub, exp: Date.now() + 30 * 1000 });
    sendJson(req, res, 200, { ok: true, ticket });
    return;
  }

  if (pathname === '/api/admin/events' && req.method === 'GET') {
    const ticket = u.searchParams.get('ticket') || '';
    const info = sseTickets.get(ticket);
    if (!info || info.exp <= Date.now()) {
      sseTickets.delete(ticket);
      sendJson(req, res, 401, { ok: false, error: 'SSE 一次性票券無效或已過期。' });
      return;
    }
    sseTickets.delete(ticket); // Consume single-use ticket

    const cors = getCorsHeaders(req, res);
    applySecurityHeaders(
      req,
      res,
      Object.assign(
        {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        },
        cors.headers
      )
    );
    res.writeHead(200);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, rev: getRev() })}\n\n`);
    adminSseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      adminSseClients.delete(res);
    });
    return;
  }

  /* ----- I. 管理端完整狀態讀取、審核、點位編修與備份 ----- */
  if (pathname === '/api/admin/state' && req.method === 'GET') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    const rev = getRev();
    const sinceRev = Number(u.searchParams.get('sinceRev'));
    if (Number.isFinite(sinceRev) && sinceRev === rev) {
      sendJson(req, res, 200, { ok: true, unchanged: true, rev }, { 'Cache-Control': 'no-store' });
      return;
    }

    const placeRows = db.prepare('SELECT public_json, internal_json FROM places ORDER BY rowid ASC').all();
    const places = placeRows.map(hydratePlaceForAdmin);
    const subRows = db.prepare('SELECT * FROM submissions ORDER BY rowid ASC').all();
    const subs = subRows.map(rowToSub);
    const cfgRow = db.prepare('SELECT config_json FROM site_config WHERE id = 1').get();
    const config = cfgRow ? JSON.parse(cfgRow.config_json) : coreDefaults.defaultConfig;
    const auditLogs = db.prepare('SELECT actor, action, target_id, summary, created_at FROM audit_logs ORDER BY id DESC LIMIT 40').all();

    sendJson(
      req,
      res,
      200,
      {
        ok: true,
        rev,
        places,
        subs,
        config,
        auditLogs,
        securityInfo: {
          authMode: 'scrypt + HMAC-SHA256',
          tokenExpiresAt: toUTC8ISO(claims.exp),
          corsAllowlistCount: CORS_ALLOWED_ORIGINS.size,
          trustProxy: TRUST_PROXY,
          dbJournalMode: 'WAL',
          serverTimeUTC8: nowUTC8ISO()
        }
      },
      { 'Cache-Control': 'no-store' }
    );
    return;
  }

  if (pathname === '/api/admin/review' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    try {
      const body = await readJsonBody(req, 512 * 1024);
      const ids = Array.isArray(body.ids) ? body.ids.map((x) => cleanStr(x, 80)).filter(Boolean) : [];
      const action = body.action === 'reject' ? 'reject' : 'approve';
      const reason = cleanStr(body.reason, 300) || (action === 'reject' ? '研究管理端退回不予入庫' : '');
      if (!ids.length) {
        sendJson(req, res, 400, { ok: false, error: '未指定審核項目編號。' });
        return;
      }

      const now = nowUTC8ISO();
      let rev = 0;
      let processed = 0;
      inTransaction(() => {
        for (const id of ids) {
          const row = db.prepare('SELECT * FROM submissions WHERE id = ?').get(id);
          if (!row || row.type === 'checkout' || row.type === 'survey') continue;
          const sub = rowToSub(row);
          sub.status = action === 'approve' ? 'approved' : 'rejected';
          sub.reviewNote = action === 'approve' ? '' : reason;
          sub.reviewedAt = now;
          syncSubmissionInDb(sub);
          db.prepare(`
            UPDATE submissions
            SET status = ?, place_id = ?, data_json = ?, admin_remark = ?, review_note = ?, reviewed_at = ?, updated_at = ?
            WHERE id = ?
          `).run(
            sub.status,
            sub.placeId || null,
            JSON.stringify(sub.data || {}),
            sub.adminRemark || formatAdminRemark(sub),
            sub.reviewNote,
            now,
            now,
            sub.id
          );
          processed++;
        }
        rev = bumpRev();
        logAudit(claims.sub, `review_${action}`, ids.join(',').slice(0, 100), `審核 ${processed} 筆填答（${action}）`);
      });

      broadcastPublic('sync', { rev, updatedAt: now });
      broadcastAdmin('sync', { rev, updatedAt: now });
      sendJson(req, res, 200, { ok: true, processed, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/admin/places/save' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    try {
      const body = await readJsonBody(req, 1024 * 1024);
      const p = body.place && typeof body.place === 'object' ? body.place : null;
      if (!p || !cleanStr(p.name, 120)) {
        sendJson(req, res, 400, { ok: false, error: '缺少有效點位名稱。' });
        return;
      }
      const lat = Number(p.lat), lon = Number(p.lon);
      if (!inPenghuBounds(lat, lon)) {
        sendJson(req, res, 400, { ok: false, error: '座標超出澎湖群島範圍。' });
        return;
      }
      const now = nowUTC8ISO();
      p.id = cleanStr(p.id, 80) || `adm-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      p.status = 'approved';
      p.updatedAt = now;
      p.createdAt = p.createdAt || now;
      p.lat = Number(lat.toFixed(6));
      p.lon = Number(lon.toFixed(6));

      let rev = 0;
      inTransaction(() => {
        savePlaceRow(p);
        rev = bumpRev();
        logAudit(claims.sub, 'place_save', p.id, `儲存／編修點位「${cleanStr(p.name, 60)}」`);
      });

      broadcastPublic('sync', { rev, updatedAt: now });
      broadcastAdmin('sync', { rev, updatedAt: now });
      sendJson(req, res, 200, { ok: true, place: sanitizePlaceForPublic(p), rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/admin/places/import' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    try {
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      const rows = Array.isArray(body.rows) ? body.rows : [];
      const mode = body.mode === 'upsert' ? 'upsert' : 'append';
      if (!rows.length) {
        sendJson(req, res, 400, { ok: false, error: '匯入清單不可為空。' });
        return;
      }
      const now = nowUTC8ISO();
      let added = 0;
      let updated = 0;
      let rev = 0;

      inTransaction(() => {
        const existingRows = db.prepare('SELECT id, public_json, internal_json FROM places').all();
        const byName = new Map();
        for (const r of existingRows) {
          const hp = hydratePlaceForAdmin(r);
          byName.set(hp.name, hp);
        }

        for (const r of rows) {
          const rawName = cleanStr(r.name, 120);
          const lat = Number(r.lat), lon = Number(r.lon);
          if (!rawName || !inPenghuBounds(lat, lon)) continue;
          const parsed = parseParentheticalAliases(rawName);
          const aliases = parsed.parenAliases.map((an) => ({
            id: `al-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
            name: an,
            kind: '別名',
            usage: 'active',
            role: 'official',
            note: `CSV 匯入括號別名（${rawName}）`,
            endorsements: 0,
            knowledge: { active: 0, passive: 0, unknown: 0 },
            createdAt: now
          }));
          (Array.isArray(r.aliases) ? r.aliases : []).forEach((an) => {
            const cleanAn = cleanStr(an, 80);
            if (cleanAn && !aliases.some((x) => x.name === cleanAn)) {
              aliases.push({
                id: `al-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
                name: cleanAn,
                kind: '地方俗稱',
                usage: 'active',
                role: 'official',
                note: 'CSV 批次匯入',
                endorsements: 0,
                knowledge: { active: 0, passive: 0, unknown: 0 },
                createdAt: now
              });
            }
          });

          const existing = mode === 'upsert' ? byName.get(parsed.mainName) : null;
          if (existing) {
            existing.lat = Number(lat.toFixed(6));
            existing.lon = Number(lon.toFixed(6));
            if (r.township) existing.township = cleanStr(r.township, 32);
            if (r.system) existing.system = cleanStr(r.system, 60);
            if (r.category) existing.category = cleanStr(r.category, 40);
            if (r.intro) existing.intro = cleanStr(r.intro, 2000);
            aliases.forEach((al) => {
              if (!existing.aliases.some((x) => x.name === al.name)) existing.aliases.push(al);
            });
            existing.updatedAt = now;
            savePlaceRow(existing);
            updated++;
          } else {
            const np = {
              id: `csv-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
              name: parsed.mainName,
              rawNsaTitle: rawName,
              system: cleanStr(r.system, 60) || '群眾外包新增點位',
              township: cleanStr(r.township, 32) || detectTownship(lat, lon),
              category: cleanStr(r.category, 40) || '自然風景類',
              lat: Number(lat.toFixed(6)),
              lon: Number(lon.toFixed(6)),
              intro: cleanStr(r.intro, 2000),
              source: 'csv',
              status: 'approved',
              endorsements: 0,
              aliases,
              notes: [],
              counts: { resident: 0, tourist: 0, scholar: 0, other: 0 },
              knowledge: { active: 0, passive: 0, unknown: 0 },
              createdAt: now,
              updatedAt: now
            };
            savePlaceRow(np);
            added++;
          }
        }
        rev = bumpRev();
        logAudit(claims.sub, 'batch_import', '', `CSV 匯入新增 ${added} 筆、更新 ${updated} 筆`);
      });

      broadcastPublic('sync', { rev, updatedAt: now });
      broadcastAdmin('sync', { rev, updatedAt: now });
      sendJson(req, res, 200, { ok: true, added, updated, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/admin/places/delete' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    try {
      const body = await readJsonBody(req, 16 * 1024);
      const id = cleanStr(body.id, 80);
      if (!id) {
        sendJson(req, res, 400, { ok: false, error: '缺少點位編號。' });
        return;
      }
      const now = nowUTC8ISO();
      let rev = 0;
      inTransaction(() => {
        db.prepare('DELETE FROM places WHERE id = ?').run(id);
        rev = bumpRev();
        logAudit(claims.sub, 'place_delete', id, `刪除點位 ${id}`);
      });
      broadcastPublic('sync', { rev, updatedAt: now });
      broadcastAdmin('sync', { rev, updatedAt: now });
      sendJson(req, res, 200, { ok: true, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/admin/config' && req.method === 'POST') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    try {
      const body = await readJsonBody(req, 512 * 1024);
      const nextCfg = body.reset
        ? Object.assign({}, coreDefaults.defaultConfig)
        : Object.assign({}, coreDefaults.defaultConfig, body.config || {});
      if (!VALID_CONTRIB_MODES.has(nextCfg.publicContributorDisplayMode)) {
        nextCfg.publicContributorDisplayMode = 'user_choice';
      }
      const now = nowUTC8ISO();
      let rev = 0;
      inTransaction(() => {
        db.prepare('UPDATE site_config SET config_json = ?, updated_at = ? WHERE id = 1').run(JSON.stringify(nextCfg), now);
        const allPlaceRows = db.prepare('SELECT id, public_json, internal_json FROM places').all();
        for (const r of allPlaceRows) {
          const hp = hydratePlaceForAdmin(r);
          savePlaceRow(hp, nextCfg.publicContributorDisplayMode);
        }
        rev = bumpRev();
        logAudit(claims.sub, body.reset ? 'config_reset' : 'config_update', 'site_config', body.reset ? '還原預設系統文案' : `更新系統文案與公開顯示原則（${nextCfg.publicContributorDisplayMode}）`);
      });
      broadcastPublic('sync', { rev, updatedAt: now });
      broadcastAdmin('sync', { rev, updatedAt: now });
      sendJson(req, res, 200, { ok: true, config: nextCfg, rev });
    } catch (err) {
      sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
    }
    return;
  }

  if (pathname === '/api/admin/backup' && req.method === 'GET') {
    const claims = requireAdmin(req, res);
    if (!claims) return;
    const places = db.prepare('SELECT public_json, internal_json FROM places ORDER BY rowid ASC').all().map(hydratePlaceForAdmin);
    const subs = db.prepare('SELECT * FROM submissions ORDER BY rowid ASC').all().map(rowToSub);
    const cfgRow = db.prepare('SELECT config_json FROM site_config WHERE id = 1').get();
    const config = cfgRow ? JSON.parse(cfgRow.config_json) : coreDefaults.defaultConfig;
    const auditLogs = db.prepare('SELECT actor, action, target_id, summary, created_at FROM audit_logs ORDER BY id DESC LIMIT 100').all();
    logAudit(claims.sub, 'backup_export', '', `匯出完整資料庫備份（${places.length} 處點位、${subs.length} 筆填答紀錄）`);
    sendJson(
      req,
      res,
      200,
      {
        version: '1.0.0',
        exportedAt: nowUTC8ISO(),
        rev: getRev(),
        places,
        subs,
        config,
        auditLogs
      },
      { 'Cache-Control': 'no-store' }
    );
    return;
  }

  /* ----- J. 管理端專用同源圖磚代理（需管理員認證 + 嚴格域名／格式白名單 + 2MB 上限） ----- */
  if (pathname === '/api/admin/tile-proxy' && req.method === 'GET') {
    const claims = requireAdmin(req, res);
    if (!claims) return;

    const base = u.searchParams.get('base') || '';
    const z = Number(u.searchParams.get('z'));
    const x = Number(u.searchParams.get('x'));
    const y = Number(u.searchParams.get('y'));
    const maxCoord = Number.isInteger(z) && z >= 0 && z <= 19 ? Math.pow(2, z) - 1 : -1;

    if (
      !['nlsc_emap', 'osm_muted', 'satellite'].includes(base) ||
      !Number.isInteger(z) || z < 0 || z > 19 ||
      !Number.isInteger(x) || x < 0 || x > maxCoord ||
      !Number.isInteger(y) || y < 0 || y > maxCoord
    ) {
      sendJson(req, res, 400, { ok: false, error: '圖磚座標參數無效。' });
      return;
    }

    const upstreamUrl =
      base === 'nlsc_emap'
        ? `https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/${z}/${y}/${x}`
        : base === 'osm_muted'
        ? `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
        : `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

    const fetchUpstream = (family) =>
      new Promise((resolve, reject) => {
        const opts = {
          timeout: 10000,
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: 500,
          headers: {
            'User-Agent': 'PenghuVGI-Production/1.0',
            Accept: 'image/png,image/jpeg,image/webp,*/*'
          }
        };
        if (family) opts.family = family;
        const upReq = https.get(upstreamUrl, opts, (upRes) => {
          if (upRes.statusCode !== 200) {
            upRes.resume();
            reject(new Error(`Upstream HTTP ${upRes.statusCode}`));
            return;
          }
          const ct = String(upRes.headers['content-type'] || '');
          if (!ct.startsWith('image/')) {
            upRes.resume();
            reject(new Error('Invalid upstream image content-type'));
            return;
          }
          let total = 0;
          const chunks = [];
          upRes.on('data', (c) => {
            total += c.length;
            if (total > 2 * 1024 * 1024) {
              upReq.destroy(new Error('Tile payload exceeds 2MB limit'));
              return;
            }
            chunks.push(c);
          });
          upRes.on('end', () => resolve({ contentType: ct, body: Buffer.concat(chunks) }));
          upRes.on('error', reject);
        });
        upReq.on('timeout', () => upReq.destroy(new Error('Upstream timeout')));
        upReq.on('error', reject);
      });

    try {
      let tileData;
      try { tileData = await fetchUpstream(4); } catch { tileData = await fetchUpstream(undefined); }
      const cors = getCorsHeaders(req, res);
      applySecurityHeaders(
        req,
        res,
        Object.assign(
          {
            'Content-Type': tileData.contentType,
            'Cache-Control': 'public, max-age=86400'
          },
          cors.headers
        )
      );
      res.statusCode = 200;
      res.end(tileData.body);
    } catch (err) {
      sendJson(req, res, 502, { ok: false, error: err.message });
    }
    return;
  }

  /* ----- K. 靜態檔案服務（路徑遍歷防護與點檔案封鎖） ----- */
  let relPath = pathname;
  if (relPath === '/' || relPath === '/index.html') relPath = '/index.html';
  else if (relPath === '/admin' || relPath === '/admin/' || relPath === '/admin.html') relPath = '/admin.html';

  let decoded = '';
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const segments = decoded.split('/').filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.'))) {
    applySecurityHeaders(req, res, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  const filePath = path.resolve(PUB_DIR, '.' + decoded);
  if (!filePath.startsWith(PUB_DIR + path.sep) && filePath !== PUB_DIR) {
    applySecurityHeaders(req, res, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    applySecurityHeaders(req, res, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.statusCode = 404;
    res.end('404 Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  applySecurityHeaders(req, res, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
  });
  res.statusCode = 200;
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Penghu VGI Production V1.0 listening on port ${PORT} (${NODE_ENV})`);
  console.log(`Database: ${DB_PATH} (${db.prepare('SELECT COUNT(*) AS cnt FROM places').get().cnt} places ready)`);
  if (generatedBootPassword) {
    console.warn(`[SECURITY NOTICE] 未設定 ADMIN_PASSWORD 或 ADMIN_PASSWORD_HASH，已自動產生本次啟動一次性高強度密碼（帳號 ${ADMIN_USERNAME}）：${generatedBootPassword}`);
    console.warn('[SECURITY NOTICE] 正式部署請透過 `npm run hash-password` 設定 ADMIN_PASSWORD_HASH 環境變數。');
  }
});
