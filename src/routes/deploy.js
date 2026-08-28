'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { all, get } = require('../db');
const { requireRole } = require('../auth');
const { asyncRoute, httpError, actorOf, parsePaging } = require('../helpers');
const deploy = require('../deploy');

const router = express.Router();

const MAX_UPLOAD_BYTES = Number(process.env.MAX_PACKAGE_BYTES) || 2 * 1024 * 1024 * 1024;

/* ------------------------------------------------------------ packages -- */

router.get('/packages', asyncRoute((req, res) => {
  res.json(deploy.listPackages());
}));

/**
 * Upload a package.
 *
 * The body is streamed straight to disk rather than buffered - an installer
 * can be hundreds of megabytes, and holding that in memory to satisfy a JSON
 * body parser would be silly. Metadata rides along in the query string.
 */
router.post('/packages', requireRole('admin'), (req, res, next) => {
  const originalName = path.basename(String(req.query.filename || '')).trim();
  if (!originalName) {
    return next(httpError(400, 'A filename is required'));
  }

  const kind = deploy.kindFor(originalName);
  if (!kind) {
    return next(httpError(400,
      `"${originalName}" is not a deployable file. Allowed types: ${Object.keys(deploy.ALLOWED_KINDS).join(', ')}`));
  }

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    return next(httpError(413, `That file is larger than the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit.`));
  }

  const storedName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(originalName)}`;
  const target = path.join(deploy.PACKAGE_DIR, storedName);
  const stream = fs.createWriteStream(target);
  const hash = crypto.createHash('sha256');

  let written = 0;
  let aborted = false;

  const abort = (err) => {
    if (aborted) return;
    aborted = true;
    stream.destroy();
    fs.rm(target, { force: true }, () => {});
    next(err);
  };

  req.on('data', (chunk) => {
    written += chunk.length;
    if (written > MAX_UPLOAD_BYTES) {
      abort(httpError(413, `That file is larger than the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit.`));
      return;
    }
    hash.update(chunk);
  });

  req.on('error', (err) => abort(httpError(400, `Upload failed: ${err.message}`)));
  stream.on('error', (err) => abort(httpError(500, `Could not save the package: ${err.message}`)));

  req.pipe(stream);

  stream.on('finish', () => {
    if (aborted) return;
    if (written === 0) {
      return abort(httpError(400, 'The uploaded file was empty.'));
    }
    try {
      const pkg = deploy.createPackage({
        originalName,
        storedName,
        sizeBytes: written,
        sha256: hash.digest('hex'),
        name: req.query.name,
        version: req.query.version,
        publisher: req.query.publisher,
        installArgs: req.query.install_args,
        uninstallArgs: req.query.uninstall_args,
        detectName: req.query.detect_name,
        notes: req.query.notes,
        actor: actorOf(req),
      });
      res.status(201).json(pkg);
    } catch (err) {
      abort(err);
    }
  });
});

router.put('/packages/:id', requireRole('admin'), asyncRoute((req, res) => {
  const pkg = get('SELECT * FROM packages WHERE id = ?', [req.params.id]);
  if (!pkg) throw httpError(404, 'Package not found');

  const { run } = require('../db');
  const fields = ['name', 'version', 'publisher', 'install_args', 'uninstall_args', 'detect_name', 'notes'];
  const changes = {};
  for (const f of fields) {
    if (req.body[f] !== undefined) changes[f] = req.body[f] === '' ? null : req.body[f];
  }
  const columns = Object.keys(changes);
  if (columns.length) {
    run(`UPDATE packages SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
      [...columns.map((c) => changes[c]), pkg.id]);
  }
  res.json(get('SELECT * FROM packages WHERE id = ?', [pkg.id]));
}));

router.delete('/packages/:id', requireRole('admin'), asyncRoute((req, res) => {
  deploy.deletePackage(Number(req.params.id), actorOf(req));
  res.json({ ok: true });
}));

/* ------------------------------------------------------- package share -- */

router.get('/share', asyncRoute((req, res) => {
  res.json(deploy.shareStatus());
}));

router.put('/share', requireRole('admin'), asyncRoute((req, res) => {
  res.json(deploy.setShare({
    sharePath: req.body.path,
    enabled: req.body.enabled,
    actor: actorOf(req),
  }));
}));

router.get('/share/browse', requireRole('admin'), asyncRoute((req, res) => {
  res.json(deploy.browseShare(req.query.path || ''));
}));

/** Register a file that is already on the share, without copying it in. */
router.post('/share/link', requireRole('admin'), asyncRoute((req, res) => {
  if (!req.body.path) throw httpError(400, 'Choose a file on the share');
  res.status(201).json(deploy.linkSharePackage({
    relativePath: req.body.path,
    name: req.body.name,
    version: req.body.version,
    publisher: req.body.publisher,
    installArgs: req.body.install_args,
    detectName: req.body.detect_name,
    notes: req.body.notes,
    actor: actorOf(req),
  }));
}));

/* --------------------------------------------------------- deployments -- */

router.get('/', asyncRoute((req, res) => {
  const { limit, offset } = parsePaging(req.query, 25);
  res.json(deploy.listDeployments({ limit, offset }));
}));

