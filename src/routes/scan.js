'use strict';

const express = require('express');
const { all, get, run } = require('../db');
const { logAction, diffFields } = require('../audit');
const { requireRole } = require('../auth');
const { encrypt, decrypt } = require('../secrets');
const { asyncRoute, httpError, actorOf, pick, parsePaging, buildUpdate, assertEnum } = require('../helpers');

const scanner = require('../scanner');
const { expandTarget, countTarget } = require('../scanner/targets');
const windowsScanner = require('../scanner/windows');
const sshScanner = require('../scanner/ssh');
const snmp = require('../scanner/snmp');
const { ingest, recordFailure } = require('../scanner/ingest');

const router = express.Router();

const CREDENTIAL_KINDS = ['windows', 'ssh', 'snmp'];
const TARGET_KINDS = ['range', 'host', 'subnet'];
const METHODS = ['discovery', 'windows', 'snmp', 'ssh'];

/* ------------------------------------------------------- credentials --- */

function presentCredential(row) {
  if (!row) return null;
  const { password, snmp_community, ...safe } = row;
  return {
    ...safe,
    active: !!row.active,
    has_password: !!password,
    has_community: !!snmp_community,
  };
}

router.get('/credentials', requireRole('admin'), asyncRoute((req, res) => {
  res.json(all('SELECT * FROM scan_credentials ORDER BY kind, name').map(presentCredential));
}));

router.post('/credentials', requireRole('admin'), asyncRoute((req, res) => {
  const body = pick(req.body, ['name', 'kind', 'username', 'password', 'domain', 'ssh_key_path', 'snmp_community', 'snmp_version', 'port', 'notes']);
  if (!body.name) throw httpError(400, 'A name is required');
  assertEnum(body.kind, CREDENTIAL_KINDS, 'Credential type');
  if (!body.kind) throw httpError(400, 'A credential type is required');

  if (body.kind === 'windows' && !body.username) {
    throw httpError(400, 'A username is required for a Windows credential. Leave the whole credential out to scan as the portal service account.');
  }
  if (body.kind === 'ssh' && !body.username) throw httpError(400, 'A username is required for an SSH credential');
  if (body.kind === 'ssh' && !body.ssh_key_path) {
    throw httpError(400, 'SSH scanning uses key authentication - give the path to a private key file. The ssh client cannot accept a password without an interactive prompt.');
  }

  const info = run(
    `INSERT INTO scan_credentials (name, kind, username, password, domain, ssh_key_path,
                                   snmp_community, snmp_version, port, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      body.name, body.kind, body.username ?? null, encrypt(body.password),
      body.domain ?? null, body.ssh_key_path ?? null,
      encrypt(body.snmp_community || (body.kind === 'snmp' ? 'public' : null)),
      body.snmp_version || '2c', body.port ?? null, body.notes ?? null,
    ]
  );

  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'credential.create', entity_type: 'scan_credential', entity_id: id, entity_label: body.name, details: { kind: body.kind } });
  res.status(201).json(presentCredential(get('SELECT * FROM scan_credentials WHERE id = ?', [id])));
}));

router.put('/credentials/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM scan_credentials WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Credential not found');

  const body = pick(req.body, ['name', 'username', 'password', 'domain', 'ssh_key_path', 'snmp_community', 'snmp_version', 'port', 'notes', 'active']);

  // Blank means "keep what is stored"; "-" clears it.
  if (body.password === null) delete body.password;
  else if (body.password === '-') body.password = null;
  else if ('password' in body) body.password = encrypt(body.password);

  if (body.snmp_community === null) delete body.snmp_community;
  else if ('snmp_community' in body) body.snmp_community = encrypt(body.snmp_community);

  if ('active' in body) body.active = body.active ? 1 : 0;

  const update = buildUpdate('scan_credentials', body, existing.id);
  if (update) run(update.sql, update.params);

  logAction({ actor: actorOf(req), action: 'credential.update', entity_type: 'scan_credential', entity_id: existing.id, entity_label: body.name || existing.name });
  res.json(presentCredential(get('SELECT * FROM scan_credentials WHERE id = ?', [existing.id])));
}));

router.delete('/credentials/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM scan_credentials WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Credential not found');

  const used = all('SELECT id, name, credential_ids FROM scan_targets')
    .filter((t) => scanner.parseJsonColumn(t.credential_ids, []).includes(existing.id));
  if (used.length) {
    throw httpError(409, `That credential is still used by: ${used.map((t) => t.name).join(', ')}.`);
  }

  run('DELETE FROM scan_credentials WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'credential.delete', entity_type: 'scan_credential', entity_id: existing.id, entity_label: existing.name });
  res.json({ ok: true });
}));

/* ----------------------------------------------------------- targets --- */

function presentTarget(row) {
  if (!row) return null;
  return {
    ...row,
    methods: scanner.parseJsonColumn(row.methods, []),
    credential_ids: scanner.parseJsonColumn(row.credential_ids, []),
    enabled: !!row.enabled,
    auto_assign: !!row.auto_assign,
    host_count: countTarget(row.value),
    running: scanner.isRunning(row.last_run_id),
  };
}

router.get('/targets', asyncRoute((req, res) => {
  const rows = all(`
    SELECT t.*, l.name AS location_name, l.code AS location_code,
           (SELECT id     FROM scan_runs r WHERE r.target_id = t.id ORDER BY r.id DESC LIMIT 1) AS last_run_id,
           (SELECT status FROM scan_runs r WHERE r.target_id = t.id ORDER BY r.id DESC LIMIT 1) AS last_status
      FROM scan_targets t
      LEFT JOIN locations l ON l.id = t.location_id
     ORDER BY t.name
  `);
  res.json(rows.map(presentTarget));
}));

router.post('/targets', requireRole('admin'), asyncRoute((req, res) => {
  const body = pick(req.body, ['name', 'kind', 'value', 'location_id', 'notes']);
  if (!body.name) throw httpError(400, 'A name is required');
  if (!body.value) throw httpError(400, 'An address range or host name is required');
  assertEnum(body.kind, TARGET_KINDS, 'Target type');

  const methods = normaliseMethods(req.body.methods);
  const credentialIds = normaliseCredentialIds(req.body.credential_ids);
  const schedule = Number(req.body.schedule_minutes) || 0;

  // Fail fast on an unparseable range rather than at scan time.
  let hostCount;
  try {
    hostCount = expandTarget(body.value).length;
  } catch (err) {
    throw httpError(400, err.message);
  }

  const info = run(
    `INSERT INTO scan_targets (name, kind, value, location_id, methods, credential_ids,
                               schedule_minutes, enabled, auto_assign, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      body.name, body.kind || 'range', body.value, body.location_id ?? null,
      JSON.stringify(methods), JSON.stringify(credentialIds), schedule,
      req.body.enabled === false ? 0 : 1,
      req.body.auto_assign ? 1 : 0, body.notes ?? null,
    ]
  );

  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'scan_target.create', entity_type: 'scan_target', entity_id: id, entity_label: body.name, details: { value: body.value, methods, hostCount } });
  res.status(201).json(presentTarget(get('SELECT * FROM scan_targets WHERE id = ?', [id])));
}));

