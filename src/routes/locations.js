'use strict';

const express = require('express');
const { all, get, run } = require('../db');
const { logAction, diffFields } = require('../audit');
const { requireRole } = require('../auth');
const { encrypt } = require('../secrets');
const { asyncRoute, httpError, actorOf, pick, buildUpdate } = require('../helpers');

const router = express.Router();

const EDITABLE = [
  'code', 'name', 'description', 'timezone',
  'ad_domain', 'ad_server', 'ad_user_ou', 'ad_computer_ou', 'ad_username', 'ad_password',
  'sync_enabled', 'active',
];

/** Never send AD bind passwords back to the browser. */
function present(row) {
  if (!row) return null;
  const { ad_password, ...safe } = row;
  return { ...safe, has_ad_credentials: !!ad_password, sync_enabled: !!row.sync_enabled, active: !!row.active };
}

router.get('/', asyncRoute((req, res) => {
  const rows = all(`
    SELECT l.*,
           (SELECT COUNT(*) FROM users u     WHERE u.location_id = l.id) AS user_count,
           (SELECT COUNT(*) FROM assets c WHERE c.location_id = l.id) AS asset_count,
           (SELECT MAX(finished_at) FROM sync_runs s WHERE s.location_id = l.id AND s.status = 'success') AS last_sync
      FROM locations l
     ORDER BY l.active DESC, l.name
  `);
  res.json(rows.map(present));
}));

router.get('/:id', asyncRoute((req, res) => {
  const row = get('SELECT * FROM locations WHERE id = ?', [req.params.id]);
  if (!row) throw httpError(404, 'Location not found');
  res.json(present(row));
}));

router.post('/', requireRole('admin'), asyncRoute((req, res) => {
  const body = pick(req.body, EDITABLE);
  if (!body.code || !body.name) throw httpError(400, 'Both a location code and a name are required');
  if (get('SELECT id FROM locations WHERE code = ? COLLATE NOCASE', [body.code])) {
    throw httpError(409, `A location with the code "${body.code}" already exists`);
  }
  const info = run(
    `INSERT INTO locations (code, name, description, timezone, ad_domain, ad_server,
                            ad_user_ou, ad_computer_ou, ad_username, ad_password, sync_enabled, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      body.code, body.name, body.description ?? null, body.timezone ?? null,
      body.ad_domain ?? null, body.ad_server ?? null, body.ad_user_ou ?? null,
      body.ad_computer_ou ?? null, body.ad_username ?? null, encrypt(body.ad_password),
      body.sync_enabled ? 1 : 0, body.active === false ? 0 : 1,
    ]
  );
  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'location.create', entity_type: 'location', entity_id: id, entity_label: body.name });
  res.status(201).json(present(get('SELECT * FROM locations WHERE id = ?', [id])));
}));

router.put('/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM locations WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Location not found');

  const body = pick(req.body, EDITABLE);
  if (body.code && body.code !== existing.code) {
    if (get('SELECT id FROM locations WHERE code = ? COLLATE NOCASE AND id <> ?', [body.code, existing.id])) {
      throw httpError(409, `A location with the code "${body.code}" already exists`);
    }
  }
  // An empty password field means "leave the stored credential alone";
  // the literal string "-" clears it.
  if (body.ad_password === null) delete body.ad_password;
  else if (body.ad_password === '-') body.ad_password = null;
  else if ('ad_password' in body) body.ad_password = encrypt(body.ad_password);
  if ('sync_enabled' in body) body.sync_enabled = body.sync_enabled ? 1 : 0;
  if ('active' in body) body.active = body.active ? 1 : 0;

  const update = buildUpdate('locations', body, existing.id);
  if (update) run(update.sql, update.params);

  logAction({
    actor: actorOf(req), action: 'location.update', entity_type: 'location',
    entity_id: existing.id, entity_label: body.name || existing.name,
    details: diffFields(existing, body, EDITABLE.filter((f) => f !== 'ad_password')),
  });
  res.json(present(get('SELECT * FROM locations WHERE id = ?', [existing.id])));
}));

router.delete('/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM locations WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Location not found');

  const users = get('SELECT COUNT(*) AS n FROM users WHERE location_id = ?', [existing.id]).n;
  const assets = get('SELECT COUNT(*) AS n FROM assets WHERE location_id = ?', [existing.id]).n;
  if (users || assets) {
    throw httpError(409, `"${existing.name}" still holds ${users} user(s) and ${assets} asset(s). Move or delete them first, or mark the location inactive instead.`);
  }

  run('DELETE FROM locations WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'location.delete', entity_type: 'location', entity_id: existing.id, entity_label: existing.name });
  res.json({ ok: true });
}));

module.exports = router;
