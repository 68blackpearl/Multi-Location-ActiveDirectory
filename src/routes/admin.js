'use strict';

const express = require('express');
const { all, get } = require('../db');
const { listAudit } = require('../audit');
const { requireRole, listAccounts, createAccount, updateAccount, deleteAccount } = require('../auth');
const { syncLocation, importJson } = require('../adsync');
const { asyncRoute, httpError, actorOf, parsePaging, parseJson } = require('../helpers');

const router = express.Router();

/* ----------------------------- audit trail ----------------------------- */

router.get('/audit', asyncRoute((req, res) => {
  const { limit, page, offset } = parsePaging(req.query, 100);
  const result = listAudit({
    entity_type: req.query.entity_type,
    entity_id: req.query.entity_id,
    actor: req.query.actor,
    action: req.query.action,
    q: req.query.q,
    limit,
    offset,
  });
  res.json({ ...result, page, limit, pages: Math.max(1, Math.ceil(result.total / limit)) });
}));

/* ---------------------------- portal accounts -------------------------- */

router.get('/accounts', requireRole('admin'), asyncRoute((req, res) => {
  res.json(listAccounts());
}));

router.post('/accounts', requireRole('admin'), asyncRoute((req, res) => {
  res.status(201).json(createAccount(req.body, actorOf(req)));
}));

router.put('/accounts/:id', requireRole('admin'), asyncRoute((req, res) => {
  res.json(updateAccount(Number(req.params.id), req.body, actorOf(req)));
}));

router.delete('/accounts/:id', requireRole('admin'), asyncRoute((req, res) => {
  if (Number(req.params.id) === req.session.user.id) {
    throw httpError(400, 'You cannot delete the account you are signed in with.');
  }
  deleteAccount(Number(req.params.id), actorOf(req));
  res.json({ ok: true });
}));

/* ------------------------------- AD sync ------------------------------- */

router.get('/sync/runs', asyncRoute((req, res) => {
  const { limit, offset } = parsePaging(req.query, 25);
  const rows = all(`
    SELECT s.*, l.name AS location_name, l.code AS location_code
      FROM sync_runs s LEFT JOIN locations l ON l.id = s.location_id
     ORDER BY s.id DESC LIMIT ? OFFSET ?
  `, [limit, offset]);
  res.json({ total: get('SELECT COUNT(*) AS n FROM sync_runs').n, rows });
}));

/** Query AD for one location, or for every sync-enabled location at once. */
router.post('/sync/run', requireRole('admin'), asyncRoute(async (req, res) => {
  const actor = actorOf(req);
  const autoAssign = req.body.autoAssign === true || req.body.autoAssign === 'true';

  const targets = req.body.location_id
    ? [get('SELECT * FROM locations WHERE id = ?', [req.body.location_id])].filter(Boolean)
    : all('SELECT * FROM locations WHERE sync_enabled = 1 AND active = 1');

  if (targets.length === 0) {
    throw httpError(400, req.body.location_id
      ? 'Location not found'
      : 'No location currently has Active Directory sync enabled. Configure a domain controller on the Locations page first.');
  }

  const results = [];
  for (const location of targets) {
    try {
      results.push({ ok: true, ...(await syncLocation(location.id, { actor, autoAssign })) });
    } catch (err) {
      results.push({ ok: false, location: location.name, location_id: location.id, error: err.message });
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  res.status(failed === results.length ? 502 : 200).json({
    ok: failed === 0,
    ran: results.length,
    failed,
    results,
  });
}));

/** Import a JSON file produced by Get-ADInventory.ps1 at a remote site. */
router.post('/sync/import', requireRole('admin'), asyncRoute((req, res) => {
  const locationId = Number(req.body.location_id);
  if (!locationId) throw httpError(400, 'Choose the location this file belongs to');

  let payload = req.body.payload;
  if (typeof payload === 'string') {
    try { payload = parseJson(payload); }
    catch (err) { throw httpError(400, `That file is not valid JSON: ${err.message}`); }
  }
  if (!payload || typeof payload !== 'object') {
    throw httpError(400, 'No inventory data was supplied');
  }

  const autoAssign = req.body.autoAssign === true || req.body.autoAssign === 'true';
  res.json({ ok: true, ...importJson(locationId, payload, { actor: actorOf(req), autoAssign }) });
}));

module.exports = router;
