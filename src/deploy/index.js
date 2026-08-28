'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { all, get, run, getSetting, setSetting } = require('../db');
const { logAction } = require('../audit');
const { httpError, parseJson } = require('../helpers');
const { DATA_DIR } = require('../db');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'Invoke-Deployment.ps1');
const PACKAGE_DIR = path.join(DATA_DIR, 'packages');

if (!fs.existsSync(PACKAGE_DIR)) fs.mkdirSync(PACKAGE_DIR, { recursive: true });

const BATCH = 8;
const activeJobs = new Map();

/** File types we are willing to push to a machine. */
const ALLOWED_KINDS = {
  '.msi': 'msi',
  '.exe': 'exe',
  '.msu': 'msu',
  '.msp': 'msp',
  '.ps1': 'ps1',
  '.bat': 'bat',
  '.cmd': 'cmd',
};

function kindFor(filename) {
  return ALLOWED_KINDS[path.extname(String(filename)).toLowerCase()] || null;
}

/** Silent-install switches that suit a given package type. */
function defaultInstallArgs(kind) {
  return kind === 'msi' ? '/qn /norestart' : '';
}

function powershellExecutable() {
  return process.env.POWERSHELL_PATH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
}

/* ------------------------------------------------------- package share -- */

/**
 * A share is an alternative to uploading: point the portal at a folder that
 * already holds your installers (a UNC path, or a local one) and deploy
 * straight from it. The portal must be able to read it as the account it
 * runs under.
 */
const SHARE_KEY = 'package_share';

function getShare() {
  return getSetting(SHARE_KEY, { path: null, enabled: false });
}

function shareStatus() {
  const share = getShare();
  if (!share.path) return { ...share, reachable: false, reason: 'No share configured' };
  try {
    const stat = fs.statSync(share.path);
    if (!stat.isDirectory()) return { ...share, reachable: false, reason: 'That path is not a folder' };
    fs.readdirSync(share.path);
    return { ...share, reachable: true, reason: null };
  } catch (err) {
    return { ...share, reachable: false, reason: err.code === 'EPERM' || err.code === 'EACCES'
      ? `Access denied. The portal runs as ${process.env.USERDOMAIN || ''}\\${process.env.USERNAME || 'its service account'}, which needs read access to that share.`
      : err.message };
  }
}

function setShare({ sharePath, enabled, actor }) {
  const cleaned = sharePath ? String(sharePath).trim().replace(/[\\/]+$/, '') : null;
  if (cleaned) {
    // Fail loudly at configuration time rather than at deploy time.
    let stat;
    try {
      stat = fs.statSync(cleaned);
    } catch (err) {
      throw httpError(400, `The portal cannot reach "${cleaned}": ${err.message}`);
    }
    if (!stat.isDirectory()) throw httpError(400, `"${cleaned}" is not a folder`);
    try {
      fs.readdirSync(cleaned);
    } catch (err) {
      throw httpError(400, `The portal cannot list "${cleaned}": ${err.message}`);
    }
  }

  const value = { path: cleaned, enabled: cleaned ? enabled !== false : false };
  setSetting(SHARE_KEY, value, actor);
  logAction({ actor, action: 'share.configure', entity_type: 'setting', entity_label: cleaned || '(cleared)' });
  return shareStatus();
}

