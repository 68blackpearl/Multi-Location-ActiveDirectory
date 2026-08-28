'use strict';

const express = require('express');
const { all, get, run } = require('../db');
const { logAction, diffFields } = require('../audit');
const { requireRole } = require('../auth');
const {
  asyncRoute, httpError, actorOf, pick, parsePaging, parseSort,
  buildUpdate, parseLocked, toCsv, assertEnum,
} = require('../helpers');

const router = express.Router();

const EDITABLE = [
  'location_id', 'username', 'employee_id', 'upn', 'display_name', 'first_name', 'last_name',
  'email', 'title', 'department', 'office', 'phone', 'manager', 'status', 'notes',
];

const STATUSES = ['active', 'disabled', 'left'];

const SORTABLE = ['display_name', 'username', 'department', 'title', 'status', 'location_name', 'active_assets', 'updated_at'];

const BASE_SELECT = `
  SELECT u.*,
         l.name AS location_name,
         l.code AS location_code,
         (SELECT COUNT(*) FROM assignments a WHERE a.user_id = u.id AND a.end_date IS NULL) AS active_assets,
         (SELECT COUNT(*) FROM assignments a WHERE a.user_id = u.id) AS total_assignments,
         (SELECT GROUP_CONCAT(c.name, ', ')
            FROM assignments a JOIN assets c ON c.id = a.asset_id
           WHERE a.user_id = u.id AND a.end_date IS NULL) AS current_assets
    FROM users u
    JOIN locations l ON l.id = u.location_id
`;

