'use strict';

const express = require('express');
const { all, get, run } = require('../db');
const { logAction, diffFields } = require('../audit');
const { requireRole } = require('../auth');
const {
  asyncRoute, httpError, actorOf, pick, parsePaging, parseSort,
  buildUpdate, parseLocked, toCsv, assertEnum, assertDate,
} = require('../helpers');

const router = express.Router();

const EDITABLE = [
  'location_id', 'name', 'asset_type', 'form_factor', 'dns_name', 'fqdn', 'domain',
  'description', 'department', 'room', 'os', 'os_version', 'manufacturer', 'model',
  'serial_number', 'asset_tag', 'ip_address', 'mac_address', 'purchase_date',
  'warranty_expiry', 'status', 'notes',
];

const STATUSES = ['active', 'spare', 'in_repair', 'retired', 'lost'];

const ASSET_TYPES = [
  'windows', 'server', 'linux', 'mac', 'vm', 'printer', 'switch', 'router',
  'firewall', 'nas', 'ups', 'access_point', 'ip_phone', 'camera', 'mobile',
  'monitor', 'other', 'unknown',
];

const FORM_FACTORS = ['desktop', 'laptop', 'workstation', 'server', 'tablet', 'all_in_one', 'thin_client', 'other'];

// Types that are computers a person is issued, as opposed to infrastructure.
const ENDPOINT_TYPES = ['windows', 'linux', 'mac', 'vm', 'mobile'];

const RELATION_TYPES = [
  'runs_on', 'hosts', 'connected_to', 'depends_on', 'backs_up', 'replaces', 'part_of',
];

const SORTABLE = [
  'name', 'asset_type', 'department', 'status', 'form_factor', 'model', 'os',
  'location_name', 'assigned_to', 'updated_at', 'warranty_expiry',
  'last_scanned_at', 'memory_bytes', 'disk_free_bytes', 'software_count', 'ip_address',
];

const BASE_SELECT = `
  SELECT c.*,
         l.name AS location_name,
         l.code AS location_code,
         a.id            AS assignment_id,
         a.start_date    AS assigned_since,
         a.assignment_type,
         u.id            AS assigned_user_id,
         u.display_name  AS assigned_to,
         u.username      AS assigned_username,
         u.department    AS assigned_department,
         u.email         AS assigned_email,
         (SELECT COUNT(*) FROM assignments h WHERE h.asset_id = c.id) AS assignment_count,
         CASE WHEN c.disk_total_bytes > 0
              THEN CAST(((c.disk_total_bytes - c.disk_free_bytes) * 100.0) / c.disk_total_bytes AS INTEGER)
              ELSE NULL END AS disk_used_percent
    FROM assets c
    JOIN locations l ON l.id = c.location_id
    LEFT JOIN assignments a ON a.asset_id = c.id AND a.end_date IS NULL
    LEFT JOIN users u ON u.id = a.user_id
`;

const COUNT_FROM = `
  FROM assets c
  JOIN locations l ON l.id = c.location_id
  LEFT JOIN assignments a ON a.asset_id = c.id AND a.end_date IS NULL
  LEFT JOIN users u ON u.id = a.user_id
`;

