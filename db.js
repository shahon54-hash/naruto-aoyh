const fs = require('fs');
const path = require('path');

const DATABASE_URL = process.env.DATABASE_URL ? String(process.env.DATABASE_URL).trim() : '';
const USE_PG = Boolean(DATABASE_URL);

const DEFAULT_DB = {
  accounts: [
    { username: 'shahon', password: '12345678' }
  ],
  apps: [],
  users: {},
  resellers: {},
  resellersList: [],
  licenses: {}
};

function normalizeState(state) {
  const s = state && typeof state === 'object' ? state : {};
  return {
    accounts: Array.isArray(s.accounts) ? s.accounts : [],
    apps: Array.isArray(s.apps) ? s.apps : [],
    users: s.users && typeof s.users === 'object' ? s.users : {},
    resellers: s.resellers && typeof s.resellers === 'object' && !Array.isArray(s.resellers) ? s.resellers : {},
    resellersList: Array.isArray(s.resellersList) ? s.resellersList : [],
    licenses: s.licenses && typeof s.licenses === 'object' ? s.licenses : {}
  };
}

// ── POSTGRES BACKEND (Render / Neon / Supabase) ─────────────────────────
let pgPool = null;
let pgInitPromise = null;

function getPgPool() {
  if (!pgPool) {
    const { Pool } = require('pg');
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1')
        ? false
        : { rejectUnauthorized: false }
    });
  }
  return pgPool;
}

