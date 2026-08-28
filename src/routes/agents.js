'use strict';

const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const { all, get, run } = require('../db');
const { logAction } = require('../audit');
const { requireRole } = require('../auth');
const { asyncRoute, httpError, actorOf, parsePaging } = require('../helpers');
const { ingest } = require('../scanner/ingest');
const agentBuild = require('../agent-build');

const router = express.Router();

const AGENT_VERSION = '1.0.0';

/* ------------------------------------------------------------ helpers -- */

const newSecret = () => crypto.randomBytes(24).toString('base64url');

function clientAddress(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = forwarded ? String(forwarded).split(',')[0].trim() : req.socket.remoteAddress;
  return String(raw || '').replace(/^::ffff:/, '') || null;
}

/**
 * Agents authenticate with their own key, not a portal session - they run
 * unattended on machines with no signed-in administrator.
 */
function authenticateAgent(req) {
  const key = req.headers['x-agent-key'] || req.query.key;
  if (!key) throw httpError(401, 'No agent key supplied');
  const agent = get('SELECT * FROM agents WHERE agent_key = ?', [String(key)]);
  if (!agent) throw httpError(401, 'Unknown agent key');
  if (agent.status === 'revoked') throw httpError(403, 'This agent has been revoked. Reinstall it to enrol again.');
  return agent;
}

/* ==================================================================== *
 * Agent-facing endpoints. These sit OUTSIDE the portal session check -
 * see how they are mounted in server.js.
 * ==================================================================== */

