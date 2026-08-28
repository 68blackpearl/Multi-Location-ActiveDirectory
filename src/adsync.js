'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { all, get, run, transaction } = require('./db');
const { logAction } = require('./audit');
const { decrypt } = require('./secrets');
const { httpError, parseLocked, today, parseJson } = require('./helpers');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'Get-ADInventory.ps1');

/** Fields the collector supplies for a user, and which of them may be updated. */
const USER_AD_FIELDS = [
  'upn', 'display_name', 'first_name', 'last_name', 'email', 'title',
  'department', 'office', 'phone', 'manager', 'employee_id', 'status',
];
const USER_SYSTEM_FIELDS = ['ad_guid', 'ad_dn', 'ad_last_logon'];

const COMPUTER_AD_FIELDS = ['dns_name', 'description', 'os', 'os_version', 'room', 'ip_address'];
const COMPUTER_SYSTEM_FIELDS = ['ad_guid', 'ad_dn', 'ad_last_logon', 'ad_enabled'];

/* ------------------------------------------------------------------ *
 * Running the collector
 * ------------------------------------------------------------------ */

function powershellExecutable() {
  return process.env.POWERSHELL_PATH
    || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
}

function runCollector(location, { timeoutMs = 10 * 60 * 1000 } = {}) {
  const outFile = path.join(
    os.tmpdir(),
    `ad-inventory-${location.code}-${crypto.randomBytes(6).toString('hex')}.json`
  );

  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT,
    '-OutFile', outFile,
  ];
  if (location.ad_server)      args.push('-Server', location.ad_server);
  else if (location.ad_domain) args.push('-Server', location.ad_domain);
  if (location.ad_user_ou)     args.push('-UserSearchBase', location.ad_user_ou);
  if (location.ad_computer_ou) args.push('-ComputerSearchBase', location.ad_computer_ou);

  const password = decrypt(location.ad_password);
  if (location.ad_username && password) {
    args.push('-AdUsername', location.ad_username, '-AdPassword', password);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(powershellExecutable(), args, { windowsHide: true });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      child.kill();
      reject(httpError(504, `The AD query for "${location.name}" timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(httpError(500, `Could not start PowerShell (${powershellExecutable()}): ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-8).join('\n');
        return reject(httpError(502, `The AD query for "${location.name}" failed (exit ${code}).\n${detail}`));
      }
      try {
        const payload = parseJson(fs.readFileSync(outFile, 'utf8'));
        resolve({ payload, log: stdout.trim() });
      } catch (err) {
        reject(httpError(502, `Could not read the collector output: ${err.message}`));
      } finally {
        fs.rm(outFile, { force: true }, () => {});
      }
    });
  });
}

/* ------------------------------------------------------------------ *
 * Importing a payload
 * ------------------------------------------------------------------ */

/** PowerShell's ConvertTo-Json collapses single-element arrays into objects. */
function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === '') return [];
  return [value];
}

function clean(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  return value;
}

/**
 * Apply AD values to an existing row, honouring locked fields.
 * Returns the set of columns that actually changed.
 */
function mergeFields(existing, incoming, fields, locked) {
  const changes = {};
  for (const field of fields) {
    const value = clean(incoming[field]);
    if (value === null) continue;            // AD had nothing to say
    if (locked.has(field)) continue;         // pinned by a portal administrator
    if (String(existing[field] ?? '') === String(value)) continue;
    changes[field] = value;
  }
  return changes;
}

/**
 * When a hand-entered record is matched to AD for the first time, protect the
 * values somebody already typed in by locking them.
 */
function lockExistingValues(existing, fields) {
  return fields.filter((f) => clean(existing[f]) !== null);
}