router.put('/targets/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM scan_targets WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Scan target not found');

  const body = pick(req.body, ['name', 'kind', 'value', 'location_id', 'notes']);
  if (body.value) {
    try { expandTarget(body.value); } catch (err) { throw httpError(400, err.message); }
  }
  if (req.body.methods !== undefined) body.methods = JSON.stringify(normaliseMethods(req.body.methods));
  if (req.body.credential_ids !== undefined) body.credential_ids = JSON.stringify(normaliseCredentialIds(req.body.credential_ids));
  if (req.body.schedule_minutes !== undefined) body.schedule_minutes = Number(req.body.schedule_minutes) || 0;
  if (req.body.enabled !== undefined) body.enabled = req.body.enabled ? 1 : 0;
  if (req.body.auto_assign !== undefined) body.auto_assign = req.body.auto_assign ? 1 : 0;

  const update = buildUpdate('scan_targets', body, existing.id);
  if (update) run(update.sql, update.params);

  logAction({
    actor: actorOf(req), action: 'scan_target.update', entity_type: 'scan_target',
    entity_id: existing.id, entity_label: body.name || existing.name,
    details: diffFields(existing, body, ['name', 'value', 'methods', 'schedule_minutes', 'enabled']),
  });
  res.json(presentTarget(get('SELECT * FROM scan_targets WHERE id = ?', [existing.id])));
}));