/** List deployable files sitting on the share. */
function browseShare(subPath = '') {
  const share = getShare();
  if (!share.path || !share.enabled) throw httpError(400, 'No package share is configured');

  // Keep browsing inside the share - a "../.." in the request must not walk
  // the portal server's whole filesystem.
  const root = path.resolve(share.path);
  const target = path.resolve(root, subPath || '');
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw httpError(400, 'That path is outside the configured share');
  }

  let entries;
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch (err) {
    throw httpError(400, `Could not read "${target}": ${err.message}`);
  }

  const folders = [];
  const files = [];
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      folders.push({ name: entry.name, path: path.relative(root, full) });
      continue;
    }
    const kind = kindFor(entry.name);
    if (!kind) continue;
    let size = null;
    try { size = fs.statSync(full).size; } catch { /* unreadable, still list it */ }
    files.push({ name: entry.name, path: path.relative(root, full), kind, size_bytes: size });
  }

  return {
    root,
    path: path.relative(root, target),
    parent: target === root ? null : path.relative(root, path.dirname(target)),
    folders: folders.sort((a, b) => a.name.localeCompare(b.name)),
    files: files.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Register a file already on the share as a package, without copying it. */
function linkSharePackage({ relativePath, name, version, publisher, installArgs, detectName, notes, actor }) {
  const share = getShare();
  if (!share.path || !share.enabled) throw httpError(400, 'No package share is configured');

  const root = path.resolve(share.path);
  const full = path.resolve(root, relativePath || '');
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw httpError(400, 'That path is outside the configured share');
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    throw httpError(404, `"${relativePath}" is not a file on the share`);
  }

  const originalName = path.basename(full);
  const kind = kindFor(originalName);
  if (!kind) throw httpError(400, `"${originalName}" is not a deployable file type`);

  const size = fs.statSync(full).size;
  const info = run(
    `INSERT INTO packages (name, version, publisher, file_name, original_name, kind,
                           size_bytes, sha256, install_args, detect_name, notes, uploaded_by, source, share_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'share', ?)`,
    [
      name || path.parse(originalName).name, version ?? null, publisher ?? null,
      originalName, originalName, kind, size,
      installArgs ?? defaultInstallArgs(kind), detectName ?? null, notes ?? null, actor,
      path.relative(root, full),
    ]
  );

  const id = Number(info.lastInsertRowid);
  logAction({
    actor, action: 'package.link', entity_type: 'package', entity_id: id,
    entity_label: originalName, details: { share: root, relativePath },
  });
  return get('SELECT * FROM packages WHERE id = ?', [id]);
}

/* ------------------------------------------------------------ packages -- */

/** Where the installer actually lives - uploaded copy, or out on the share. */
function packagePath(pkg) {
  if (pkg.source === 'share' && pkg.share_path) {
    const share = getShare();
    if (!share.path) return path.join(PACKAGE_DIR, pkg.file_name);
    return path.resolve(share.path, pkg.share_path);
  }
  return path.join(PACKAGE_DIR, pkg.file_name);
}

function listPackages() {
  return all(`
    SELECT p.*,
           (SELECT COUNT(*) FROM deployments d WHERE d.package_id = p.id) AS deployment_count
      FROM packages p ORDER BY p.created_at DESC
  `).map((p) => ({ ...p, exists: fs.existsSync(packagePath(p)) }));
}