function importPayload(locationId, payload, { actor = 'system', autoAssign = false, mode = 'manual-import' } = {}) {
  const location = get('SELECT * FROM locations WHERE id = ?', [locationId]);
  if (!location) throw httpError(404, 'Location not found');

  const users = toArray(payload && payload.users);
  const computers = toArray(payload && payload.computers);

  if (users.length === 0 && computers.length === 0) {
    throw httpError(400, 'That payload contained no users and no computers. Expected a JSON object with "users" and/or "computers" arrays.');
  }

  const stats = {
    users_added: 0, users_updated: 0, users_unchanged: 0, users_skipped: 0,
    computers_added: 0, computers_updated: 0, computers_unchanged: 0, computers_skipped: 0,
    assignments_created: 0,
    missing_users: [], missing_computers: [],
    warnings: [],
  };

  transaction(() => {
    const seenUserIds = new Set();
    const seenComputerIds = new Set();

    /* ------------------------------- users ------------------------------- */
    for (const raw of users) {
      const username = clean(raw.username);
      if (!username) { stats.users_skipped += 1; continue; }

      const guid = clean(raw.ad_guid);
      let existing = guid
        ? get('SELECT * FROM users WHERE location_id = ? AND ad_guid = ?', [locationId, guid])
        : null;
      if (!existing) {
        existing = get('SELECT * FROM users WHERE location_id = ? AND username = ? COLLATE NOCASE', [locationId, username]);
      }

      if (!existing) {
        const info = run(
          `INSERT INTO users (location_id, username, upn, display_name, first_name, last_name, email,
                              title, department, office, phone, manager, employee_id, status,
                              source, ad_guid, ad_dn, ad_last_logon, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ad', ?, ?, ?, datetime('now'))`,
          [
            locationId, username, clean(raw.upn),
            clean(raw.display_name) || [clean(raw.first_name), clean(raw.last_name)].filter(Boolean).join(' ') || username,
            clean(raw.first_name), clean(raw.last_name), clean(raw.email), clean(raw.title),
            clean(raw.department), clean(raw.office), clean(raw.phone), clean(raw.manager),
            clean(raw.employee_id), clean(raw.status) || 'active',
            guid, clean(raw.ad_dn), clean(raw.ad_last_logon),
          ]
        );
        seenUserIds.add(Number(info.lastInsertRowid));
        stats.users_added += 1;
        continue;
      }

      seenUserIds.add(existing.id);
      const locked = new Set(parseLocked(existing.locked_fields));

      // First time this hand-entered record meets AD: keep what was typed.
      const adopting = existing.source !== 'ad';
      if (adopting) {
        for (const field of lockExistingValues(existing, USER_AD_FIELDS)) locked.add(field);
      }

      const changes = mergeFields(existing, raw, USER_AD_FIELDS, locked);
      for (const field of USER_SYSTEM_FIELDS) {
        const value = clean(raw[field]);
        if (value !== null && String(existing[field] ?? '') !== String(value)) changes[field] = value;
      }
      if (existing.username !== username && !locked.has('username')) changes.username = username;

      const columns = Object.keys(changes);
      const setSql = [...columns.map((c) => `${c} = ?`), "source = 'ad'", "last_synced_at = datetime('now')"];
      if (adopting) setSql.push('locked_fields = ?');
      const params = [...columns.map((c) => changes[c])];
      if (adopting) params.push(JSON.stringify([...locked]));

      run(`UPDATE users SET ${setSql.join(', ')}, updated_at = datetime('now') WHERE id = ?`, [...params, existing.id]);

      if (columns.length) stats.users_updated += 1;
      else stats.users_unchanged += 1;
    }

    /* ----------------------------- computers ----------------------------- */
    for (const raw of computers) {
      const name = clean(raw.name);
      if (!name) { stats.computers_skipped += 1; continue; }

      const guid = clean(raw.ad_guid);
      let existing = guid
        ? get('SELECT * FROM assets WHERE location_id = ? AND ad_guid = ?', [locationId, guid])
        : null;
      if (!existing) {
        existing = get('SELECT * FROM assets WHERE location_id = ? AND name = ? COLLATE NOCASE', [locationId, name]);
      }

      // Everything AD hands us is a domain-joined machine; a scan later
      // refines this to server, vm and so on.
      const assetType = /server/i.test(clean(raw.os) || '') ? 'server' : 'windows';

      let computerId;
      if (!existing) {
        const info = run(
          `INSERT INTO assets (location_id, name, dns_name, description, os, os_version, room,
                               asset_type, form_factor, ip_address, source, ad_guid, ad_dn, ad_enabled,
                               ad_last_logon, last_synced_at, first_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ad', ?, ?, ?, ?, datetime('now'), datetime('now'))`,
          [
            locationId, name, clean(raw.dns_name), clean(raw.description), clean(raw.os),
            clean(raw.os_version), clean(raw.room), assetType, clean(raw.device_type) || null,
            clean(raw.ip_address), guid, clean(raw.ad_dn),
            raw.ad_enabled === false ? 0 : 1, clean(raw.ad_last_logon),
          ]
        );
        computerId = Number(info.lastInsertRowid);
        stats.computers_added += 1;
      } else {
        computerId = existing.id;
        const locked = new Set(parseLocked(existing.locked_fields));
        const adopting = existing.source !== 'ad';
        if (adopting) {
          for (const field of lockExistingValues(existing, COMPUTER_AD_FIELDS)) locked.add(field);
        }

        const changes = mergeFields(existing, raw, COMPUTER_AD_FIELDS, locked);
        for (const field of COMPUTER_SYSTEM_FIELDS) {
          let value = clean(raw[field]);
          if (field === 'ad_enabled') value = raw.ad_enabled === undefined ? null : (raw.ad_enabled ? 1 : 0);
          if (value !== null && String(existing[field] ?? '') !== String(value)) changes[field] = value;
        }
        if (existing.name !== name && !locked.has('name')) changes.name = name;

        const columns = Object.keys(changes);
        const setSql = [...columns.map((c) => `${c} = ?`), "source = 'ad'", "last_synced_at = datetime('now')"];
        if (adopting) setSql.push('locked_fields = ?');
        const params = [...columns.map((c) => changes[c])];
        if (adopting) params.push(JSON.stringify([...locked]));

        run(`UPDATE assets SET ${setSql.join(', ')}, updated_at = datetime('now') WHERE id = ?`, [...params, existing.id]);

        if (columns.length) stats.computers_updated += 1;
        else stats.computers_unchanged += 1;
      }

      seenComputerIds.add(computerId);

      // Optional: seed an assignment from the AD "Managed By" attribute, but
      // only for machines nobody is holding - never disturb existing history.
      if (autoAssign && clean(raw.managed_by)) {
        const owner = get('SELECT * FROM users WHERE ad_dn = ? AND location_id = ?', [clean(raw.managed_by), locationId]);
        if (owner) {
          const open = get('SELECT id FROM assignments WHERE asset_id = ? AND end_date IS NULL', [computerId]);
          if (!open) {
            run(
              `INSERT INTO assignments (asset_id, user_id, start_date, assignment_type, reason, created_by)
               VALUES (?, ?, ?, 'primary', 'Imported from Active Directory (Managed By)', ?)`,
              [computerId, owner.id, today(), actor]
            );
            stats.assignments_created += 1;
          }
        }
      }
    }

    /* --------------------- objects no longer in AD ----------------------- *
     * Reported, never deleted: an object can vanish from a scoped OU query
     * for entirely innocent reasons, and the assignment history attached to
     * it is the thing this portal exists to protect.                        */
    stats.missing_users = all(
      "SELECT id, username, display_name FROM users WHERE location_id = ? AND source = 'ad'",
      [locationId]
    ).filter((r) => !seenUserIds.has(r.id)).map((r) => r.display_name || r.username);

    stats.missing_computers = all(
      "SELECT id, name FROM assets WHERE location_id = ? AND source = 'ad'",
      [locationId]
    ).filter((r) => !seenComputerIds.has(r.id)).map((r) => r.name);

    if (stats.missing_users.length) {
      stats.warnings.push(`${stats.missing_users.length} previously synced user(s) were not returned by this query.`);
    }
    if (stats.missing_computers.length) {
      stats.warnings.push(`${stats.missing_computers.length} previously synced computer(s) were not returned by this query.`);
    }
    stats.missing_users = stats.missing_users.slice(0, 100);
    stats.missing_computers = stats.missing_computers.slice(0, 100);
  });

  return stats;
}

