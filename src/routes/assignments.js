'use strict';

const express = require('express');
const { all, get, run, transaction } = require('../db');
const { logAction, diffFields } = require('../audit');
const { requireRole } = require('../auth');
const {
  asyncRoute, httpError, actorOf, pick, parsePaging, parseSort,
  buildUpdate, assertDate, assertEnum, toCsv, today,
} = require('../helpers');

const router = express.Router();

const TYPES = ['primary', 'shared', 'temporary', 'loaner'];
const SORTABLE = ['start_date', 'end_date', 'asset_name', 'display_name', 'location_name', 'days_held'];

const BASE_SELECT = `
  SELECT a.*,
         c.name          AS asset_name,
         c.asset_type,
         c.serial_number, c.asset_tag, c.model, c.os, c.form_factor,
         c.department    AS asset_department,
         c.status        AS asset_status,
         u.display_name, u.username, u.email,
         u.department    AS user_department,
         u.title         AS user_title,
         l.name          AS location_name,
         l.code          AS location_code,
         CASE WHEN a.end_date IS NULL THEN 1 ELSE 0 END AS is_active,
         CAST(julianday(COALESCE(a.end_date, date('now'))) - julianday(a.start_date) AS INTEGER) AS days_held
    FROM assignments a
    JOIN assets c    ON c.id = a.asset_id
    JOIN users u     ON u.id = a.user_id
    JOIN locations l ON l.id = c.location_id
`;

const COUNT_FROM = `
  FROM assignments a
  JOIN assets c    ON c.id = a.asset_id
  JOIN users u     ON u.id = a.user_id
  JOIN locations l ON l.id = c.location_id
`;

