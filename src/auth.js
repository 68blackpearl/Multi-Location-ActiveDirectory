'use strict';

const { all, get, run, hashPassword, verifyPassword } = require('./db');
const { logAction } = require('./audit');

/** Role hierarchy: what each role is allowed to do. */
const ROLE_RANK = { viewer: 1, editor: 2, admin: 3 };

function rankOf(role) {
  return ROLE_RANK[role] || 0;
}

/** Express middleware: require an authenticated session. */
function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Not signed in' });
  }
  // A user forced to change their password may only reach the password endpoint.
  if (req.session.user.must_change_pw && !req.path.startsWith('/auth/password')) {
    return res.status(403).json({ error: 'Password change required', mustChangePassword: true });
  }
  next();
}

/** Express middleware factory: require at least the given role. */
function requireRole(minimumRole) {
  return (req, res, next) => {
    if (!req.session || !req.session.user) {
      return res.status(401).json({ error: 'Not signed in' });
    }
    if (rankOf(req.session.user.role) < rankOf(minimumRole)) {
      return res.status(403).json({
        error: `This action requires the "${minimumRole}" role or higher.`,
      });
    }
    next();
  };
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    email: row.email,
    role: row.role,
    active: !!row.active,
    must_change_pw: !!row.must_change_pw,
    last_login: row.last_login,
    created_at: row.created_at,
  };
}

function authenticate(username, password) {
  const row = get('SELECT * FROM app_users WHERE username = ? COLLATE NOCASE', [String(username || '').trim()]);
  if (!row || !row.active) return null;
  if (!verifyPassword(password, row.password_hash)) return null;
  run("UPDATE app_users SET last_login = datetime('now') WHERE id = ?", [row.id]);
  return publicUser(row);
}

function changePassword(userId, currentPassword, newPassword, { requireCurrent = true } = {}) {
  const row = get('SELECT * FROM app_users WHERE id = ?', [userId]);
  if (!row) throw Object.assign(new Error('Account not found'), { status: 404 });
  if (requireCurrent && !verifyPassword(currentPassword, row.password_hash)) {
    throw Object.assign(new Error('Current password is incorrect'), { status: 400 });
  }
  validatePassword(newPassword);
  run('UPDATE app_users SET password_hash = ?, must_change_pw = 0 WHERE id = ?', [hashPassword(newPassword), userId]);
  logAction({ actor: row.username, action: 'password.change', entity_type: 'app_user', entity_id: userId, entity_label: row.username });
}

function validatePassword(password) {
  const pw = String(password || '');
  if (pw.length < 8) {
    throw Object.assign(new Error('Password must be at least 8 characters long'), { status: 400 });
  }
}

function listAccounts() {
  return all('SELECT * FROM app_users ORDER BY username').map(publicUser);
}

function createAccount({ username, password, full_name, email, role }, actor) {
  const name = String(username || '').trim();
  if (!name) throw Object.assign(new Error('Username is required'), { status: 400 });
  if (!ROLE_RANK[role]) throw Object.assign(new Error('Role must be viewer, editor or admin'), { status: 400 });
  if (get('SELECT id FROM app_users WHERE username = ? COLLATE NOCASE', [name])) {
    throw Object.assign(new Error('That username already exists'), { status: 409 });
  }
  validatePassword(password);
  const info = run(
    `INSERT INTO app_users (username, password_hash, full_name, email, role, active, must_change_pw)
     VALUES (?, ?, ?, ?, ?, 1, 1)`,
    [name, hashPassword(password), full_name || null, email || null, role]
  );
  const id = Number(info.lastInsertRowid);
  logAction({ actor, action: 'account.create', entity_type: 'app_user', entity_id: id, entity_label: name, details: { role } });
  return publicUser(get('SELECT * FROM app_users WHERE id = ?', [id]));
}

function updateAccount(id, { full_name, email, role, active, password }, actor) {
  const row = get('SELECT * FROM app_users WHERE id = ?', [id]);
  if (!row) throw Object.assign(new Error('Account not found'), { status: 404 });

  if (role !== undefined && !ROLE_RANK[role]) {
    throw Object.assign(new Error('Role must be viewer, editor or admin'), { status: 400 });
  }

  // Never allow the last enabled admin to be demoted or disabled - that would
  // lock everybody out of the portal.
  const losingAdmin = (role !== undefined && role !== 'admin') || active === false || active === 0;
  if (row.role === 'admin' && row.active && losingAdmin) {
    const others = get(
      "SELECT COUNT(*) AS n FROM app_users WHERE role = 'admin' AND active = 1 AND id <> ?",
      [id]
    ).n;
    if (others === 0) {
      throw Object.assign(new Error('This is the last active administrator - it cannot be demoted or disabled.'), { status: 400 });
    }
  }

  run(
    `UPDATE app_users
        SET full_name = COALESCE(?, full_name),
            email     = COALESCE(?, email),
            role      = COALESCE(?, role),
            active    = COALESCE(?, active)
      WHERE id = ?`,
    [
      full_name ?? null,
      email ?? null,
      role ?? null,
      active === undefined ? null : (active ? 1 : 0),
      id,
    ]
  );

  if (password) {
    validatePassword(password);
    run('UPDATE app_users SET password_hash = ?, must_change_pw = 1 WHERE id = ?', [hashPassword(password), id]);
  }

  logAction({ actor, action: 'account.update', entity_type: 'app_user', entity_id: id, entity_label: row.username, details: { role, active, passwordReset: !!password } });
  return publicUser(get('SELECT * FROM app_users WHERE id = ?', [id]));
}

function deleteAccount(id, actor) {
  const row = get('SELECT * FROM app_users WHERE id = ?', [id]);
  if (!row) throw Object.assign(new Error('Account not found'), { status: 404 });
  if (row.role === 'admin' && row.active) {
    const others = get("SELECT COUNT(*) AS n FROM app_users WHERE role = 'admin' AND active = 1 AND id <> ?", [id]).n;
    if (others === 0) {
      throw Object.assign(new Error('This is the last active administrator - it cannot be deleted.'), { status: 400 });
    }
  }
  run('DELETE FROM app_users WHERE id = ?', [id]);
  logAction({ actor, action: 'account.delete', entity_type: 'app_user', entity_id: id, entity_label: row.username });
}

module.exports = {
  requireAuth,
  requireRole,
  authenticate,
  changePassword,
  listAccounts,
  createAccount,
  updateAccount,
  deleteAccount,
  publicUser,
  ROLE_RANK,
};