/* ------------------------------------------------------------------ *
 * Orchestration
 * ------------------------------------------------------------------ */

function startRun(locationId, mode, actor) {
  const info = run(
    'INSERT INTO sync_runs (location_id, mode, triggered_by) VALUES (?, ?, ?)',
    [locationId, mode, actor]
  );
  return Number(info.lastInsertRowid);
}

function finishRun(runId, status, stats, message) {
  run(
    `UPDATE sync_runs
        SET finished_at = datetime('now'), status = ?, message = ?,
            users_added = ?, users_updated = ?, computers_added = ?, computers_updated = ?
      WHERE id = ?`,
    [
      status, message ? String(message).slice(0, 4000) : null,
      stats ? stats.users_added : 0, stats ? stats.users_updated : 0,
      stats ? stats.computers_added : 0, stats ? stats.computers_updated : 0,
      runId,
    ]
  );
}

async function syncLocation(locationId, { actor = 'system', autoAssign = false } = {}) {
  const location = get('SELECT * FROM locations WHERE id = ?', [locationId]);
  if (!location) throw httpError(404, 'Location not found');
  if (!location.sync_enabled) {
    throw httpError(400, `Active Directory sync is switched off for "${location.name}". Enable it in Locations first.`);
  }

  const runId = startRun(locationId, 'ad-query', actor);
  try {
    const { payload, log } = await runCollector(location);
    const stats = importPayload(locationId, payload, { actor, autoAssign, mode: 'ad-query' });
    const message = summarise(stats);
    finishRun(runId, 'success', stats, message);
    logAction({
      actor, action: 'sync.run', entity_type: 'location', entity_id: locationId,
      entity_label: location.name, details: { ...stats, missing_users: undefined, missing_computers: undefined },
    });
    return { runId, location: location.name, stats, message, log };
  } catch (err) {
    finishRun(runId, 'failed', null, err.message);
    logAction({
      actor, action: 'sync.failed', entity_type: 'location', entity_id: locationId,
      entity_label: location.name, details: { error: err.message },
    });
    throw err;
  }
}

