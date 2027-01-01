const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'naruto_auth.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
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

// Safe migration for existing databases
try { db.exec('ALTER TABLE licenses ADD COLUMN max_users INTEGER DEFAULT 1;'); } catch {}
try { db.exec('ALTER TABLE licenses ADD COLUMN used_count INTEGER DEFAULT 0;'); } catch {}

const DEFAULT_DB = {
  accounts: [],
  apps: [],
  users: {},
  resellers: {},
  resellersList: [],
  licenses: {}
};

function getPanelState() {
  const row = db.prepare('SELECT data FROM panel_state WHERE id = 1').get();
  if (!row) {
    savePanelState(DEFAULT_DB);
    return structuredClone(DEFAULT_DB);
  }
  try {
    const parsed = JSON.parse(row.data);
    return {
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      apps: Array.isArray(parsed.apps) ? parsed.apps : [],
      users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
      resellers: parsed.resellers && typeof parsed.resellers === 'object' ? parsed.resellers : {},
      resellersList: Array.isArray(parsed.resellersList) ? parsed.resellersList : [],
      licenses: parsed.licenses && typeof parsed.licenses === 'object' ? parsed.licenses : {}
    };
  } catch {
    return structuredClone(DEFAULT_DB);
  }
}

function savePanelState(state) {
  const normalized = {
    accounts: Array.isArray(state.accounts) ? state.accounts : [],
    apps: Array.isArray(state.apps) ? state.apps : [],
    users: state.users && typeof state.users === 'object' ? state.users : {},
    resellers: state.resellers && typeof state.resellers === 'object' && !Array.isArray(state.resellers) ? state.resellers : {},
    resellersList: Array.isArray(state.resellersList) ? state.resellersList : [],
    licenses: state.licenses && typeof state.licenses === 'object' ? state.licenses : {}
  };

  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT INTO panel_state (id, data, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `).run(JSON.stringify(normalized), now);

    // Sync normalized SQLite tables so data is cleanly queryable
    db.exec('DELETE FROM accounts; DELETE FROM apps; DELETE FROM app_users; DELETE FROM licenses; DELETE FROM resellers;');

    const insAcc = db.prepare('INSERT OR REPLACE INTO accounts (username, password) VALUES (?, ?)');
    for (const acc of normalized.accounts) {
      if (acc && acc.username) {
        insAcc.run(String(acc.username), String(acc.password || ''));
      }
    }

    const insApp = db.prepare('INSERT OR REPLACE INTO apps (id, name, owner, ownerid, secret, version) VALUES (?, ?, ?, ?, ?, ?)');
    for (const app of normalized.apps) {
      if (app && app.id) {
        insApp.run(
          String(app.id),
          String(app.name || ''),
          String(app.owner || ''),
          String(app.ownerid || ''),
          String(app.secret || ''),
          String(app.version || '1.0')
        );
      }
    }

    const insUser = db.prepare('INSERT OR REPLACE INTO app_users (id, app_id, username, password, expires_at, hw_lock, hwid, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [appId, userList] of Object.entries(normalized.users)) {
      if (!Array.isArray(userList)) continue;
      for (const u of userList) {
        if (u && u.id) {
          insUser.run(
            String(u.id),
            String(appId),
            String(u.username || ''),
            String(u.password || ''),
            String(u.expiresAt || ''),
            u.hwLock ? 1 : 0,
            u.hwid ? String(u.hwid) : null,
            String(u.status || 'active')
          );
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
          insLic.run(
            String(l.id),
            String(appId),
            String(l.key || ''),
            String(l.note || ''),
            String(l.expiresAt || ''),
            l.hwLock ? 1 : 0,
            maxUsers,
            usedCount,
            String(l.status || 'unused'),
            l.usedBy ? String(l.usedBy) : null
          );
        }
      }
    }

    const insRes = db.prepare('INSERT OR REPLACE INTO resellers (id, username, password, app_perms, status) VALUES (?, ?, ?, ?, ?)');
    for (const r of normalized.resellersList) {
      if (r && r.id) {
        insRes.run(
          String(r.id),
          String(r.username || ''),
          String(r.password || ''),
          JSON.stringify(Array.isArray(r.appPerms) ? r.appPerms : []),
          String(r.status || 'active')
        );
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

function createSession(appId, sessionId) {
  db.prepare('INSERT OR REPLACE INTO auth_sessions (session_id, app_id, created_at) VALUES (?, ?, ?)')
    .run(sessionId, appId, Date.now());
}

function getSession(sessionId) {
  return db.prepare('SELECT session_id, app_id, created_at FROM auth_sessions WHERE session_id = ?').get(sessionId);
}

module.exports = {
  db,
  DB_PATH,
  getPanelState,
  savePanelState,
  createSession,
  getSession
};
