const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { getPanelState, savePanelState, createSession, getSession, DB_PATH } = require('./db');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve static frontend + video
app.use(express.static(path.join(__dirname, 'public')));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true, database: DB_PATH, timestamp: new Date().toISOString() });
});

// Panel DB Sync API (used by public/index.html)
app.get('/api/db', async (req, res) => {
  try {
    const state = await getPanelState();
    res.json(state);
  } catch (err) {
    console.error('GET /api/db error:', err);
    res.status(500).json({ error: 'Database read failed' });
  }
});

app.put('/api/db', async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    const saved = await savePanelState(body);
    res.json({ ok: true, accounts: saved.accounts.length, apps: saved.apps.length });
  } catch (err) {
    console.error('PUT /api/db error:', err);
    res.status(500).json({ error: 'Database write failed' });
  }
});

// Helper to check expiry strings like "31 Dec 2026", "2026-12-31", "Never", ""
function isExpired(expiresAt) {
  if (!expiresAt) return false;
  const val = String(expiresAt).trim();
  if (!val || val.toLowerCase() === 'never' || val.toLowerCase() === 'lifetime') return false;
  const parsed = Date.parse(val);
  if (Number.isNaN(parsed)) return false;
  // Valid until end of that day
  return Date.now() > parsed + 86400000;
}

// Client SDK Auth API (C#, C++, Python, Lua, JS, VB.NET)
app.post('/api/auth', async (req, res) => {
  try {
    const { type, name, ownerid, ver, sessionid, username, pass, key, hwid } = req.body || {};
    const state = await getPanelState();

    const findApp = () => state.apps.find(
      a => a.name === name && a.ownerid === ownerid
    );

    if (type === 'init') {
      const targetApp = findApp();
      if (!targetApp) {
        return res.json({ success: false, message: 'Application not found.' });
      }
      if (ver && targetApp.version && ver !== targetApp.version) {
        return res.json({ success: false, message: `Invalid version. Expected ${targetApp.version}.` });
      }
      const sid = crypto.randomBytes(16).toString('hex');
      await createSession(targetApp.id, sid);
      return res.json({ success: true, message: 'Initialized', sessionid: sid });
    }

    // Validate session or app
    const targetApp = findApp();
    if (!targetApp) {
      return res.json({ success: false, message: 'Application not found.' });
    }
    if (sessionid) {
      const sess = await getSession(sessionid);
      if (!sess || sess.app_id !== targetApp.id) {
        return res.json({ success: false, message: 'Invalid or expired session.' });
      }
    }

    if (!state.users[targetApp.id]) state.users[targetApp.id] = [];
    if (!state.licenses[targetApp.id]) state.licenses[targetApp.id] = [];

    if (type === 'login') {
      if (!username || !pass) {
        return res.json({ success: false, message: 'Username and password are required.' });
      }
      const user = state.users[targetApp.id].find(u => u.username === username);
      if (!user || user.password !== pass) {
        return res.json({ success: false, message: 'Invalid username or password.' });
      }
      if (user.status !== 'active') {
        return res.json({ success: false, message: 'Account is deactivated.' });
      }
      if (isExpired(user.expiresAt)) {
        return res.json({ success: false, message: 'Subscription expired.' });
      }
      if (user.hwLock) {
        const clientHwid = hwid ? String(hwid).trim() : '';
        if (user.hwid && clientHwid && user.hwid !== clientHwid) {
          return res.json({ success: false, message: 'HWID mismatch.' });
        }
        if (!user.hwid && clientHwid) {
          user.hwid = clientHwid;
          await savePanelState(state);
        }
      }
      return res.json({
        success: true,
        message: 'Logged in!',
        info: {
          username: user.username,
          expiresAt: user.expiresAt || 'Never',
          hwid: user.hwid || null
        }
      });
    }

    if (type === 'register') {
      if (!username || !pass || !key) {
        return res.json({ success: false, message: 'Username, password, and license key are required.' });
      }
      if (state.users[targetApp.id].find(u => u.username === username)) {
        return res.json({ success: false, message: 'Username already exists.' });
      }
      const licKey = String(key).trim().toUpperCase();
      const lic = state.licenses[targetApp.id].find(l => l.key === licKey);
      if (!lic) {
        return res.json({ success: false, message: 'Invalid license key.' });
      }
      const maxUsers = Number.isFinite(Number(lic.maxUsers)) ? Number(lic.maxUsers) : 1;
      const usedByList = Array.isArray(lic.usedByList)
        ? [...lic.usedByList]
        : (lic.usedBy ? String(lic.usedBy).split(',').map(s => s.trim()).filter(Boolean) : []);

      if (maxUsers > 0 && usedByList.length >= maxUsers) {
        return res.json({ success: false, message: 'License key usage limit reached.' });
      }
      if (maxUsers === 1 && lic.status === 'used' && usedByList.length === 0) {
        return res.json({ success: false, message: 'License key already used.' });
      }

      const newUser = {
        id: Math.random().toString(36).slice(2, 10),
        username: String(username).trim(),
        password: String(pass),
        expiresAt: lic.expiresAt || '',
        hwLock: Boolean(lic.hwLock),
        hwid: lic.hwLock && hwid ? String(hwid).trim() : null,
        status: 'active'
      };

      state.users[targetApp.id].push(newUser);
      usedByList.push(newUser.username);
      lic.usedByList = usedByList;
      lic.usedBy = usedByList.join(', ');
      lic.status = (maxUsers > 0 && usedByList.length >= maxUsers) ? 'used' : 'active';
      await savePanelState(state);

      return res.json({
        success: true,
        message: 'Registered successfully!',
        info: {
          username: newUser.username,
          expiresAt: newUser.expiresAt || 'Never'
        }
      });
    }

    if (type === 'check') {
      return res.json({ success: true, message: 'Session valid' });
    }

    if (type === 'resethwid' || type === 'hwid_reset') {
      if (!username) {
        return res.json({ success: false, message: 'Username is required.' });
      }
      const user = state.users[targetApp.id].find(u => u.username === username);
      if (!user) {
        return res.json({ success: false, message: 'User not found.' });
      }
      const hasSecret = req.body.secret && req.body.secret === targetApp.secret;
      const hasPass = pass && user.password === pass;
      if (!hasSecret && !hasPass) {
        return res.json({ success: false, message: 'Invalid credentials or secret.' });
      }
      user.hwid = null;
      await savePanelState(state);
      return res.json({ success: true, message: 'HWID reset successfully.' });
    }

    return res.json({ success: false, message: 'Unsupported request type.' });
  } catch (err) {
    console.error('POST /api/auth error:', err);
    res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

// Express JSON / payload error handler (prevents crashes on malformed requests)
app.use((err, req, res, next) => {
  console.error('Request error:', err.message);
  if (!res.headersSent) {
    res.status(err.status || 400).json({ success: false, error: 'Invalid request' });
  }
});

// Fallback to index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`NarutoAuth Panel running at http://localhost:${PORT}`);
  console.log(`SQLite Database: ${DB_PATH}`);
});