router.delete('/targets/:id', requireRole('admin'), asyncRoute((req, res) => {
  const existing = get('SELECT * FROM scan_targets WHERE id = ?', [req.params.id]);
  if (!existing) throw httpError(404, 'Scan target not found');
  run('DELETE FROM scan_targets WHERE id = ?', [existing.id]);
  logAction({ actor: actorOf(req), action: 'scan_target.delete', entity_type: 'scan_target', entity_id: existing.id, entity_label: existing.name });
  res.json({ ok: true });
}));

/** Preview what a range expands to before committing to it. */
router.post('/targets/preview', asyncRoute((req, res) => {
  const value = req.body.value;
  if (!value) throw httpError(400, 'Enter an address range first');
  let hosts;
  try {
    hosts = expandTarget(value);
  } catch (err) {
    throw httpError(400, err.message);
  }
  res.json({ count: hosts.length, sample: hosts.slice(0, 8), last: hosts[hosts.length - 1] });
}));

/* -------------------------------------------------------------- runs --- */

router.get('/runs', asyncRoute((req, res) => {
  const { limit, offset } = parsePaging(req.query, 25);
  const rows = all(`
    SELECT r.*, t.name AS target_label
      FROM scan_runs r LEFT JOIN scan_targets t ON t.id = r.target_id
     ORDER BY r.id DESC LIMIT ? OFFSET ?
  `, [limit, offset]).map((r) => ({ ...r, running: scanner.isRunning(r.id) }));

  res.json({ total: get('SELECT COUNT(*) AS n FROM scan_runs').n, rows });
}));

router.get('/runs/:id', asyncRoute((req, res) => {
  const row = get('SELECT * FROM scan_runs WHERE id = ?', [req.params.id]);
  if (!row) throw httpError(404, 'Scan run not found');
  res.json({
    ...row,
    running: scanner.isRunning(row.id),
    log: all('SELECT * FROM scan_log WHERE run_id = ? ORDER BY id DESC LIMIT 200', [row.id]),
  });
}));

router.post('/runs/:id/cancel', requireRole('admin'), asyncRoute((req, res) => {
  const cancelled = scanner.cancelRun(req.params.id);
  if (!cancelled) throw httpError(409, 'That scan is not running any more.');
  logAction({ actor: actorOf(req), action: 'scan.cancel', entity_type: 'scan_run', entity_id: Number(req.params.id) });
  res.json({ ok: true });
}));

/** Start a saved target. Returns immediately; poll the run for progress. */
router.post('/targets/:id/run', requireRole('admin'), asyncRoute((req, res) => {
  const started = scanner.startTargetScan(Number(req.params.id), { actor: actorOf(req) });
  const latest = get('SELECT id FROM scan_runs ORDER BY id DESC LIMIT 1');
  res.json({ ok: true, runId: latest ? latest.id : null, hosts: started.hosts });
}));

/** Ad-hoc scan of a typed-in range, without saving a target. */
router.post('/run', requireRole('admin'), asyncRoute((req, res) => {
  const value = req.body.value;
  if (!value) throw httpError(400, 'Enter an address range or host name to scan');

  let hosts;
  try {
    hosts = expandTarget(value);
  } catch (err) {
    throw httpError(400, err.message);
  }

  const methods = normaliseMethods(req.body.methods);
  const credentialIds = normaliseCredentialIds(req.body.credential_ids);
  const locationId = Number(req.body.location_id)
    || (get('SELECT id FROM locations WHERE active = 1 ORDER BY id LIMIT 1') || {}).id;
  if (!locationId) throw httpError(400, 'No active location exists to file discovered assets against.');

  // Deliberately not awaited - the UI polls the run for progress.
  const promise = scanner.runScan({
    hosts, methods,
    credentials: scanner.credentialsFor(credentialIds),
    locationId, targetName: req.body.name || `Ad-hoc: ${value}`,
    actor: actorOf(req),
    autoAssign: req.body.auto_assign === true || req.body.auto_assign === 'true',
  });
  promise.catch((err) => console.error('[scanner] ad-hoc scan failed:', err.message));

  // Give the run row a moment to exist so the client gets an id to poll.
  setTimeout(() => {
    const latest = get('SELECT id FROM scan_runs ORDER BY id DESC LIMIT 1');
    res.json({ ok: true, runId: latest ? latest.id : null, hosts: hosts.length });
  }, 120);
}));

