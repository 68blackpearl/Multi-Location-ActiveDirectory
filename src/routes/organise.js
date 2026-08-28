'use strict';

const express = require('express');
const { all, get, run, transaction } = require('../db');
const { logAction } = require('../audit');
const { requireRole } = require('../auth');
const { asyncRoute, httpError, actorOf, pick, buildUpdate } = require('../helpers');

const router = express.Router();

/* ---------------------------------------------------- custom fields ---- */

const FIELD_TYPES = ['text', 'number', 'date', 'select', 'boolean', 'textarea'];

function presentField(row) {
  if (!row) return null;
  return { ...row, options: JSON.parse(row.options || '[]'), active: !!row.active };
}

router.get('/fields', asyncRoute((req, res) => {
  res.json(all(`
    SELECT f.*, (SELECT COUNT(*) FROM asset_custom_values v WHERE v.field_id = f.id) AS filled
      FROM custom_fields f ORDER BY f.sort_order, f.label
  `).map(presentField));
}));

router.post('/fields', requireRole('admin'), asyncRoute((req, res) => {
  const body = pick(req.body, ['key', 'label', 'field_type', 'applies_to', 'help_text', 'sort_order']);
  if (!body.label) throw httpError(400, 'A label is required');

  // A stable key is what values are stored against, so derive it once and
  // never change it - renaming the label later must not orphan the data.
  const key = (body.key || body.label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!key) throw httpError(400, 'That label does not produce a usable key');
  if (get('SELECT id FROM custom_fields WHERE key = ?', [key])) {
    throw httpError(409, `A field with the key "${key}" already exists`);
  }
  if (body.field_type && !FIELD_TYPES.includes(body.field_type)) {
    throw httpError(400, `Field type must be one of: ${FIELD_TYPES.join(', ')}`);
  }

  const options = Array.isArray(req.body.options)
    ? req.body.options.map((o) => String(o).trim()).filter(Boolean)
    : String(req.body.options || '').split('\n').map((o) => o.trim()).filter(Boolean);

  if (body.field_type === 'select' && !options.length) {
    throw httpError(400, 'A drop-down field needs at least one option');
  }

  const info = run(
    `INSERT INTO custom_fields (key, label, field_type, options, applies_to, help_text, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      key, body.label, body.field_type || 'text', JSON.stringify(options),
      body.applies_to || 'asset', body.help_text ?? null, Number(body.sort_order) || 0,
    ]
  );

  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'field.create', entity_type: 'custom_field', entity_id: id, entity_label: body.label });
  res.status(201).json(presentField(get('SELECT * FROM custom_fields WHERE id = ?', [id])));
}));

router.put('/fields/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM custom_fields WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Field not found');

  const body = pick(req.body, ['label', 'help_text', 'sort_order', 'applies_to']);
  if (req.body.options !== undefined) {
    const options = Array.isArray(req.body.options)
      ? req.body.options.map((o) => String(o).trim()).filter(Boolean)
      : String(req.body.options || '').split('\n').map((o) => o.trim()).filter(Boolean);
    body.options = JSON.stringify(options);
  }
  if (req.body.active !== undefined) body.active = req.body.active ? 1 : 0;

  const update = buildUpdate('custom_fields', body, existing.id);
  if (update) run(update.sql.replace(", updated_at = datetime('now')", ''), update.params);

  logAction({ actor: actorOf(req), action: 'field.update', entity_type: 'custom_field', entity_id: existing.id, entity_label: existing.label });
  res.json(presentField(get('SELECT * FROM custom_fields WHERE id = ?', [existing.id])));
}));

router.delete('/fields/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM custom_fields WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Field not found');

  const filled = get('SELECT COUNT(*) AS n FROM asset_custom_values WHERE field_id = ?', [existing.id]).n;
  if (filled && req.query.force !== 'true') {
    throw httpError(409, `"${existing.label}" holds values on ${filled} asset(s). Deleting it discards them - switch it off instead, or repeat with ?force=true.`);
  }

  run('DELETE FROM custom_fields WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'field.delete', entity_type: 'custom_field', entity_id: existing.id, entity_label: existing.label, details: { discarded: filled } });
  res.json({ ok: true });
}));

/* ---------------------------------------------------------- groups ----- */

/**
 * Rule groups are recalculated on read rather than stored, so a machine that
 * changes department moves group without anybody remembering to refresh it.
 */
const RULE_COLUMNS = {
  asset_type: 'c.asset_type', department: 'c.department', location_id: 'c.location_id',
  os: 'c.os', manufacturer: 'c.manufacturer', model: 'c.model', status: 'c.status',
  form_factor: 'c.form_factor',
};

function ruleClause(rule) {
  const parsed = typeof rule === 'string' ? JSON.parse(rule || '{}') : (rule || {});
  const where = [];
  const params = [];
  for (const [key, value] of Object.entries(parsed)) {
    const column = RULE_COLUMNS[key];
    if (!column || value === '' || value === null || value === undefined) continue;
    where.push(`${column} = ?`);
    params.push(value);
  }
  return { clause: where.length ? where.join(' AND ') : null, params };
}

function groupMemberCount(group) {
  if (group.kind === 'rule') {
    const { clause, params } = ruleClause(group.rule);
    if (!clause) return 0;
    return get(`SELECT COUNT(*) AS n FROM assets c WHERE ${clause}`, params).n;
  }
  return get('SELECT COUNT(*) AS n FROM asset_group_members WHERE group_id = ?', [group.id]).n;
}

router.get('/groups', asyncRoute((req, res) => {
  res.json(all('SELECT * FROM asset_groups ORDER BY name').map((g) => ({
    ...g,
    rule: g.rule ? JSON.parse(g.rule) : null,
    member_count: groupMemberCount(g),
  })));
}));

router.get('/groups/:id', asyncRoute((req, res) => {
  const group = get('SELECT * FROM asset_groups WHERE id = ?', [req.params.id]);
  if (!group) throw httpError(404, 'Group not found');

  let members;
  if (group.kind === 'rule') {
    const { clause, params } = ruleClause(group.rule);
    members = clause
      ? all(`
          SELECT c.id, c.name, c.asset_type, c.department, c.os, c.status, l.code AS location_code
            FROM assets c JOIN locations l ON l.id = c.location_id
           WHERE ${clause} ORDER BY c.name`, params)
      : [];
  } else {
    members = all(`
      SELECT c.id, c.name, c.asset_type, c.department, c.os, c.status, l.code AS location_code
        FROM asset_group_members m
        JOIN assets c ON c.id = m.asset_id
        JOIN locations l ON l.id = c.location_id
       WHERE m.group_id = ? ORDER BY c.name`, [group.id]);
  }

  res.json({ ...group, rule: group.rule ? JSON.parse(group.rule) : null, members });
}));

router.post('/groups', requireRole('editor'), asyncRoute((req, res) => {
  const body = pick(req.body, ['name', 'description', 'kind', 'colour']);
  if (!body.name) throw httpError(400, 'A group name is required');
  if (get('SELECT id FROM asset_groups WHERE name = ? COLLATE NOCASE', [body.name])) {
    throw httpError(409, `A group called "${body.name}" already exists`);
  }
  const kind = body.kind === 'rule' ? 'rule' : 'manual';
  const rule = kind === 'rule' ? JSON.stringify(req.body.rule || {}) : null;

  if (kind === 'rule' && !ruleClause(rule).clause) {
    throw httpError(400, 'A rule group needs at least one condition');
  }

  const info = run(
    'INSERT INTO asset_groups (name, description, kind, rule, colour, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    [body.name, body.description ?? null, kind, rule, body.colour ?? null, actorOf(req)]
  );
  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'group.create', entity_type: 'asset_group', entity_id: id, entity_label: body.name, details: { kind } });
  res.status(201).json(get('SELECT * FROM asset_groups WHERE id = ?', [id]));
}));

router.put('/groups/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM asset_groups WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Group not found');

  const body = pick(req.body, ['name', 'description', 'colour']);
  if (req.body.rule !== undefined && existing.kind === 'rule') {
    body.rule = JSON.stringify(req.body.rule || {});
    if (!ruleClause(body.rule).clause) throw httpError(400, 'A rule group needs at least one condition');
  }

  const update = buildUpdate('asset_groups', body, existing.id);
  if (update) run(update.sql.replace(", updated_at = datetime('now')", ''), update.params);

  logAction({ actor: actorOf(req), action: 'group.update', entity_type: 'asset_group', entity_id: existing.id, entity_label: body.name || existing.name });
  res.json(get('SELECT * FROM asset_groups WHERE id = ?', [existing.id]));
}));

router.delete('/groups/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM asset_groups WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Group not found');
  run('DELETE FROM asset_groups WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'group.delete', entity_type: 'asset_group', entity_id: existing.id, entity_label: existing.name });
  res.json({ ok: true });
}));

/** Add or remove assets on a manual group. */
router.post('/groups/:id/members', requireRole('editor'), asyncRoute((req, res) => {
  const group = get('SELECT * FROM asset_groups WHERE id = ?', [req.params.id]);
  if (!group) throw httpError(404, 'Group not found');
  if (group.kind === 'rule') {
    throw httpError(400, `"${group.name}" fills itself from a rule - membership cannot be edited by hand.`);
  }

  const add = normaliseIds(req.body.add);
  const remove = normaliseIds(req.body.remove);

  transaction(() => {
    for (const assetId of add) {
      if (!get('SELECT id FROM assets WHERE id = ?', [assetId])) continue;
      run(
        `INSERT INTO asset_group_members (group_id, asset_id, added_by) VALUES (?, ?, ?)
         ON CONFLICT(group_id, asset_id) DO NOTHING`,
        [group.id, assetId, actorOf(req)]
      );
    }
    for (const assetId of remove) {
      run('DELETE FROM asset_group_members WHERE group_id = ? AND asset_id = ?', [group.id, assetId]);
    }
  });

  logAction({
    actor: actorOf(req), action: 'group.members', entity_type: 'asset_group', entity_id: group.id,
    entity_label: group.name, details: { added: add.length, removed: remove.length },
  });
  res.json({ ok: true, members: groupMemberCount(group) });
}));

function normaliseIds(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(list.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
}

module.exports = router;
module.exports.FIELD_TYPES = FIELD_TYPES;
module.exports.RULE_COLUMNS = RULE_COLUMNS;