async function ensurePgInit() {
  if (!pgInitPromise) {
    pgInitPromise = (async () => {
      const pool = getPgPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS panel_state (
          id INTEGER PRIMARY KEY,
          data TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_sessions (
          session_id TEXT PRIMARY KEY,
          app_id TEXT NOT NULL,
          created_at BIGINT NOT NULL
        );
      `);
    })();
  }
  return pgInitPromise;
}

// ── SQLITE BACKEND (Local fallback) ─────────────────────────────────────
let sqliteDb = null;
let DB_PATH = USE_PG ? 'PostgreSQL (DATABASE_URL)' : '';

function getSqliteDb() {
  if (sqliteDb) return sqliteDb;
  const { DatabaseSync } = require('node:sqlite');
  const DATA_DIR = path.join(__dirname, 'data');
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  DB_PATH = path.join(DATA_DIR, 'naruto_auth.db');
  sqliteDb = new DatabaseSync(DB_PATH);
  sqliteDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;

    CREATE TABLE IF NOT EXISTS panel_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS accounts (
      username TEXT PRIMARY KEY,
      password TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner TEXT NOT NULL,
      ownerid TEXT NOT NULL,
      secret TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '1.0'
    );

    CREATE TABLE IF NOT EXISTS app_users (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      expires_at TEXT DEFAULT '',
      hw_lock INTEGER DEFAULT 0,
      hwid TEXT,
      status TEXT DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      lic_key TEXT NOT NULL,
      note TEXT DEFAULT '',
      expires_at TEXT DEFAULT '',
      hw_lock INTEGER DEFAULT 0,
      max_users INTEGER DEFAULT 1,
      used_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'unused',
      used_by TEXT
    );

    CREATE TABLE IF NOT EXISTS resellers (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      app_perms TEXT NOT NULL DEFAULT '[]',
      status TEXT DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      session_id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  try { sqliteDb.exec('ALTER TABLE licenses ADD COLUMN max_users INTEGER DEFAULT 1;'); } catch {}
  try { sqliteDb.exec('ALTER TABLE licenses ADD COLUMN used_count INTEGER DEFAULT 0;'); } catch {}
  return sqliteDb;
}

if (!USE_PG) {
  getSqliteDb();
}

// ── UNIFIED ASYNC API ───────────────────────────────────────────────────
async function getPanelState() {
  if (USE_PG) {
    await ensurePgInit();
    const res = await getPgPool().query('SELECT data FROM panel_state WHERE id = 1');
    if (!res.rows.length) {
      const seeded = structuredClone(DEFAULT_DB);
      await savePanelState(seeded);
      return seeded;
    }
    try {
      return normalizeState(JSON.parse(res.rows[0].data));
    } catch {
      return structuredClone(DEFAULT_DB);
    }
  }

  const db = getSqliteDb();
  const row = db.prepare('SELECT data FROM panel_state WHERE id = 1').get();
  if (!row) {
    const seeded = structuredClone(DEFAULT_DB);
    await savePanelState(seeded);
    return seeded;
  }
  try {
    return normalizeState(JSON.parse(row.data));
  } catch {
    return structuredClone(DEFAULT_DB);
  }
}

async function savePanelState(state) {
  const normalized = normalizeState(state);
  const now = new Date().toISOString();

  if (USE_PG) {
    await ensurePgInit();
    await getPgPool().query(
      `INSERT INTO panel_state (id, data, updated_at)
       VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
      [JSON.stringify(normalized), now]
    );
    return normalized;
  }

  const db = getSqliteDb();
  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT INTO panel_state (id, data, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `).run(JSON.stringify(normalized), now);

    db.exec('DELETE FROM accounts; DELETE FROM apps; DELETE FROM app_users; DELETE FROM licenses; DELETE FROM resellers;');

    const insAcc = db.prepare('INSERT OR REPLACE INTO accounts (username, password) VALUES (?, ?)');
    for (const acc of normalized.accounts) {
      if (acc && acc.username) insAcc.run(String(acc.username), String(acc.password || ''));
    }

    const insApp = db.prepare('INSERT OR REPLACE INTO apps (id, name, owner, ownerid, secret, version) VALUES (?, ?, ?, ?, ?, ?)');
    for (const app of normalized.apps) {
      if (app && app.id) {
        insApp.run(String(app.id), String(app.name || ''), String(app.owner || ''), String(app.ownerid || ''), String(app.secret || ''), String(app.version || '1.0'));
      }
    }

    const insUser = db.prepare('INSERT OR REPLACE INTO app_users (id, app_id, username, password, expires_at, hw_lock, hwid, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [appId, userList] of Object.entries(normalized.users)) {
      if (!Array.isArray(userList)) continue;
      for (const u of userList) {
        if (u && u.id) {
          insUser.run(String(u.id), String(appId), String(u.username || ''), String(u.password || ''), String(u.expiresAt || ''), u.hwLock ? 1 : 0, u.hwid ? String(u.hwid) : null, String(u.status || 'active'));
        }
      }
    }

    const insLic = db.prepare('INSERT OR REPLACE INTO licenses (id, app_id, lic_key, note, expires_at, hw_lock, max_users, used_count, status, used_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [appId, licList] of Object.entries(normalized.licenses)) {
      if (!Array.isArray(licList)) continue;
      for (const l of licList) {
        if (l && l.id) {
          const maxUsers = Number.isFinite(Number(l.maxUsers)) ? Number(l.maxUsers) : 1;
          const usedCount = Array.isArray(l.usedByList) ? l.usedByList.length : (l.usedBy ? 1 : 0);
          insLic.run(String(l.id), String(appId), String(l.key || ''), String(l.note || ''), String(l.expiresAt || ''), l.hwLock ? 1 : 0, maxUsers, usedCount, String(l.status || 'unused'), l.usedBy ? String(l.usedBy) : null);
        }
      }
    }

    const insRes = db.prepare('INSERT OR REPLACE INTO resellers (id, username, password, app_perms, status) VALUES (?, ?, ?, ?, ?)');
    for (const r of normalized.resellersList) {
      if (r && r.id) {
        insRes.run(String(r.id), String(r.username || ''), String(r.password || ''), JSON.stringify(Array.isArray(r.appPerms) ? r.appPerms : []), String(r.status || 'active'));
      }
    }

    db.exec('COMMIT');
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch {}
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return normalized;
}

async function createSession(appId, sessionId) {
  if (USE_PG) {
    await ensurePgInit();
    await getPgPool().query(
      `INSERT INTO auth_sessions (session_id, app_id, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO UPDATE SET app_id = EXCLUDED.app_id, created_at = EXCLUDED.created_at`,
      [sessionId, appId, Date.now()]
    );
    return;
  }
  getSqliteDb().prepare('INSERT OR REPLACE INTO auth_sessions (session_id, app_id, created_at) VALUES (?, ?, ?)')
    .run(sessionId, appId, Date.now());
}

async function getSession(sessionId) {
  if (USE_PG) {
    await ensurePgInit();
    const res = await getPgPool().query(
      'SELECT session_id, app_id, created_at FROM auth_sessions WHERE session_id = $1',
      [sessionId]
    );
    return res.rows[0] || null;
  }
  return getSqliteDb().prepare('SELECT session_id, app_id, created_at FROM auth_sessions WHERE session_id = ?').get(sessionId);
}

module.exports = {
  DB_PATH,
  USE_PG,
  getPanelState,
  savePanelState,
  createSession,
  getSession
};