/** Rescan a single known asset on demand. */
router.post('/asset/:id', requireRole('editor'), asyncRoute(async (req, res) => {
  const asset = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!asset) throw httpError(404, 'Asset not found');

  const host = asset.ip_address || asset.fqdn || asset.dns_name || asset.name;
  if (!host) throw httpError(400, 'That asset has no address or name to reach it on');

  const credentialIds = normaliseCredentialIds(req.body.credential_ids);
  const credentials = credentialIds.length
    ? scanner.credentialsFor(credentialIds)
    : scanner.credentialsFor(all('SELECT id FROM scan_credentials WHERE active = 1').map((c) => c.id));

  const started = Date.now();
  const type = asset.asset_type;

  try {
    if (['linux', 'mac'].includes(type)) {
      const sshCreds = credentials.filter((c) => c.kind === 'ssh');
      let lastError = 'No SSH credential is configured';
      for (const credential of sshCreds) {
        try {
          const result = await sshScanner.scan(host, credential);
          ingest({ ...result, address: asset.ip_address }, { locationId: asset.location_id, method: 'ssh', actor: actorOf(req) });
          return res.json({ ok: true, method: 'ssh', duration_ms: Date.now() - started });
        } catch (err) { lastError = err.message; }
      }
      throw httpError(502, lastError);
    }

    if (['printer', 'switch', 'router', 'firewall', 'access_point', 'nas', 'ups', 'camera', 'ip_phone'].includes(type)) {
      const snmpCred = credentials.find((c) => c.kind === 'snmp') || {};
      const info = await snmp.inspect(host, {
        community: snmpCred.snmp_community || 'public',
        version: snmpCred.snmp_version || '2c',
        port: snmpCred.port || 161,
      });
      if (!info) throw httpError(502, `${host} did not answer SNMP.`);
      ingest({
        host, address: asset.ip_address, asset_type: type,
        system: { name: info.sysName || asset.name, serial_number: info.serial },
        supplies: info.supplies, serial: info.serial,
        snmp_sysname: info.sysName, snmp_descr: info.sysDescr, snmp_object_id: info.sysObjectID,
        snmp_contact: info.sysContact, snmp_location: info.sysLocation,
        duration_ms: Date.now() - started,
      }, { locationId: asset.location_id, method: 'snmp', actor: actorOf(req) });
      return res.json({ ok: true, method: 'snmp', duration_ms: Date.now() - started });
    }

    // Default: Windows
    const winCreds = credentials.filter((c) => c.kind === 'windows');
    let lastError = null;
    for (const credential of (winCreds.length ? winCreds : [{}])) {
      try {
        const result = await windowsScanner.scan(host, credential, {
          include: ['software', 'updates', 'services', 'shares', 'monitors', 'localusers'],
        });
        ingest({ ...result, asset_type: 'windows', address: asset.ip_address },
          { locationId: asset.location_id, method: 'windows', actor: actorOf(req) });
        return res.json({ ok: true, method: 'windows', duration_ms: Date.now() - started });
      } catch (err) { lastError = err.message; }
    }
    throw httpError(502, lastError || 'The WMI scan failed');
  } catch (err) {
    recordFailure({
      host, error: err.message, method: type, runId: null,
      locationId: asset.location_id, durationMs: Date.now() - started,
    });
    throw err;
  }
}));

/* ------------------------------------------------------------ health --- */

/** What the scanner can actually do on this machine. */
router.get('/capabilities', asyncRoute(async (req, res) => {
  res.json({
    discovery: true,
    snmp: true,
    windows: process.platform === 'win32',
    ssh: await sshScanner.available(),
    notes: {
      windows: process.platform === 'win32'
        ? 'WMI/CIM over WSMan with a DCOM fallback.'
        : 'Windows scanning needs the portal to run on Windows with PowerShell available.',
      ssh: 'Key authentication only - the ssh client cannot take a password without a prompt.',
      snmp: 'v1 and v2c. v3 (authentication/privacy) is not implemented.',
    },
  });
}));

/* ----------------------------------------------------------- helpers --- */

function normaliseMethods(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  const cleaned = list.map((m) => String(m).trim()).filter((m) => METHODS.includes(m));
  return cleaned.length ? [...new Set(cleaned)] : ['discovery'];
}

function normaliseCredentialIds(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(list.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
}

module.exports = router;