function buildFilters(query) {
  const where = [];
  const params = [];

  if (query.q) {
    const term = `%${query.q}%`;
    where.push('(c.name LIKE ? OR u.display_name LIKE ? OR u.username LIKE ? OR c.serial_number LIKE ? OR c.asset_tag LIKE ?)');
    params.push(term, term, term, term, term);
  }
  if (query.asset_id)    { where.push('a.asset_id = ?');   params.push(query.asset_id); }
  if (query.user_id)     { where.push('a.user_id = ?');    params.push(query.user_id); }
  if (query.location_id) { where.push('c.location_id = ?'); params.push(query.location_id); }
  if (query.department)  { where.push('(c.department = ? OR u.department = ?)'); params.push(query.department, query.department); }
  if (query.type)        { where.push('a.assignment_type = ?'); params.push(query.type); }
  if (query.asset_type)  { where.push('c.asset_type = ?');  params.push(query.asset_type); }

  if (query.state === 'active')      where.push('a.end_date IS NULL');
  else if (query.state === 'ended')  where.push('a.end_date IS NOT NULL');

  if (query.from) { where.push('(a.end_date IS NULL OR a.end_date >= ?)'); params.push(assertDate(query.from, 'From date')); }
  if (query.to)   { where.push('a.start_date <= ?'); params.push(assertDate(query.to, 'To date')); }

  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/**
 * Refuse date ranges that overlap another assignment of the same asset.
 * A machine can only be in one person's hands at a time.
 */
function assertNoOverlap(assetId, startDate, endDate, ignoreAssignmentId = 0) {
  const clash = get(
    `SELECT a.id, a.start_date, a.end_date, u.display_name, u.username
       FROM assignments a JOIN users u ON u.id = a.user_id
      WHERE a.asset_id = ?
        AND a.id <> ?
        AND (? IS NULL OR a.start_date <= ?)
        AND (a.end_date IS NULL OR a.end_date >= ?)
      LIMIT 1`,
    [assetId, ignoreAssignmentId, endDate, endDate, startDate]
  );
  if (clash) {
    const who = clash.display_name || clash.username;
    const until = clash.end_date ? `until ${clash.end_date}` : '(still open)';
    throw httpError(409, `That date range overlaps an existing assignment to ${who} from ${clash.start_date} ${until}. End that assignment first, or use "Reassign".`);
  }
}

function loadAssignment(id) {
  const row = get(`${BASE_SELECT} WHERE a.id = ?`, [id]);
  if (!row) throw httpError(404, 'Assignment record not found');
  return row;
}

router.get('/', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const { limit, page, offset } = parsePaging(req.query);
  const { column, direction } = parseSort(req.query, SORTABLE, 'start_date');
  const dir = req.query.sort ? direction : 'DESC';

  const total = get(`SELECT COUNT(*) AS n ${COUNT_FROM} ${clause}`, params).n;
  const rows = all(
    `${BASE_SELECT} ${clause} ORDER BY ${column} ${dir}, a.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({ total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), rows });
}));

router.get('/export', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const rows = all(`${BASE_SELECT} ${clause} ORDER BY a.start_date DESC`, params);
  const csv = toCsv(rows, [
    { key: 'asset_name', label: 'Asset' },
    { key: 'asset_type', label: 'Type' },
    { key: 'serial_number', label: 'Serial Number' },
    { key: 'asset_tag', label: 'Asset Tag' },
    { key: 'display_name', label: 'User' },
    { key: 'username', label: 'Username' },
    { key: 'user_department', label: 'Department' },
    { key: 'location_name', label: 'Location' },
    { key: 'assignment_type', label: 'Type' },
    { key: 'start_date', label: 'Start Date' },
    { key: 'end_date', label: 'End Date' },
    { key: 'days_held', label: 'Days Held' },
    { key: 'reason', label: 'Reason' },
    { key: 'release_reason', label: 'Release Reason' },
    { key: 'notes', label: 'Notes' },
    { key: 'created_by', label: 'Recorded By' },
    { key: 'ended_by', label: 'Ended By' },
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="assignment-history.csv"');
  res.send('﻿' + csv);
}));

router.get('/:id', asyncRoute((req, res) => {
  res.json(loadAssignment(req.params.id));
}));

/**
 * Assign an asset to a user. When the machine is already held by somebody
 * else, `replace: true` closes the current assignment the day before the new
 * one starts, keeping the history contiguous.
 */
router.post('/', requireRole('editor'), asyncRoute((req, res) => {
  const body = pick(req.body, ['asset_id', 'user_id', 'start_date', 'end_date', 'assignment_type', 'reason', 'notes']);
  const replace = req.body.replace === true || req.body.replace === 'true';

  if (!body.asset_id) throw httpError(400, 'An asset is required');
  if (!body.user_id) throw httpError(400, 'A user is required');

  const startDate = assertDate(body.start_date, 'Start date') || today();
  const endDate = assertDate(body.end_date, 'End date');
  if (endDate && endDate < startDate) throw httpError(400, 'The end date cannot be earlier than the start date');
  assertEnum(body.assignment_type, TYPES, 'Assignment type');

  const asset = get('SELECT * FROM assets WHERE id = ?', [body.asset_id]);
  if (!asset) throw httpError(404, 'Asset not found');
  const user = get('SELECT * FROM users WHERE id = ?', [body.user_id]);
  if (!user) throw httpError(404, 'User not found');

  const result = transaction(() => {
    const open = get('SELECT * FROM assignments WHERE asset_id = ? AND end_date IS NULL', [asset.id]);
    let handedOverFrom = 0;

    if (open && !replace) {
      const holder = get('SELECT display_name, username FROM users WHERE id = ?', [open.user_id]);
      throw httpError(409, `"${asset.name}" is currently assigned to ${holder.display_name || holder.username}. Use "Reassign" to hand it over, or release it first.`);
    }

    if (open) {
      if (open.user_id === user.id) {
        throw httpError(409, `"${asset.name}" is already assigned to ${user.display_name || user.username}.`);
      }
      if (open.start_date > startDate) {
        throw httpError(400, `The new start date (${startDate}) is before the current assignment began (${open.start_date}).`);
      }
      // Close the outgoing assignment the day before the handover. A handover
      // on the same day the previous one began is clamped to that day, so the
      // two records touch on one date rather than running backwards.
      const closeOn = previousDay(startDate);
      const boundedClose = closeOn < open.start_date ? open.start_date : closeOn;
      handedOverFrom = open.id;
      run(
        `UPDATE assignments
            SET end_date = ?, release_reason = COALESCE(release_reason, ?), ended_by = ?, updated_at = datetime('now')
          WHERE id = ?`,
        [boundedClose, `Reassigned to ${user.display_name || user.username}`, actorOf(req), open.id]
      );
      logAction({
        actor: actorOf(req), action: 'assignment.end', entity_type: 'assignment', entity_id: open.id,
        entity_label: asset.name, details: { end_date: boundedClose, reason: 'reassignment' },
      });
    }

    assertNoOverlap(asset.id, startDate, endDate, handedOverFrom);

    const info = run(
      `INSERT INTO assignments (asset_id, user_id, start_date, end_date, assignment_type, reason, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        asset.id, user.id, startDate, endDate,
        body.assignment_type || 'primary', body.reason ?? null, body.notes ?? null, actorOf(req),
      ]
    );
    return Number(info.lastInsertRowid);
  });

  logAction({
    actor: actorOf(req), action: 'assignment.create', entity_type: 'assignment', entity_id: result,
    entity_label: `${asset.name} -> ${user.display_name || user.username}`,
    details: { asset: asset.name, user: user.username, start_date: startDate, end_date: endDate, replaced: !!replace },
  });

  res.status(201).json(loadAssignment(result));
}));