/** Install a package on one or more machines. */
router.post('/install', requireRole('admin'), asyncRoute((req, res) => {
  const assetIds = normaliseIds(req.body.asset_ids);
  const result = deploy.startDeployment({
    action: 'install',
    assetIds,
    packageId: Number(req.body.package_id),
    extraArgs: req.body.args || null,
    actor: actorOf(req),
  });
  res.status(202).json({ ok: true, ...result });
}));

/** Remove a title from one or more machines. */
router.post('/uninstall', requireRole('admin'), asyncRoute((req, res) => {
  const assetIds = normaliseIds(req.body.asset_ids);
  const result = deploy.startDeployment({
    action: 'uninstall',
    assetIds,
    softwareName: req.body.software_name,
    extraArgs: req.body.args || null,
    actor: actorOf(req),
  });
  res.status(202).json({ ok: true, ...result });
}));

/**
 * What would an uninstall actually run? Shown in the confirmation dialog so
 * nobody fires off a command they have not seen.
 */
router.get('/uninstall/preview', asyncRoute((req, res) => {
  const name = req.query.software_name;
  const assetIds = normaliseIds(req.query.asset_ids);
  if (!name) throw httpError(400, 'A software name is required');
  if (!assetIds.length) throw httpError(400, 'Choose at least one machine');

  const rows = assetIds.map((assetId) => {
    const asset = get('SELECT id, name, ip_address, fqdn, dns_name FROM assets WHERE id = ?', [assetId]);
    if (!asset) return null;
    const software = get(
      'SELECT * FROM asset_software WHERE asset_id = ? AND name = ? COLLATE NOCASE LIMIT 1',
      [assetId, name]
    );
    if (!software) {
      return { asset_id: assetId, asset_name: asset.name, installed: false, command: null, silent: null };
    }
    const plan = deploy.uninstallCommandFor(software);
    return {
      asset_id: assetId,
      asset_name: asset.name,
      installed: true,
      version: software.version,
      command: plan ? `${plan.command} ${plan.extra}`.trim() : null,
      silent: plan ? plan.silent : null,
    };
  }).filter(Boolean);

  res.json({
    software_name: name,
    rows,
    interactive: rows.filter((r) => r.installed && r.silent === false).map((r) => r.asset_name),
    missing: rows.filter((r) => !r.installed).map((r) => r.asset_name),
    unknown: rows.filter((r) => r.installed && !r.command).map((r) => r.asset_name),
  });
}));

/** Every machine that has a given title - the target picker for an uninstall. */
router.get('/software-targets', asyncRoute((req, res) => {
  const name = req.query.software_name;
  if (!name) throw httpError(400, 'A software name is required');

  res.json(all(`
    SELECT a.id, a.name, a.asset_type, a.ip_address, a.os, a.status,
           l.code AS location_code, s.version,
           u.display_name AS assigned_to
      FROM asset_software s
      JOIN assets a ON a.id = s.asset_id
      JOIN locations l ON l.id = a.location_id
      LEFT JOIN assignments asg ON asg.asset_id = a.id AND asg.end_date IS NULL
      LEFT JOIN users u ON u.id = asg.user_id
     WHERE s.name = ? COLLATE NOCASE
     ORDER BY a.name
  `, [name]));
}));

/** Candidate machines for an install: scanned Windows assets. */
router.get('/install-targets', asyncRoute((req, res) => {
  const q = req.query.q ? `%${req.query.q}%` : null;
  const packageId = req.query.package_id ? Number(req.query.package_id) : null;
  const pkg = packageId ? get('SELECT * FROM packages WHERE id = ?', [packageId]) : null;
  const detect = pkg && (pkg.detect_name || pkg.name);

  res.json(all(`
    SELECT a.id, a.name, a.asset_type, a.ip_address, a.os, a.status,
           l.code AS location_code,
           u.display_name AS assigned_to,
           (SELECT s.version FROM asset_software s
             WHERE s.asset_id = a.id AND s.name LIKE ? COLLATE NOCASE LIMIT 1) AS installed_version
      FROM assets a
      JOIN locations l ON l.id = a.location_id
      LEFT JOIN assignments asg ON asg.asset_id = a.id AND asg.end_date IS NULL
      LEFT JOIN users u ON u.id = asg.user_id
     WHERE a.asset_type IN ('windows', 'server', 'vm')
       AND a.status <> 'retired'
       ${q ? 'AND (a.name LIKE ? OR a.ip_address LIKE ? OR u.display_name LIKE ?)' : ''}
     ORDER BY a.name
     LIMIT 500
  `, detect ? [`%${detect}%`, ...(q ? [q, q, q] : [])] : [' ', ...(q ? [q, q, q] : [])]));
}));

/*
 * Registered last, on purpose: "/:id" would otherwise swallow every named
 * route above it, so /install-targets would be read as deployment id
 * "install-targets" and 404.
 */
router.get('/:id', asyncRoute((req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw httpError(404, `No such endpoint: /api/deploy/${req.params.id}`);
  res.json(deploy.getDeployment(id));
}));

function normaliseIds(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(list.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
}

module.exports = router;
