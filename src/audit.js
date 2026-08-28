'use strict';

const { all, run, get } = require('./db');

/**
 * Append an entry to the audit trail. Auditing must never break the request
 * that triggered it, so failures are logged and swallowed.
 */
function logAction({ actor, action, entity_type, entity_id, entity_label, details }) {
  try {
    run(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, entity_label, details)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actor || 'system',
        action,
        entity_type || null,
        entity_id ?? null,
        entity_label || null,
        details === undefined ? null : JSON.stringify(details),
      ]
    );
  } catch (err) {
    console.error('[audit] failed to record action:', err.message);
  }
}

function listAudit({ entity_type, entity_id, actor, action, q, limit = 100, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (entity_type) { where.push('entity_type = ?'); params.push(entity_type); }
  if (entity_id)   { where.push('entity_id = ?');   params.push(entity_id); }
  if (actor)       { where.push('actor = ?');       params.push(actor); }
  if (action)      { where.push('action LIKE ?');   params.push(`${action}%`); }
  if (q)           { where.push('(entity_label LIKE ? OR details LIKE ? OR action LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = get(`SELECT COUNT(*) AS n FROM audit_log ${clause}`, params).n;
  const rows = all(
    `SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, Number(limit), Number(offset)]
  ).map((r) => ({ ...r, details: r.details ? safeParse(r.details) : null }));

  return { total, rows };
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return text; }
}

/** Build a { field: {from, to} } diff for the audit trail. */
function diffFields(before, after, fields) {
  const changes = {};
  for (const f of fields) {
    if (after[f] === undefined) continue;
    const from = before[f] ?? null;
    const to = after[f] ?? null;
    if (String(from ?? '') !== String(to ?? '')) changes[f] = { from, to };
  }
  return changes;
}

module.exports = { logAction, listAudit, diffFields };