router.put('/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM assignments WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Assignment record not found');

  const body = pick(req.body, ['user_id', 'start_date', 'end_date', 'assignment_type', 'reason', 'release_reason', 'notes']);
  assertEnum(body.assignment_type, TYPES, 'Assignment type');

  if ('start_date' in body) {
    body.start_date = assertDate(body.start_date, 'Start date');
    if (!body.start_date) throw httpError(400, 'A start date is required');
  }
  if ('end_date' in body) body.end_date = assertDate(body.end_date, 'End date');

  const startDate = body.start_date ?? existing.start_date;
  const endDate = 'end_date' in body ? body.end_date : existing.end_date;
  if (endDate && endDate < startDate) throw httpError(400, 'The end date cannot be earlier than the start date');

  if (body.user_id && !get('SELECT id FROM users WHERE id = ?', [body.user_id])) {
    throw httpError(404, 'User not found');
  }

  assertNoOverlap(existing.asset_id, startDate, endDate, existing.id);

  if (endDate && !existing.end_date) body.ended_by = actorOf(req);

  const update = buildUpdate('assignments', body, existing.id);
  if (update) run(update.sql, update.params);

  const changes = diffFields(existing, body, ['user_id', 'start_date', 'end_date', 'assignment_type', 'reason', 'release_reason', 'notes']);
  const row = loadAssignment(existing.id);
  logAction({
    actor: actorOf(req), action: 'assignment.update', entity_type: 'assignment', entity_id: existing.id,
    entity_label: `${row.asset_name} -> ${row.display_name || row.username}`, details: changes,
  });
  res.json(row);
}));

/** Release an asset: closes the open assignment without deleting history. */
router.post('/:id/end', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM assignments WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Assignment record not found');
  if (existing.end_date) throw httpError(409, 'That assignment has already been closed');

  const endDate = assertDate(req.body.end_date, 'End date') || today();
  if (endDate < existing.start_date) {
    throw httpError(400, `The end date cannot be earlier than the start date (${existing.start_date})`);
  }

  run(
    `UPDATE assignments
        SET end_date = ?, release_reason = ?, ended_by = ?, updated_at = datetime('now')
      WHERE id = ?`,
    [endDate, req.body.release_reason ?? null, actorOf(req), existing.id]
  );

  const row = loadAssignment(existing.id);
  logAction({
    actor: actorOf(req), action: 'assignment.end', entity_type: 'assignment', entity_id: existing.id,
    entity_label: `${row.asset_name} -> ${row.display_name || row.username}`,
    details: { end_date: endDate, release_reason: req.body.release_reason ?? null },
  });
  res.json(row);
}));

/** Delete a mistaken record. History is valuable, so this is admin-only. */
router.delete('/:id', requireRole('admin'), asyncRoute((req, res) => {
  const row = loadAssignment(req.params.id);
  run('DELETE FROM assignments WHERE id = ?', [row.id]);
  logAction({
    actor: actorOf(req), action: 'assignment.delete', entity_type: 'assignment', entity_id: row.id,
    entity_label: `${row.asset_name} -> ${row.display_name || row.username}`,
    details: { start_date: row.start_date, end_date: row.end_date },
  });
  res.json({ ok: true });
}));

function previousDay(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

module.exports = router;