/** Build the WHERE clause shared by the list and export endpoints. */
function buildFilters(query) {
  const where = [];
  const params = [];

  if (query.q) {
    const term = `%${query.q}%`;
    where.push(`(u.display_name LIKE ? OR u.username LIKE ? OR u.email LIKE ?
                 OR u.employee_id LIKE ? OR u.first_name LIKE ? OR u.last_name LIKE ?
                 OR u.title LIKE ? OR u.upn LIKE ?)`);
    params.push(term, term, term, term, term, term, term, term);
  }
  if (query.location_id) { where.push('u.location_id = ?'); params.push(query.location_id); }
  if (query.department)  { where.push('u.department = ?');  params.push(query.department); }
  if (query.status)      { where.push('u.status = ?');      params.push(query.status); }
  if (query.source)      { where.push('u.source = ?');      params.push(query.source); }
  if (query.title)       { where.push('u.title = ?');       params.push(query.title); }

  if (query.assigned === 'yes') {
    where.push('EXISTS (SELECT 1 FROM assignments a WHERE a.user_id = u.id AND a.end_date IS NULL)');
  } else if (query.assigned === 'no') {
    where.push('NOT EXISTS (SELECT 1 FROM assignments a WHERE a.user_id = u.id AND a.end_date IS NULL)');
  }

  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

router.get('/', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const { limit, page, offset } = parsePaging(req.query);
  const { column, direction } = parseSort(req.query, SORTABLE, 'display_name');

  const total = get(`SELECT COUNT(*) AS n FROM users u JOIN locations l ON l.id = u.location_id ${clause}`, params).n;
  const rows = all(
    `${BASE_SELECT} ${clause} ORDER BY ${column} ${direction}, u.username ASC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({ total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), rows });
}));

router.get('/export', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const rows = all(`${BASE_SELECT} ${clause} ORDER BY u.display_name`, params);
  const csv = toCsv(rows, [
    { key: 'username', label: 'Username' },
    { key: 'display_name', label: 'Full Name' },
    { key: 'employee_id', label: 'Employee ID' },
    { key: 'email', label: 'Email' },
    { key: 'title', label: 'Job Title' },
    { key: 'department', label: 'Department' },
    { key: 'location_name', label: 'Location' },
    { key: 'office', label: 'Office' },
    { key: 'phone', label: 'Phone' },
    { key: 'manager', label: 'Manager' },
    { key: 'status', label: 'Status' },
    { key: 'source', label: 'Source' },
    { key: 'current_assets', label: 'Current Assets' },
    { key: 'total_assignments', label: 'Total Assignments' },
    { key: 'last_synced_at', label: 'Last Synced' },
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="users.csv"');
  res.send('﻿' + csv);
}));

/** Distinct values used to populate the filter drop-downs. */
router.get('/facets', asyncRoute((req, res) => {
  res.json({
    departments: all("SELECT DISTINCT department AS value FROM users WHERE department IS NOT NULL AND department <> '' ORDER BY department").map((r) => r.value),
    titles: all("SELECT DISTINCT title AS value FROM users WHERE title IS NOT NULL AND title <> '' ORDER BY title").map((r) => r.value),
    statuses: STATUSES,
  });
}));

router.get('/:id', asyncRoute((req, res) => {
  const row = get(`${BASE_SELECT} WHERE u.id = ?`, [req.params.id]);
  if (!row) throw httpError(404, 'User not found');

  const assignments = all(`
    SELECT a.*,
           c.name AS asset_name, c.asset_type, c.serial_number, c.asset_tag, c.model, c.os,
           c.status AS asset_status,
           cl.name AS asset_location,
           CASE WHEN a.end_date IS NULL THEN 1 ELSE 0 END AS is_active,
           CAST(julianday(COALESCE(a.end_date, date('now'))) - julianday(a.start_date) AS INTEGER) AS days_held
      FROM assignments a
      JOIN assets c     ON c.id = a.asset_id
      JOIN locations cl ON cl.id = c.location_id
     WHERE a.user_id = ?
     ORDER BY (a.end_date IS NULL) DESC, a.start_date DESC, a.id DESC
  `, [row.id]);

  res.json({ ...row, locked_fields: parseLocked(row.locked_fields), assignments });
}));

router.post('/', requireRole('editor'), asyncRoute((req, res) => {
  const body = pick(req.body, EDITABLE);
  if (!body.username) throw httpError(400, 'A username (sAMAccountName) is required');
  if (!body.location_id) throw httpError(400, 'A location is required');
  assertEnum(body.status, STATUSES, 'Status');

  if (!get('SELECT id FROM locations WHERE id = ?', [body.location_id])) {
    throw httpError(400, 'That location does not exist');
  }
  if (get('SELECT id FROM users WHERE location_id = ? AND username = ? COLLATE NOCASE', [body.location_id, body.username])) {
    throw httpError(409, `A user named "${body.username}" already exists at that location`);
  }

  if (!body.display_name) {
    body.display_name = [body.first_name, body.last_name].filter(Boolean).join(' ') || body.username;
  }

  const columns = Object.keys(body);
  const info = run(
    `INSERT INTO users (${columns.join(', ')}, source, status)
     VALUES (${columns.map(() => '?').join(', ')}, 'manual', ?)`,
    [...columns.map((c) => body[c]), body.status || 'active']
  );

  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'user.create', entity_type: 'user', entity_id: id, entity_label: body.display_name, details: body });
  res.status(201).json(get(`${BASE_SELECT} WHERE u.id = ?`, [id]));
}));

router.put('/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'User not found');

  const body = pick(req.body, EDITABLE);
  assertEnum(body.status, STATUSES, 'Status');

  if (body.location_id && Number(body.location_id) !== existing.location_id) {
    if (!get('SELECT id FROM locations WHERE id = ?', [body.location_id])) {
      throw httpError(400, 'That location does not exist');
    }
  }
  const targetLocation = body.location_id ?? existing.location_id;
  const targetUsername = body.username ?? existing.username;
  if (get('SELECT id FROM users WHERE location_id = ? AND username = ? COLLATE NOCASE AND id <> ?',
          [targetLocation, targetUsername, existing.id])) {
    throw httpError(409, `A user named "${targetUsername}" already exists at that location`);
  }

  const changes = diffFields(existing, body, EDITABLE);

  // Fields a person edits by hand are pinned so the next AD sync cannot
  // silently overwrite them.
  const locked = new Set(parseLocked(existing.locked_fields));
  if (existing.source === 'ad') {
    for (const field of Object.keys(changes)) locked.add(field);
  }
  body.locked_fields = JSON.stringify([...locked]);

  const update = buildUpdate('users', body, existing.id);
  if (update) run(update.sql, update.params);

  logAction({ actor: actorOf(req), action: 'user.update', entity_type: 'user', entity_id: existing.id, entity_label: body.display_name || existing.display_name, details: changes });
  res.json(get(`${BASE_SELECT} WHERE u.id = ?`, [existing.id]));
}));

/** Release every field back to AD control on the next sync. */
router.post('/:id/unlock-fields', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'User not found');
  run("UPDATE users SET locked_fields = '[]', updated_at = datetime('now') WHERE id = ?", [existing.id]);
  logAction({ actor: actorOf(req), action: 'user.unlock_fields', entity_type: 'user', entity_id: existing.id, entity_label: existing.display_name });
  res.json({ ok: true });
}));

router.delete('/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'User not found');

  const open = get('SELECT COUNT(*) AS n FROM assignments WHERE user_id = ? AND end_date IS NULL', [existing.id]).n;
  if (open) {
    throw httpError(409, `${existing.display_name || existing.username} still has ${open} asset(s) assigned. Release them first.`);
  }

  const history = get('SELECT COUNT(*) AS n FROM assignments WHERE user_id = ?', [existing.id]).n;
  if (history && req.query.force !== 'true') {
    throw httpError(409, `${existing.display_name || existing.username} has ${history} historical assignment record(s). Deleting the user would erase that history - mark the user as "left" instead, or repeat with ?force=true.`);
  }

  run('DELETE FROM assignments WHERE user_id = ?', [existing.id]);
  run('DELETE FROM users WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'user.delete', entity_type: 'user', entity_id: existing.id, entity_label: existing.display_name || existing.username, details: { forced: req.query.force === 'true', history } });
  res.json({ ok: true });
}));

module.exports = router;
