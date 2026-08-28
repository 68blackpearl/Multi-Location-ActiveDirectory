'use strict';

const session = require('express-session');
const { run, get, all } = require('./db');

/**
 * Minimal SQLite-backed session store so sessions survive a restart without
 * pulling in an extra dependency.
 */
class SqliteStore extends session.Store {
  constructor({ ttlMs = 8 * 60 * 60 * 1000, pruneIntervalMs = 15 * 60 * 1000 } = {}) {
    super();
    this.ttlMs = ttlMs;
    this.timer = setInterval(() => this.prune(), pruneIntervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    this.prune();
  }

  prune() {
    try {
      run('DELETE FROM sessions WHERE expires < ?', [Date.now()]);
    } catch (err) {
      console.error('[session] prune failed:', err.message);
    }
  }

  expiryFor(sess) {
    const cookieExpiry = sess && sess.cookie && sess.cookie.expires;
    if (cookieExpiry) return new Date(cookieExpiry).getTime();
    return Date.now() + this.ttlMs;
  }

  get(sid, cb) {
    try {
      const row = get('SELECT data, expires FROM sessions WHERE sid = ?', [sid]);
      if (!row) return cb(null, null);
      if (row.expires < Date.now()) {
        run('DELETE FROM sessions WHERE sid = ?', [sid]);
        return cb(null, null);
      }
      return cb(null, JSON.parse(row.data));
    } catch (err) {
      return cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      run(
        `INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?)
         ON CONFLICT(sid) DO UPDATE SET expires = excluded.expires, data = excluded.data`,
        [sid, this.expiryFor(sess), JSON.stringify(sess)]
      );
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }

  touch(sid, sess, cb) {
    try {
      run('UPDATE sessions SET expires = ? WHERE sid = ?', [this.expiryFor(sess), sid]);
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }

  destroy(sid, cb) {
    try {
      run('DELETE FROM sessions WHERE sid = ?', [sid]);
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }

  length(cb) {
    try {
      return cb(null, get('SELECT COUNT(*) AS n FROM sessions').n);
    } catch (err) {
      return cb(err);
    }
  }

  clear(cb) {
    try {
      run('DELETE FROM sessions');
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }

  all(cb) {
    try {
      const rows = all('SELECT sid, data FROM sessions WHERE expires >= ?', [Date.now()]);
      return cb(null, rows.map((r) => JSON.parse(r.data)));
    } catch (err) {
      return cb(err);
    }
  }
}

module.exports = SqliteStore;