function importJson(locationId, payload, { actor = 'system', autoAssign = false } = {}) {
  const location = get('SELECT * FROM locations WHERE id = ?', [locationId]);
  if (!location) throw httpError(404, 'Location not found');

  const runId = startRun(locationId, 'json-import', actor);
  try {
    const stats = importPayload(locationId, payload, { actor, autoAssign, mode: 'json-import' });
    const message = summarise(stats);
    finishRun(runId, 'success', stats, message);
    logAction({
      actor, action: 'sync.import', entity_type: 'location', entity_id: locationId,
      entity_label: location.name, details: { ...stats, missing_users: undefined, missing_computers: undefined },
    });
    return { runId, location: location.name, stats, message };
  } catch (err) {
    finishRun(runId, 'failed', null, err.message);
    throw err;
  }
}

function summarise(stats) {
  return [
    `Users: +${stats.users_added} new, ${stats.users_updated} updated, ${stats.users_unchanged} unchanged`,
    `Computers: +${stats.computers_added} new, ${stats.computers_updated} updated, ${stats.computers_unchanged} unchanged`,
    stats.assignments_created ? `Assignments created: ${stats.assignments_created}` : null,
    ...(stats.warnings || []),
  ].filter(Boolean).join('. ');
}

module.exports = { syncLocation, importJson, importPayload, runCollector };