function buildFilters(query) {
  const where = [];
  const params = [];

  if (query.q) {
    const term = `%${query.q}%`;
    where.push(`(c.name LIKE ? OR c.dns_name LIKE ? OR c.fqdn LIKE ? OR c.serial_number LIKE ?
                 OR c.asset_tag LIKE ? OR c.model LIKE ? OR c.ip_address LIKE ? OR c.mac_address LIKE ?
                 OR c.description LIKE ? OR c.snmp_sysname LIKE ? OR c.snmp_descr LIKE ?
                 OR u.display_name LIKE ? OR u.username LIKE ?)`);
    for (let i = 0; i < 13; i += 1) params.push(term);
  }
  if (query.location_id) { where.push('c.location_id = ?'); params.push(query.location_id); }
  if (query.department)  { where.push('c.department = ?');  params.push(query.department); }
  if (query.status)      { where.push('c.status = ?');      params.push(query.status); }
  if (query.asset_type)  { where.push('c.asset_type = ?');  params.push(query.asset_type); }
  if (query.form_factor) { where.push('c.form_factor = ?'); params.push(query.form_factor); }
  if (query.os)          { where.push('c.os = ?');          params.push(query.os); }
  if (query.source)      { where.push('c.source = ?');      params.push(query.source); }
  if (query.manufacturer){ where.push('c.manufacturer = ?'); params.push(query.manufacturer); }
  if (query.user_id)     { where.push('a.user_id = ?');     params.push(query.user_id); }
  if (query.scan_status) { where.push('c.scan_status = ?'); params.push(query.scan_status); }

  if (query.category === 'endpoints') {
    where.push(`c.asset_type IN (${ENDPOINT_TYPES.map(() => '?').join(',')})`);
    params.push(...ENDPOINT_TYPES);
  } else if (query.category === 'network') {
    where.push("c.asset_type IN ('switch','router','firewall','access_point','printer','nas','ups','camera','ip_phone')");
  }

  if (query.assigned === 'yes')     where.push('a.id IS NOT NULL');
  else if (query.assigned === 'no') where.push('a.id IS NULL');

  if (query.warranty === 'expired')  where.push("c.warranty_expiry IS NOT NULL AND c.warranty_expiry < date('now')");
  if (query.warranty === 'expiring') where.push("c.warranty_expiry IS NOT NULL AND c.warranty_expiry BETWEEN date('now') AND date('now','+90 day')");

  if (query.scanned === 'never')  where.push("c.scan_status = 'never'");
  if (query.scanned === 'stale')  where.push("(c.last_scanned_at IS NULL OR c.last_scanned_at < datetime('now','-30 day'))");
  if (query.scanned === 'failed') where.push("c.scan_status = 'failed'");

  if (query.disk === 'low') where.push('c.disk_total_bytes > 0 AND (c.disk_free_bytes * 100.0) / c.disk_total_bytes < 10');
  if (query.memory_below) { where.push('c.memory_bytes IS NOT NULL AND c.memory_bytes < ?'); params.push(Number(query.memory_below)); }

  // Assets running (or not running) a given software title.
  if (query.software) {
    where.push('EXISTS (SELECT 1 FROM asset_software s WHERE s.asset_id = c.id AND s.name = ?)');
    params.push(query.software);
  }
  if (query.without_software) {
    where.push('NOT EXISTS (SELECT 1 FROM asset_software s WHERE s.asset_id = c.id AND s.name LIKE ?)');
    params.push(`%${query.without_software}%`);
  }

  if (query.group_id) {
    where.push('EXISTS (SELECT 1 FROM asset_group_members m WHERE m.asset_id = c.id AND m.group_id = ?)');
    params.push(query.group_id);
  }
  if (query.agent === 'yes') where.push('EXISTS (SELECT 1 FROM agents ag WHERE ag.asset_id = c.id)');
  if (query.agent === 'no')  where.push('NOT EXISTS (SELECT 1 FROM agents ag WHERE ag.asset_id = c.id)');

  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/* ------------------------------------------------------------- list --- */

router.get('/', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const { limit, page, offset } = parsePaging(req.query);
  const { column, direction } = parseSort(req.query, SORTABLE, 'name');

  const total = get(`SELECT COUNT(*) AS n ${COUNT_FROM} ${clause}`, params).n;
  const rows = all(
    `${BASE_SELECT} ${clause} ORDER BY ${column} ${direction}, c.name ASC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({ total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), rows });
}));

router.get('/export', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const rows = all(`${BASE_SELECT} ${clause} ORDER BY c.name`, params);
  const csv = toCsv(rows, [
    { key: 'name', label: 'Asset Name' },
    { key: 'asset_type', label: 'Type' },
    { key: 'location_name', label: 'Location' },
    { key: 'department', label: 'Department' },
    { key: 'assigned_to', label: 'Assigned To' },
    { key: 'assigned_since', label: 'Assigned Since' },
    { key: 'status', label: 'Status' },
    { key: 'manufacturer', label: 'Manufacturer' },
    { key: 'model', label: 'Model' },
    { key: 'serial_number', label: 'Serial Number' },
    { key: 'asset_tag', label: 'Asset Tag' },
    { key: 'os', label: 'Operating System' },
    { key: 'os_version', label: 'OS Version' },
    { key: 'cpu_name', label: 'CPU' },
    { key: 'cpu_cores', label: 'Cores' },
    { key: 'memory_bytes', label: 'RAM (bytes)' },
    { key: 'disk_total_bytes', label: 'Disk Total (bytes)' },
    { key: 'disk_free_bytes', label: 'Disk Free (bytes)' },
    { key: 'ip_address', label: 'IP Address' },
    { key: 'mac_address', label: 'MAC Address' },
    { key: 'mac_vendor', label: 'MAC Vendor' },
    { key: 'software_count', label: 'Software Titles' },
    { key: 'warranty_expiry', label: 'Warranty Expiry' },
    { key: 'last_scanned_at', label: 'Last Scanned' },
    { key: 'scan_status', label: 'Scan Status' },
    { key: 'source', label: 'Source' },
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="assets.csv"');
  res.send('﻿' + csv);
}));

router.get('/facets', asyncRoute((req, res) => {
  const distinct = (column, table = 'assets') =>
    all(`SELECT DISTINCT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND ${column} <> '' ORDER BY ${column}`)
      .map((r) => r.value);

  res.json({
    departments: distinct('department'),
    operatingSystems: distinct('os'),
    models: distinct('model'),
    manufacturers: distinct('manufacturer'),
    statuses: STATUSES,
    assetTypes: ASSET_TYPES,
    formFactors: FORM_FACTORS,
    typeCounts: all(`
      SELECT asset_type, COUNT(*) AS n FROM assets GROUP BY asset_type ORDER BY n DESC
    `),
  });
}));

/* ----------------------------------------------------------- detail --- */

router.get('/:id', asyncRoute((req, res) => {
  const row = get(`${BASE_SELECT} WHERE c.id = ?`, [req.params.id]);
  if (!row) throw httpError(404, 'Asset not found');

  const history = all(`
    SELECT a.*,
           u.display_name, u.username, u.email, u.department AS user_department,
           u.title AS user_title, u.status AS user_status,
           ul.name AS user_location,
           CASE WHEN a.end_date IS NULL THEN 1 ELSE 0 END AS is_active,
           CAST(julianday(COALESCE(a.end_date, date('now'))) - julianday(a.start_date) AS INTEGER) AS days_held
      FROM assignments a
      JOIN users u      ON u.id = a.user_id
      JOIN locations ul ON ul.id = u.location_id
     WHERE a.asset_id = ?
     ORDER BY (a.end_date IS NULL) DESC, a.start_date DESC, a.id DESC
  `, [row.id]);

  const child = (table, order = 'id') => all(`SELECT * FROM ${table} WHERE asset_id = ? ORDER BY ${order}`, [row.id]);

  res.json({
    ...row,
    locked_fields: parseLocked(row.locked_fields),
    history,
    disks: child('asset_disks', 'drive, id'),
    memory: child('asset_memory', 'slot, id'),
    processors: child('asset_processors'),
    network: child('asset_network', 'name, id'),
    video: child('asset_video'),
    monitors: child('asset_monitors'),
    software: all('SELECT * FROM asset_software WHERE asset_id = ? ORDER BY name COLLATE NOCASE', [row.id]),
    updates: all("SELECT * FROM asset_updates WHERE asset_id = ? ORDER BY COALESCE(installed_on,'') DESC, hotfix_id", [row.id]),
    services: all('SELECT * FROM asset_services WHERE asset_id = ? ORDER BY display_name COLLATE NOCASE', [row.id]),
    shares: child('asset_shares', 'name'),
    local_users: child('asset_local_users', 'name'),
    supplies: child('asset_supplies'),
    ports: child('asset_ports', 'port'),

    startup: child('asset_startup', 'name'),
    devices: child('asset_devices', 'device_class, name'),
    printers: child('asset_printers', 'name'),
    volumes: child('asset_volumes', 'drive'),
    security: child('asset_security', 'kind, product'),
    events: all('SELECT * FROM asset_events WHERE asset_id = ? ORDER BY logged_at DESC, id DESC', [row.id]),
    environment: child('asset_environment', 'scope, name'),

    custom_fields: all(`
      SELECT f.id, f.key, f.label, f.field_type, f.options, f.help_text, f.sort_order,
             v.value, v.updated_at, v.updated_by
        FROM custom_fields f
        LEFT JOIN asset_custom_values v ON v.field_id = f.id AND v.asset_id = ?
       WHERE f.active = 1 AND f.applies_to IN ('asset', 'both')
       ORDER BY f.sort_order, f.label`, [row.id]),

    groups: all(`
      SELECT g.id, g.name, g.colour, g.kind
        FROM asset_group_members m JOIN asset_groups g ON g.id = m.group_id
       WHERE m.asset_id = ? ORDER BY g.name`, [row.id]),

    relations: all(`
      SELECT r.id, r.relation, r.notes, 'child' AS direction,
             a.id AS other_id, a.name AS other_name, a.asset_type AS other_type
        FROM asset_relations r JOIN assets a ON a.id = r.child_id
       WHERE r.parent_id = ?
      UNION ALL
      SELECT r.id, r.relation, r.notes, 'parent' AS direction,
             a.id AS other_id, a.name AS other_name, a.asset_type AS other_type
        FROM asset_relations r JOIN assets a ON a.id = r.parent_id
       WHERE r.child_id = ?
       ORDER BY other_name`, [row.id, row.id]),

    agent: get('SELECT id, version, last_checkin, status, interval_minutes FROM agents WHERE asset_id = ?', [row.id]),

    scan_log: all(`
      SELECT sl.*, sr.target_name FROM scan_log sl
        LEFT JOIN scan_runs sr ON sr.id = sl.run_id
       WHERE sl.asset_id = ? ORDER BY sl.id DESC LIMIT 20`, [row.id]),

    deployments: all(`
      SELECT dt.*, d.action, d.package_name, d.software_name, d.requested_by, d.started_at AS job_started
        FROM deployment_targets dt JOIN deployments d ON d.id = dt.deployment_id
       WHERE dt.asset_id = ? ORDER BY dt.id DESC LIMIT 20`, [row.id]),
  });
}));

/* ------------------------------------------------- custom field values -- */

router.put('/:id/custom-fields', requireRole('editor'), asyncRoute((req, res) => {
  const asset = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!asset) throw httpError(404, 'Asset not found');

  const values = req.body.values || {};
  const changed = {};

  for (const [key, raw] of Object.entries(values)) {
    const field = get('SELECT * FROM custom_fields WHERE key = ? AND active = 1', [key]);
    if (!field) continue;

    const value = raw === null || raw === undefined || String(raw).trim() === '' ? null : String(raw).trim();
    if (value !== null && field.field_type === 'number' && Number.isNaN(Number(value))) {
      throw httpError(400, `"${field.label}" must be a number`);
    }
    if (value !== null && field.field_type === 'date') assertDate(value, field.label);
    if (value !== null && field.field_type === 'select') {
      const allowed = JSON.parse(field.options || '[]');
      if (allowed.length && !allowed.includes(value)) {
        throw httpError(400, `"${field.label}" must be one of: ${allowed.join(', ')}`);
      }
    }

    if (value === null) {
      run('DELETE FROM asset_custom_values WHERE asset_id = ? AND field_id = ?', [asset.id, field.id]);
    } else {
      run(
        `INSERT INTO asset_custom_values (asset_id, field_id, value, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(asset_id, field_id) DO UPDATE
           SET value = excluded.value, updated_at = datetime('now'), updated_by = excluded.updated_by`,
        [asset.id, field.id, value, actorOf(req)]
      );
    }
    changed[field.label] = value;
  }

  logAction({
    actor: actorOf(req), action: 'asset.custom_fields', entity_type: 'asset',
    entity_id: asset.id, entity_label: asset.name, details: changed,
  });
  res.json({ ok: true, changed });
}));

/* ------------------------------------------------------------ relations -- */

router.post('/:id/relations', requireRole('editor'), asyncRoute((req, res) => {
  const asset = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!asset) throw httpError(404, 'Asset not found');

  const otherId = Number(req.body.other_id);
  const other = get('SELECT * FROM assets WHERE id = ?', [otherId]);
  if (!other) throw httpError(404, 'The other asset does not exist');
  if (other.id === asset.id) throw httpError(400, 'An asset cannot be related to itself');

  const relation = String(req.body.relation || 'connected_to');
  if (!RELATION_TYPES.includes(relation)) {
    throw httpError(400, `Relation must be one of: ${RELATION_TYPES.join(', ')}`);
  }

  // "direction" says whether the asset being edited is the parent.
  const parentId = req.body.direction === 'parent' ? other.id : asset.id;
  const childId = req.body.direction === 'parent' ? asset.id : other.id;

  if (get('SELECT id FROM asset_relations WHERE parent_id = ? AND child_id = ? AND relation = ?',
          [parentId, childId, relation])) {
    throw httpError(409, 'That relationship already exists');
  }

  const info = run(
    `INSERT INTO asset_relations (parent_id, child_id, relation, notes, created_by)
     VALUES (?, ?, ?, ?, ?)`,
    [parentId, childId, relation, req.body.notes ?? null, actorOf(req)]
  );

  logAction({
    actor: actorOf(req), action: 'asset.relation_add', entity_type: 'asset', entity_id: asset.id,
    entity_label: asset.name, details: { relation, other: other.name },
  });
  res.status(201).json({ ok: true, id: Number(info.lastInsertRowid) });
}));

router.delete('/:id/relations/:relationId', requireRole('editor'), asyncRoute((req, res) => {
  const row = get('SELECT * FROM asset_relations WHERE id = ?', [req.params.relationId]);
  if (!row) throw httpError(404, 'Relationship not found');
  run('DELETE FROM asset_relations WHERE id = ?', [row.id]);
  logAction({ actor: actorOf(req), action: 'asset.relation_remove', entity_type: 'asset', entity_id: Number(req.params.id) });
  res.json({ ok: true });
}));

/* ----------------------------------------------------------- writes --- */

router.post('/', requireRole('editor'), asyncRoute((req, res) => {
  const body = pick(req.body, EDITABLE);
  if (!body.name) throw httpError(400, 'An asset name is required');
  if (!body.location_id) throw httpError(400, 'A location is required');
  assertEnum(body.status, STATUSES, 'Status');
  assertEnum(body.asset_type, ASSET_TYPES, 'Asset type');
  assertEnum(body.form_factor, FORM_FACTORS, 'Form factor');
  body.purchase_date = assertDate(body.purchase_date, 'Purchase date');
  body.warranty_expiry = assertDate(body.warranty_expiry, 'Warranty expiry');

  if (!get('SELECT id FROM locations WHERE id = ?', [body.location_id])) {
    throw httpError(400, 'That location does not exist');
  }
  if (get('SELECT id FROM assets WHERE location_id = ? AND name = ? COLLATE NOCASE', [body.location_id, body.name])) {
    throw httpError(409, `An asset named "${body.name}" already exists at that location`);
  }

  const columns = Object.keys(body);
  const info = run(
    `INSERT INTO assets (${columns.join(', ')}, source, first_seen)
     VALUES (${columns.map(() => '?').join(', ')}, 'manual', datetime('now'))`,
    columns.map((c) => body[c])
  );

  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'asset.create', entity_type: 'asset', entity_id: id, entity_label: body.name, details: body });
  res.status(201).json(get(`${BASE_SELECT} WHERE c.id = ?`, [id]));
}));

router.put('/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Asset not found');

  const body = pick(req.body, EDITABLE);
  assertEnum(body.status, STATUSES, 'Status');
  assertEnum(body.asset_type, ASSET_TYPES, 'Asset type');
  assertEnum(body.form_factor, FORM_FACTORS, 'Form factor');
  if ('purchase_date' in body) body.purchase_date = assertDate(body.purchase_date, 'Purchase date');
  if ('warranty_expiry' in body) body.warranty_expiry = assertDate(body.warranty_expiry, 'Warranty expiry');

  if (body.location_id && !get('SELECT id FROM locations WHERE id = ?', [body.location_id])) {
    throw httpError(400, 'That location does not exist');
  }
  const targetLocation = body.location_id ?? existing.location_id;
  const targetName = body.name ?? existing.name;
  if (get('SELECT id FROM assets WHERE location_id = ? AND name = ? COLLATE NOCASE AND id <> ?',
          [targetLocation, targetName, existing.id])) {
    throw httpError(409, `An asset named "${targetName}" already exists at that location`);
  }

  const changes = diffFields(existing, body, EDITABLE);

  // Hand edits win over both AD sync and the scanner.
  const locked = new Set(parseLocked(existing.locked_fields));
  if (existing.source !== 'manual') {
    for (const field of Object.keys(changes)) locked.add(field);
  }
  body.locked_fields = JSON.stringify([...locked]);

  const update = buildUpdate('assets', body, existing.id);
  if (update) run(update.sql, update.params);

  logAction({ actor: actorOf(req), action: 'asset.update', entity_type: 'asset', entity_id: existing.id, entity_label: targetName, details: changes });
  res.json(get(`${BASE_SELECT} WHERE c.id = ?`, [existing.id]));
}));

router.post('/:id/unlock-fields', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Asset not found');
  run("UPDATE assets SET locked_fields = '[]', updated_at = datetime('now') WHERE id = ?", [existing.id]);
  logAction({ actor: actorOf(req), action: 'asset.unlock_fields', entity_type: 'asset', entity_id: existing.id, entity_label: existing.name });
  res.json({ ok: true });
}));

router.delete('/:id', requireRole('editor'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Asset not found');

  const history = get('SELECT COUNT(*) AS n FROM assignments WHERE asset_id = ?', [existing.id]).n;
  if (history && req.query.force !== 'true') {
    throw httpError(409, `"${existing.name}" has ${history} assignment record(s). Deleting it would erase that history - set the status to "retired" instead, or repeat with ?force=true.`);
  }

  run('DELETE FROM assets WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'asset.delete', entity_type: 'asset', entity_id: existing.id, entity_label: existing.name, details: { forced: req.query.force === 'true', history } });
  res.json({ ok: true });
}));

module.exports = router;
module.exports.ASSET_TYPES = ASSET_TYPES;
module.exports.ENDPOINT_TYPES = ENDPOINT_TYPES;
