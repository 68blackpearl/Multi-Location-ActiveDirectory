'use strict';

/**
 * Strip a UTF-8 byte-order mark.
 *
 * Windows PowerShell 5.1 writes one with `Set-Content -Encoding UTF8`, and
 * JSON.parse treats it as an unexpected token. Files can also arrive
 * hand-edited from Notepad, which adds one too.
 */
function stripBom(text) {
  const s = String(text);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** Parse JSON that may carry a BOM. */
function parseJson(text) {
  return JSON.parse(stripBom(text));
}

/** Wrap an async route handler so thrown errors reach the error middleware. */
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function actorOf(req) {
  return (req.session && req.session.user && req.session.user.username) || 'system';
}

/** Pick only the listed keys that are actually present in the payload. */
function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = normalise(source[key]);
  }
  return out;
}

function normalise(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  return value;
}

function parsePaging(query, defaultLimit = 50) {
  const limitRaw = Number.parseInt(query.limit, 10);
  const pageRaw = Number.parseInt(query.page, 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : defaultLimit;
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  return { limit, page, offset: (page - 1) * limit };
}

/** Whitelist a sort column so it can be interpolated into SQL safely. */
function parseSort(query, allowed, fallback) {
  const requested = String(query.sort || '').trim();
  const column = allowed.includes(requested) ? requested : fallback;
  const direction = String(query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return { column, direction };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).slice(0, 10);
  if (!DATE_RE.test(text) || Number.isNaN(Date.parse(text))) {
    throw httpError(400, `${label} must be a valid date in YYYY-MM-DD format`);
  }
  return text;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function assertEnum(value, allowed, label) {
  if (value === undefined || value === null) return null;
  if (!allowed.includes(value)) {
    throw httpError(400, `${label} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

/** Build "col = ?" SET clauses from an object of changed fields. */
function buildUpdate(table, fields, id) {
  const keys = Object.keys(fields);
  if (keys.length === 0) return null;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`;
  return { sql, params: [...keys.map((k) => fields[k]), id] };
}

function parseLocked(text) {
  try {
    const parsed = JSON.parse(text || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Escape a value for a CSV cell. */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows, columns) {
  const header = columns.map((c) => csvCell(c.label ?? c.key)).join(',');
  const body = rows.map((row) => columns.map((c) => csvCell(row[c.key])).join(','));
  return [header, ...body].join('\r\n');
}

module.exports = {
  stripBom,
  parseJson,
  asyncRoute,
  httpError,
  actorOf,
  pick,
  parsePaging,
  parseSort,
  assertDate,
  assertEnum,
  buildUpdate,
  parseLocked,
  toCsv,
  today,
};
