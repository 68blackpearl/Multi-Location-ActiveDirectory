'use strict';

const express = require('express');
const { all, get } = require('../db');
const { logAction } = require('../audit');
const { requireRole } = require('../auth');
const { asyncRoute, httpError, actorOf } = require('../helpers');
const actions = require('../actions');

const router = express.Router();

function normaliseIds(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(list.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
}

/** What can actually be done to this asset, given what we know about it. */
router.get('/:id/options', asyncRoute((req, res) => {
  const asset = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!asset) throw httpError(404, 'Asset not found');

  const host = actions.reachableHost(asset);
  const isWindows = ['windows', 'server', 'vm'].includes(asset.asset_type);
  const macs = all('SELECT mac_address FROM asset_network WHERE asset_id = ? AND mac_address IS NOT NULL', [asset.id])
    .map((r) => r.mac_address);
  const mac = asset.mac_address || macs[0] || null;

  res.json({
    host,
    reachable: !!host,
    is_windows: isWindows,
    mac_address: mac,
    can: {
      power: isWindows && !!host,
      wake: !!mac,
      command: isWindows && !!host,
      services: isWindows && !!host,
      processes: isWindows && !!host,
      rescan: !!host,
      deploy: isWindows && !!host,
    },
    shortcuts: actions.remoteShortcuts(asset),
    // Said plainly so nobody wonders why a button is greyed out.
    notes: [
      host ? null : 'This asset has no name or address the portal can reach it on.',
      isWindows ? null : 'Remote actions are Windows-only.',
      mac ? null : 'No MAC address is recorded, so Wake-on-LAN is unavailable. Scan the machine while it is on.',
    ].filter(Boolean),
  });
}));

/** Power, command, service and process actions. */
router.post('/run', requireRole('admin'), asyncRoute(async (req, res) => {
  const assetIds = normaliseIds(req.body.asset_ids);
  const results = await actions.runAction({
    action: req.body.action,
    assetIds,
    command: req.body.command,
    target: req.body.target,
    operation: req.body.operation,
    delaySeconds: req.body.delay_seconds,
    message: req.body.message,
    actor: actorOf(req),
  });

  res.json({
    ok: results.every((r) => r.ok),
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  });
}));

/** Read-only live views, allowed for editors as well as admins. */
router.post('/inspect', requireRole('editor'), asyncRoute(async (req, res) => {
  const action = req.body.action;
  if (!['services', 'processes'].includes(action)) {
    throw httpError(400, 'Only "services" and "processes" can be inspected');
  }
  const results = await actions.runAction({
    action, assetIds: normaliseIds(req.body.asset_ids), actor: actorOf(req),
  });
  res.json({ ok: results.every((r) => r.ok), results });
}));

/** Wake-on-LAN. */
router.post('/wake', requireRole('admin'), asyncRoute(async (req, res) => {
  const assetIds = normaliseIds(req.body.asset_ids);
  if (!assetIds.length) throw httpError(400, 'Choose at least one machine');

  const results = [];
  for (const id of assetIds) {
    const asset = get('SELECT * FROM assets WHERE id = ?', [id]);
    if (!asset) continue;

    const mac = asset.mac_address
      || (get('SELECT mac_address FROM asset_network WHERE asset_id = ? AND mac_address IS NOT NULL LIMIT 1', [id]) || {}).mac_address;

    if (!mac) {
      results.push({ asset_id: id, asset_name: asset.name, ok: false, error: 'No MAC address recorded for this machine.' });
      continue;
    }
    try {
      const sent = await actions.wakeOnLan(mac, { broadcast: req.body.broadcast });
      results.push({ asset_id: id, asset_name: asset.name, ok: true, output: `Magic packet sent to ${sent.mac}.` });
    } catch (err) {
      results.push({ asset_id: id, asset_name: asset.name, ok: false, error: err.message });
    }
  }

  logAction({
    actor: actorOf(req), action: 'asset.wake', entity_type: 'asset',
    entity_label: results.map((r) => r.asset_name).join(', '),
    details: { machines: results.length, sent: results.filter((r) => r.ok).length },
  });

  res.json({
    ok: results.every((r) => r.ok),
    results,
    note: 'A magic packet only crosses the portal server\'s own subnet unless your routers forward directed broadcasts.',
  });
}));

/** An .rdp file for the browser to download. */
router.get('/:id/rdp', asyncRoute((req, res) => {
  const asset = get('SELECT * FROM assets WHERE id = ?', [req.params.id]);
  if (!asset) throw httpError(404, 'Asset not found');

  const shortcuts = actions.remoteShortcuts(asset);
  if (!shortcuts) throw httpError(400, 'This asset has no name or address to connect to');

  res.setHeader('Content-Type', 'application/x-rdp');
  res.setHeader('Content-Disposition', `attachment; filename="${asset.name}.rdp"`);
  res.send(shortcuts.rdp_file);
}));

module.exports = router;
