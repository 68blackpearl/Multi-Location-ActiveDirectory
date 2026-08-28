'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');

const { DB_FILE } = require('./src/db');
const SqliteStore = require('./src/session-store');
const { requireAuth, authenticate, changePassword } = require('./src/auth');
const { logAction } = require('./src/audit');
const { asyncRoute, httpError, actorOf } = require('./src/helpers');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const BEHIND_PROXY = process.env.TRUST_PROXY === 'true';
const SECURE_COOKIES = process.env.SECURE_COOKIES === 'true';

const app = express();
if (BEHIND_PROXY) app.set('trust proxy', 1);
app.disable('x-powered-by');

// The package upload streams its body straight to disk, so it must not be
// swallowed by a body parser first.
const RAW_BODY_ROUTES = /^\/api\/deploy\/packages\/?$/;

app.use((req, res, next) => {
  if (req.method === 'POST' && RAW_BODY_ROUTES.test(req.path)) return next();
  return express.json({ limit: '25mb' })(req, res, next);
});
app.use((req, res, next) => {
  if (req.method === 'POST' && RAW_BODY_ROUTES.test(req.path)) return next();
  return express.urlencoded({ extended: false })(req, res, next);
});

app.use(session({
  name: 'adportal.sid',
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  store: new SqliteStore(),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: SECURE_COOKIES,
    maxAge: 8 * 60 * 60 * 1000,
  },
}));

/* ------------------------------------------------------------------ *
 * Authentication
 * ------------------------------------------------------------------ */

app.post('/api/auth/login', asyncRoute((req, res) => {
  const { username, password } = req.body || {};
  const user = authenticate(username, password);
  if (!user) {
    logAction({ actor: String(username || 'unknown'), action: 'auth.login_failed', details: { ip: req.ip } });
    // Deliberately vague - do not confirm whether the username exists.
    return res.status(401).json({ error: 'Incorrect username or password' });
  }
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Could not start a session' });
    req.session.user = user;
    logAction({ actor: user.username, action: 'auth.login', details: { ip: req.ip } });
    res.json({ user });
  });
}));

app.post('/api/auth/logout', (req, res) => {
  const username = req.session && req.session.user ? req.session.user.username : null;
  req.session.destroy(() => {
    if (username) logAction({ actor: username, action: 'auth.logout' });
    res.clearCookie('adportal.sid');
    res.json({ ok: true });
  });
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session || !req.session.user) return res.status(401).json({ error: 'Not signed in' });
  res.json({ user: req.session.user });
});

app.post('/api/auth/password', asyncRoute((req, res) => {
  if (!req.session || !req.session.user) throw httpError(401, 'Not signed in');
  const { current_password, new_password } = req.body || {};
  changePassword(req.session.user.id, current_password, new_password, {
    // A forced first-login change still needs the temporary password.
    requireCurrent: true,
  });
  req.session.user = { ...req.session.user, must_change_pw: false };
  res.json({ ok: true, user: req.session.user });
}));

/* ------------------------------------------------------------------ *
 * API
 * ------------------------------------------------------------------ */

/*
 * Agents authenticate with their own key, not a portal session, so their
 * endpoints are mounted before requireAuth. They are still authenticated -
 * see authenticateAgent in routes/agents.js.
 */
app.use('/api/agent', require('./src/routes/agents'));

// The agent installer and script are fetched by machines being enrolled,
// before they hold any credential, so this path is deliberately public. It
// serves two read-only PowerShell files and nothing else.
app.use('/agent', express.static(path.join(__dirname, 'agent'), {
  extensions: ['ps1'],
  setHeaders: (res) => res.setHeader('Content-Type', 'text/plain; charset=utf-8'),
}));

app.use('/api', requireAuth);
app.use('/api/locations', require('./src/routes/locations'));
app.use('/api/users', require('./src/routes/users'));
app.use('/api/assets', require('./src/routes/assets'));
app.use('/api/software', require('./src/routes/software'));
app.use('/api/scan', require('./src/routes/scan'));
app.use('/api/deploy', require('./src/routes/deploy'));
app.use('/api/actions', require('./src/routes/actions'));
app.use('/api/organise', require('./src/routes/organise'));
app.use('/api/agents', require('./src/routes/agents').admin);
app.use('/api/assignments', require('./src/routes/assignments'));
app.use('/api/dashboard', require('./src/routes/dashboard'));
app.use('/api/admin', require('./src/routes/admin'));

app.use('/api', (req, res) => res.status(404).json({ error: `No such endpoint: ${req.method} ${req.originalUrl}` }));

/* ------------------------------------------------------------------ *
 * Static front-end
 * ------------------------------------------------------------------ */

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}:`, err);
  res.status(status).json({ error: err.message || 'Something went wrong' });
});

const scanner = require('./src/scanner');

const server = app.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log('');
  console.log('  IT Asset Portal');
  console.log('  ---------------');
  console.log(`  Listening on   http://${shown}:${PORT}`);
  console.log(`  Database       ${DB_FILE}`);
  if (!process.env.SESSION_SECRET) {
    console.log('  Note           SESSION_SECRET is not set - everyone will be signed out on restart.');
  }

  if (process.env.DISABLE_SCAN_SCHEDULER === 'true') {
    console.log('  Scanner        Scheduler disabled (DISABLE_SCAN_SCHEDULER=true)');
  } else {
    scanner.startScheduler();
    console.log('  Scanner        Scheduler running - saved targets scan on their interval');
  }
  console.log('');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n  Received ${signal}, shutting down.`);
    server.close(() => process.exit(0));
  });
}

module.exports = app;