function createPackage({ originalName, storedName, sizeBytes, sha256, name, version, publisher, installArgs, uninstallArgs, detectName, notes, actor }) {
  const kind = kindFor(originalName);
  if (!kind) {
    throw httpError(400, `"${originalName}" is not a deployable file. Allowed: ${Object.keys(ALLOWED_KINDS).join(', ')}`);
  }

  const info = run(
    `INSERT INTO packages (name, version, publisher, file_name, original_name, kind,
                           size_bytes, sha256, install_args, uninstall_args, detect_name, notes, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      name || path.parse(originalName).name, version ?? null, publisher ?? null,
      storedName, originalName, kind, sizeBytes ?? null, sha256 ?? null,
      installArgs ?? defaultInstallArgs(kind), uninstallArgs ?? null,
      detectName ?? null, notes ?? null, actor,
    ]
  );

  const id = Number(info.lastInsertRowid);
  logAction({
    actor, action: 'package.upload', entity_type: 'package', entity_id: id,
    entity_label: originalName, details: { kind, sizeBytes, sha256 },
  });
  return get('SELECT * FROM packages WHERE id = ?', [id]);
}

function deletePackage(id, actor) {
  const pkg = get('SELECT * FROM packages WHERE id = ?', [id]);
  if (!pkg) throw httpError(404, 'Package not found');

  // Only ever delete a file the portal itself stored. A package linked from
  // the share is somebody else's file - unlink it, do not destroy it.
  if (pkg.source !== 'share') {
    try { fs.rmSync(packagePath(pkg), { force: true }); } catch { /* already gone */ }
  }
  run('DELETE FROM packages WHERE id = ?', [id]);
  logAction({
    actor, action: 'package.delete', entity_type: 'package', entity_id: id,
    entity_label: pkg.original_name, details: { source: pkg.source, fileRemoved: pkg.source !== 'share' },
  });
}

/* ---------------------------------------------------------- uninstall --- */

/**
 * Work out how to remove a title from one machine.
 *
 * Prefers the product's own quiet uninstall command, then an MSI product code
 * (always silenceable), and finally the plain uninstall string - which for
 * some vendors opens a window, so we say so rather than pretending.
 */
function uninstallCommandFor(software) {
  if (software.quiet_uninstall_string) {
    return { command: software.quiet_uninstall_string, silent: true, extra: '' };
  }
  if (software.product_code) {
    return { command: `MsiExec.exe /X${software.product_code}`, silent: true, extra: '/qn /norestart' };
  }
  if (software.uninstall_string) {
    const isMsi = /msiexec/i.test(software.uninstall_string);
    return {
      command: software.uninstall_string,
      silent: isMsi,
      extra: isMsi ? '/qn /norestart' : '',
    };
  }
  return null;
}

/* ------------------------------------------------------------- runner --- */

function runDeploymentScript({ hosts, action, sourceFile, args, command, timeoutSeconds = 900 }) {
  const outFile = path.join(os.tmpdir(), `deploy-${crypto.randomBytes(6).toString('hex')}.json`);

  const psArgs = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT,
    '-ComputerName', hosts.join(','),
    '-Action', action,
    '-OutFile', outFile,
    '-TimeoutSeconds', String(timeoutSeconds),
  ];
  if (sourceFile) psArgs.push('-SourceFile', sourceFile);
  if (args) psArgs.push('-Arguments', args);
  if (command) psArgs.push('-Command', command);

  return new Promise((resolve, reject) => {
    const child = spawn(powershellExecutable(), psArgs, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });

    // Give the whole batch room beyond the per-machine timeout.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`The deployment batch timed out after ${timeoutSeconds * hosts.length}s`));
    }, (timeoutSeconds * hosts.length + 60) * 1000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not start PowerShell: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      let payload = null;
      try {
        if (fs.existsSync(outFile)) payload = parseJson(fs.readFileSync(outFile, 'utf8'));
      } catch (err) {
        return reject(new Error(`Could not read the deployment result: ${err.message}`));
      } finally {
        fs.rm(outFile, { force: true }, () => {});
      }
      if (!payload) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-6).join('\n');
        return reject(new Error(`The deployment produced no result (exit ${code}). ${detail}`));
      }
      resolve(Array.isArray(payload) ? payload : [payload]);
    });
  });
}

/* --------------------------------------------------------------- jobs --- */

/*
 * Names that are never the machine we mean. Docker Desktop and WSL inject
 * "gateway.docker.internal" as a host's own reverse-DNS name, which a
 * discovery sweep dutifully records - and PowerShell remoting then fails
 * trying to resolve it.
 */
const BOGUS_HOST = /(^|\.)docker\.internal$|(^|\.)localdomain$|^localhost$|^gateway$/i;

/**
 * The best name to open a remoting session on.
 *
 * Kerberos needs a real name, not an address - connecting by IP forces NTLM,
 * which many domains refuse - so a domain machine's FQDN comes first, then its
 * short name, and an IP address only as a last resort.
 */
function reachableHost(asset) {
  const candidates = [];
  if (asset.name && asset.domain && !BOGUS_HOST.test(asset.domain)) {
    candidates.push(`${asset.name}.${asset.domain}`);
  }
  if (asset.name) candidates.push(asset.name);
  candidates.push(asset.fqdn, asset.dns_name, asset.ip_address);

  return candidates.find((host) => host && !BOGUS_HOST.test(host)) || null;
}

/**
 * Start an install or uninstall across a set of assets.
 * Returns as soon as the job row exists; the UI polls it for progress.
 */
function startDeployment({ action, assetIds, packageId = null, softwareName = null, extraArgs = null, actor }) {
  if (!['install', 'uninstall'].includes(action)) throw httpError(400, 'Action must be install or uninstall');
  if (!Array.isArray(assetIds) || !assetIds.length) throw httpError(400, 'Choose at least one machine');

  const assets = all(
    `SELECT * FROM assets WHERE id IN (${assetIds.map(() => '?').join(',')})`,
    assetIds
  );
  if (!assets.length) throw httpError(404, 'None of those assets exist');

  const unreachable = assets.filter((a) => !reachableHost(a));
  if (unreachable.length === assets.length) {
    throw httpError(400, 'None of those machines have an address or name to reach them on.');
  }

  let pkg = null;
  let command = null;
  let label = softwareName;

  if (action === 'install') {
    pkg = get('SELECT * FROM packages WHERE id = ?', [packageId]);
    if (!pkg) throw httpError(404, 'Package not found');
    if (!fs.existsSync(packagePath(pkg))) {
      throw httpError(409, `The uploaded file for "${pkg.name}" is missing from ${PACKAGE_DIR}.`);
    }
    label = pkg.name;
    command = `${pkg.original_name} ${extraArgs ?? pkg.install_args ?? ''}`.trim();
  } else {
    if (!softwareName) throw httpError(400, 'Which software should be removed?');
  }

  const info = run(
    `INSERT INTO deployments (action, package_id, package_name, software_name, command,
                              target_count, requested_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [action, pkg ? pkg.id : null, pkg ? pkg.name : null, softwareName, command, assets.length, actor]
  );
  const deploymentId = Number(info.lastInsertRowid);

  for (const asset of assets) {
    run(
      `INSERT INTO deployment_targets (deployment_id, asset_id, asset_name, host, status)
       VALUES (?, ?, ?, ?, 'pending')`,
      [deploymentId, asset.id, asset.name, reachableHost(asset)]
    );
  }

  logAction({
    actor, action: `deployment.${action}`, entity_type: 'deployment', entity_id: deploymentId,
    entity_label: label, details: { targets: assets.map((a) => a.name), package: pkg ? pkg.original_name : null, softwareName },
  });

  const promise = execute(deploymentId, { action, assets, pkg, softwareName, extraArgs, actor })
    .catch((err) => {
      console.error(`[deploy] job ${deploymentId} failed:`, err.message);
      finish(deploymentId, 'failed', err.message);
    });

  activeJobs.set(deploymentId, promise);
  promise.finally(() => activeJobs.delete(deploymentId));

  return { deploymentId, targets: assets.length };
}

async function execute(deploymentId, { action, assets, pkg, extraArgs, softwareName, actor }) {
  let succeeded = 0;
  let failed = 0;
  let done = 0;

  const update = () => run(
    `UPDATE deployments SET succeeded = ?, failed = ?, progress = ? WHERE id = ?`,
    [succeeded, failed, Math.round((done / assets.length) * 100), deploymentId]
  );

  /*
   * Uninstall commands differ per machine - the same title can carry a
   * different product code on each - so those run one at a time, while an
   * install of one package can go out in batches.
   */
  if (action === 'uninstall') {
    for (const asset of assets) {
      const host = reachableHost(asset);
      const target = get(
        'SELECT id FROM deployment_targets WHERE deployment_id = ? AND asset_id = ?',
        [deploymentId, asset.id]
      );

      const software = get(
        `SELECT * FROM asset_software WHERE asset_id = ? AND name = ? COLLATE NOCASE LIMIT 1`,
        [asset.id, softwareName]
      );

      if (!software) {
        markTarget(target.id, { status: 'skipped', error: `"${softwareName}" is not recorded as installed on this machine.` });
        failed += 1; done += 1; update();
        continue;
      }

      const plan = uninstallCommandFor(software);
      if (!plan) {
        markTarget(target.id, { status: 'failed', error: 'No uninstall command was recorded for that product. Re-scan the machine, or remove it by hand.' });
        failed += 1; done += 1; update();
        continue;
      }

      run("UPDATE deployment_targets SET status = 'running', started_at = datetime('now'), command = ? WHERE id = ?",
        [`${plan.command} ${plan.extra}`.trim(), target.id]);

      try {
        const [result] = await runDeploymentScript({
          hosts: [host], action: 'uninstall',
          command: plan.command,
          args: [plan.extra, extraArgs].filter(Boolean).join(' '),
        });
        applyResult(target.id, result);
        if (result.ok) succeeded += 1; else failed += 1;
      } catch (err) {
        markTarget(target.id, { status: 'failed', error: err.message });
        failed += 1;
      }
      done += 1;
      update();
    }
  } else {
    const sourceFile = packagePath(pkg);
    const args = extraArgs ?? pkg.install_args ?? defaultInstallArgs(pkg.kind);

    for (let i = 0; i < assets.length; i += BATCH) {
      const batch = assets.slice(i, i + BATCH);
      const hosts = batch.map(reachableHost);

      for (const asset of batch) {
        const target = get('SELECT id FROM deployment_targets WHERE deployment_id = ? AND asset_id = ?', [deploymentId, asset.id]);
        run("UPDATE deployment_targets SET status = 'running', started_at = datetime('now'), command = ? WHERE id = ?",
          [`${pkg.original_name} ${args}`.trim(), target.id]);
      }

      let results = [];
      try {
        results = await runDeploymentScript({ hosts, action: 'install', sourceFile, args });
      } catch (err) {
        for (const asset of batch) {
          const target = get('SELECT id FROM deployment_targets WHERE deployment_id = ? AND asset_id = ?', [deploymentId, asset.id]);
          markTarget(target.id, { status: 'failed', error: err.message });
          failed += 1; done += 1;
        }
        update();
        continue;
      }

      for (const asset of batch) {
        const host = reachableHost(asset);
        const target = get('SELECT id FROM deployment_targets WHERE deployment_id = ? AND asset_id = ?', [deploymentId, asset.id]);
        const result = results.find((r) => r.host === host);
        if (result) {
          applyResult(target.id, result);
          if (result.ok) succeeded += 1; else failed += 1;
        } else {
          markTarget(target.id, { status: 'failed', error: 'The deployment returned no result for this machine.' });
          failed += 1;
        }
        done += 1;
      }
      update();
    }
  }

  const status = failed === 0 ? 'success' : (succeeded === 0 ? 'failed' : 'partial');
  finish(deploymentId, status,
    `${succeeded} of ${assets.length} machine(s) succeeded${failed ? `, ${failed} failed` : ''}.`);

  logAction({
    actor, action: `deployment.finished`, entity_type: 'deployment', entity_id: deploymentId,
    entity_label: pkg ? pkg.name : softwareName, details: { status, succeeded, failed },
  });
}

function applyResult(targetId, result) {
  markTarget(targetId, {
    status: result.ok ? 'success' : 'failed',
    exit_code: result.exit_code ?? null,
    output: result.output ?? null,
    error: result.error ?? null,
    command: result.command ?? null,
    duration_ms: result.duration_ms ?? null,
  });
}

function markTarget(targetId, fields) {
  const columns = Object.keys(fields);
  run(
    `UPDATE deployment_targets
        SET ${columns.map((c) => `${c} = ?`).join(', ')}, finished_at = datetime('now')
      WHERE id = ?`,
    [...columns.map((c) => fields[c]), targetId]
  );
}

function finish(deploymentId, status, message) {
  run(
    `UPDATE deployments SET status = ?, message = ?, progress = 100, finished_at = datetime('now') WHERE id = ?`,
    [status, message ? String(message).slice(0, 2000) : null, deploymentId]
  );
}

/* -------------------------------------------------------------- reads --- */

function getDeployment(id) {
  const row = get('SELECT * FROM deployments WHERE id = ?', [id]);
  if (!row) throw httpError(404, 'Deployment not found');
  return {
    ...row,
    running: activeJobs.has(Number(id)),
    targets: all('SELECT * FROM deployment_targets WHERE deployment_id = ? ORDER BY asset_name', [id]),
  };
}

function listDeployments({ limit = 25, offset = 0 } = {}) {
  const rows = all(
    'SELECT * FROM deployments ORDER BY id DESC LIMIT ? OFFSET ?',
    [limit, offset]
  ).map((d) => ({ ...d, running: activeJobs.has(d.id) }));
  return { total: get('SELECT COUNT(*) AS n FROM deployments').n, rows };
}

module.exports = {
  PACKAGE_DIR, ALLOWED_KINDS,
  kindFor, defaultInstallArgs, packagePath,
  listPackages, createPackage, deletePackage,
  uninstallCommandFor,
  startDeployment, getDeployment, listDeployments,
  getShare, setShare, shareStatus, browseShare, linkSharePackage,
};