/** Enrol: swap a shared enrolment token for this machine's own agent key. */
router.post('/enrol', asyncRoute((req, res) => {
  const tokenValue = String(req.body.token || req.headers['x-enrol-token'] || '');
  if (!tokenValue) throw httpError(400, 'An enrolment token is required');

  const token = get('SELECT * FROM agent_tokens WHERE token = ?', [tokenValue]);
  if (!token || !token.active) throw httpError(403, 'That enrolment token is not valid');
  if (token.expires_at && token.expires_at < new Date().toISOString().slice(0, 19).replace('T', ' ')) {
    throw httpError(403, 'That enrolment token has expired');
  }
  if (token.max_uses && token.uses >= token.max_uses) {
    throw httpError(403, 'That enrolment token has been used the maximum number of times');
  }

  const hostname = String(req.body.hostname || '').trim();
  if (!hostname) throw httpError(400, 'The agent must report its hostname');

  // Re-enrolling the same machine reuses its record rather than piling up
  // duplicates every time somebody reinstalls the agent.
  const existing = get('SELECT * FROM agents WHERE hostname = ? COLLATE NOCASE', [hostname]);
  const agentKey = newSecret();

  if (existing) {
    run(
      `UPDATE agents SET agent_key = ?, status = 'active', version = ?, os = ?,
              ip_address = ?, location_id = COALESCE(?, location_id)
        WHERE id = ?`,
      [agentKey, req.body.version ?? null, req.body.os ?? null, clientAddress(req), token.location_id, existing.id]
    );
  } else {
    run(
      `INSERT INTO agents (agent_key, hostname, location_id, version, os, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [agentKey, hostname, token.location_id, req.body.version ?? null, req.body.os ?? null, clientAddress(req)]
    );
  }

  run('UPDATE agent_tokens SET uses = uses + 1 WHERE id = ?', [token.id]);

  const agent = get('SELECT * FROM agents WHERE agent_key = ?', [agentKey]);
  logAction({
    actor: 'agent', action: 'agent.enrol', entity_type: 'agent', entity_id: agent.id,
    entity_label: hostname, details: { token: token.label, reenrolled: !!existing },
  });

  res.status(201).json({
    ok: true,
    agent_key: agentKey,
    interval_minutes: agent.interval_minutes,
    server_version: AGENT_VERSION,
  });
}));

/** Check in with an inventory payload. */
router.post('/checkin', asyncRoute((req, res) => {
  const agent = authenticateAgent(req);
  const payload = req.body.inventory || req.body;

  if (!payload || typeof payload !== 'object') {
    throw httpError(400, 'No inventory was supplied');
  }

  const locationId = agent.location_id
    || (get('SELECT id FROM locations WHERE active = 1 ORDER BY id LIMIT 1') || {}).id;
  if (!locationId) throw httpError(500, 'The portal has no active location to file this machine under');

  let outcome = null;
  let error = null;
  try {
    outcome = ingest(
      { ...payload, address: clientAddress(req) },
      { locationId, method: 'agent', discoveredBy: 'agent', actor: `agent:${agent.hostname}` }
    );
  } catch (err) {
    error = err.message;
  }

  run(
    `UPDATE agents SET last_checkin = datetime('now'), checkin_count = checkin_count + 1,
            last_result = ?, version = COALESCE(?, version), os = COALESCE(?, os),
            ip_address = ?, asset_id = COALESCE(?, asset_id)
      WHERE id = ?`,
    [
      error ? `failed: ${error}`.slice(0, 400) : 'ok',
      req.body.version ?? null, req.body.os ?? null, clientAddress(req),
      outcome ? outcome.assetId : null, agent.id,
    ]
  );

  if (error) throw httpError(400, `The portal could not store that inventory: ${error}`);

  res.json({
    ok: true,
    asset_id: outcome.assetId,
    created: outcome.created,
    interval_minutes: agent.interval_minutes,
    server_version: AGENT_VERSION,
  });
}));

/** Lightweight poll so an agent can pick up a changed interval. */
router.get('/config', asyncRoute((req, res) => {
  const agent = authenticateAgent(req);
  run("UPDATE agents SET last_checkin = datetime('now') WHERE id = ?", [agent.id]);
  res.json({ interval_minutes: agent.interval_minutes, status: agent.status, server_version: AGENT_VERSION });
}));

/* ==================================================================== *
 * Administrator-facing endpoints (behind the normal portal session).
 * ==================================================================== */

const admin = express.Router();

admin.get('/', asyncRoute((req, res) => {
  const { limit, offset } = parsePaging(req.query, 100);
  const rows = all(`
    SELECT a.*, l.code AS location_code, l.name AS location_name,
           s.name AS asset_name, s.os AS asset_os,
           CAST((julianday('now') - julianday(a.last_checkin)) * 24 AS INTEGER) AS hours_since_checkin
      FROM agents a
      LEFT JOIN locations l ON l.id = a.location_id
      LEFT JOIN assets s ON s.id = a.asset_id
     ORDER BY a.last_checkin DESC NULLS LAST, a.hostname
     LIMIT ? OFFSET ?
  `, [limit, offset]);

  // The key is a bearer credential - it never goes back to the browser.
  res.json({
    total: get('SELECT COUNT(*) AS n FROM agents').n,
    rows: rows.map(({ agent_key, ...safe }) => ({
      ...safe,
      stale: safe.last_checkin
        ? safe.hours_since_checkin > (safe.interval_minutes / 60) * 3
        : true,
    })),
  });
}));

admin.put('/:id', requireRole('admin'), asyncRoute((req, res) => {
  const agent = get('SELECT * FROM agents WHERE id = ?', [req.params.id]);
  if (!agent) throw httpError(404, 'Agent not found');

  const interval = Number(req.body.interval_minutes);
  const fields = [];
  const params = [];

  if (Number.isInteger(interval) && interval >= 5) { fields.push('interval_minutes = ?'); params.push(interval); }
  if (req.body.notes !== undefined) { fields.push('notes = ?'); params.push(req.body.notes || null); }
  if (req.body.location_id !== undefined) { fields.push('location_id = ?'); params.push(Number(req.body.location_id) || null); }
  if (req.body.status && ['active', 'revoked'].includes(req.body.status)) {
    fields.push('status = ?'); params.push(req.body.status);
  }
  if (!fields.length) throw httpError(400, 'Nothing to change');

  run(`UPDATE agents SET ${fields.join(', ')} WHERE id = ?`, [...params, agent.id]);
  logAction({ actor: actorOf(req), action: 'agent.update', entity_type: 'agent', entity_id: agent.id, entity_label: agent.hostname, details: req.body });
  res.json({ ok: true });
}));

admin.delete('/:id', requireRole('admin'), asyncRoute((req, res) => {
  const agent = get('SELECT * FROM agents WHERE id = ?', [req.params.id]);
  if (!agent) throw httpError(404, 'Agent not found');
  run('DELETE FROM agents WHERE id = ?', [agent.id]);
  logAction({ actor: actorOf(req), action: 'agent.delete', entity_type: 'agent', entity_id: agent.id, entity_label: agent.hostname });
  res.json({ ok: true, note: 'The agent will stop being accepted. Uninstall it on the machine to stop it trying.' });
}));

/* ------------------------------------------------- enrolment tokens ---- */

admin.get('/tokens/list', requireRole('admin'), asyncRoute((req, res) => {
  res.json(all(`
    SELECT t.*, l.code AS location_code, l.name AS location_name
      FROM agent_tokens t LEFT JOIN locations l ON l.id = t.location_id
     ORDER BY t.created_at DESC
  `));
}));

admin.post('/tokens', requireRole('admin'), asyncRoute((req, res) => {
  const token = newSecret();
  const info = run(
    `INSERT INTO agent_tokens (token, label, location_id, max_uses, expires_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      token, req.body.label || 'Agent enrolment', req.body.location_id ?? null,
      Number(req.body.max_uses) || null, req.body.expires_at || null, actorOf(req),
    ]
  );
  const id = Number(info.lastInsertRowid);
  logAction({ actor: actorOf(req), action: 'agent_token.create', entity_type: 'agent_token', entity_id: id, entity_label: req.body.label });
  res.status(201).json(get('SELECT * FROM agent_tokens WHERE id = ?', [id]));
}));

admin.delete('/tokens/:id', requireRole('admin'), asyncRoute((req, res) => {
  const token = get('SELECT * FROM agent_tokens WHERE id = ?', [req.params.id]);
  if (!token) throw httpError(404, 'Token not found');
  run('UPDATE agent_tokens SET active = 0 WHERE id = ?', [token.id]);
  logAction({ actor: actorOf(req), action: 'agent_token.revoke', entity_type: 'agent_token', entity_id: token.id, entity_label: token.label });
  res.json({ ok: true, note: 'Agents already enrolled keep working; no new machine can enrol with it.' });
}));

/**
 * The install command an administrator copies onto a machine.
 * Generated per token so the server address and token are already filled in.
 */
admin.get('/tokens/:id/install', requireRole('admin'), asyncRoute((req, res) => {
  const token = get('SELECT * FROM agent_tokens WHERE id = ?', [req.params.id]);
  if (!token) throw httpError(404, 'Token not found');

  const base = (req.query.server || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const url = `${base}/agent/install.ps1`;
  const builder = agentBuild.capability();

  res.json({
    server: base,
    token: token.token,
    download_url: url,
    installer_url: `/api/agents/tokens/${token.id}/installer.exe`,
    installer_available: builder.available,
    installer_reason: builder.reason || null,
    // Deliberately two steps rather than "irm | iex": whoever runs this can
    // read the script first, which is the least you should expect of
    // something that installs a scheduled task as SYSTEM.
    command: `$s = Invoke-RestMethod '${url}'; Set-Content -Path "$env:TEMP\\install-agent.ps1" -Value $s; `
      + `& "$env:TEMP\\install-agent.ps1" -Server '${base}' -Token '${token.token}'`,
    one_liner: `iwr '${url}' -OutFile "$env:TEMP\\install-agent.ps1"; & "$env:TEMP\\install-agent.ps1" -Server '${base}' -Token '${token.token}'`,
  });
}));

/**
 * Download a ready-to-run installer with the server address and this token
 * already compiled in. Built on demand and cached.
 */
admin.get('/tokens/:id/installer.exe', requireRole('admin'), asyncRoute(async (req, res) => {
  const token = get('SELECT * FROM agent_tokens WHERE id = ?', [req.params.id]);
  if (!token) throw httpError(404, 'Token not found');
  if (!token.active) throw httpError(409, 'That enrolment token has been revoked.');

  const server = (req.query.server || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const exePath = await agentBuild.build({ server, token: token.token });

  logAction({
    actor: actorOf(req), action: 'agent.installer_built', entity_type: 'agent_token',
    entity_id: token.id, entity_label: token.label, details: { server },
  });

  res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
  res.setHeader('Content-Disposition', 'attachment; filename="ITAssetAgent-Setup.exe"');
  res.setHeader('Content-Length', fs.statSync(exePath).size);
  fs.createReadStream(exePath).pipe(res);
}));

/** Whether this portal server can build the .exe at all. */
admin.get('/installer/capability', asyncRoute((req, res) => {
  res.json({ ...agentBuild.capability(), version: agentBuild.AGENT_VERSION });
}));

module.exports = router;
module.exports.admin = admin;
module.exports.AGENT_VERSION = AGENT_VERSION;
