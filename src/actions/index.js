'use strict';

const { spawn } = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns').promises;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { all, get, run } = require('../db');
const { logAction } = require('../audit');
const { httpError, parseJson } = require('../helpers');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'Invoke-AssetAction.ps1');

const ACTIONS = [
  'reboot', 'shutdown', 'logoff', 'command',
  'services', 'processes', 'service-control', 'kill-process',
];

/** Actions that change the machine, so they need confirmation and auditing. */
const DESTRUCTIVE = new Set(['reboot', 'shutdown', 'logoff', 'command', 'service-control', 'kill-process']);

const BOGUS_HOST = /(^|\.)docker\.internal$|(^|\.)localdomain$|^localhost$|^gateway$/i;

function reachableHost(asset) {
  const candidates = [];
  if (asset.name && asset.domain && !BOGUS_HOST.test(asset.domain)) {
    candidates.push(`${asset.name}.${asset.domain}`);
  }
  if (asset.name) candidates.push(asset.name);
  candidates.push(asset.fqdn, asset.dns_name, asset.ip_address);
  return candidates.find((h) => h && !BOGUS_HOST.test(h)) || null;
}

/**
 * When a connection fails, work out whether DNS is the reason.
 *
 * A machine that moved subnet often keeps a stale A record, so the name the
 * portal connects on resolves somewhere the machine no longer is - while the
 * scan that filled this asset in reached it perfectly well on its real
 * address. The WinRM error for that is unhelpful, so say what we can see.
 */
async function dnsNote(host, asset) {
  if (!host || !asset || !asset.ip_address) return null;
  if (host === asset.ip_address) return null;

  let resolved;
  try {
    resolved = (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch {
    return `"${host}" does not resolve in DNS at all, though the last scan reached this machine at ${asset.ip_address}.`;
  }
  if (resolved.includes(asset.ip_address)) return null;

  return `DNS points "${host}" at ${resolved.join(', ')}, but the last scan reached this machine at `
    + `${asset.ip_address} - the DNS record looks stale, so the connection went to the wrong address.`;
}

function powershellExecutable() {
  return process.env.POWERSHELL_PATH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
}

function runScript(args, timeoutMs) {
  const outFile = path.join(os.tmpdir(), `action-${crypto.randomBytes(6).toString('hex')}.json`);
  const psArgs = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT, '-OutFile', outFile, ...args,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(powershellExecutable(), psArgs, { windowsHide: true });
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`The action timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.on('error', (err) => { clearTimeout(timer); reject(new Error(`Could not start PowerShell: ${err.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let payload = null;
      try {
        if (fs.existsSync(outFile)) payload = parseJson(fs.readFileSync(outFile, 'utf8'));
      } catch (err) {
        return reject(new Error(`Could not read the action result: ${err.message}`));
      } finally {
        fs.rm(outFile, { force: true }, () => {});
      }
      if (!payload) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-5).join('\n');
        return reject(new Error(`The action produced no result (exit ${code}). ${detail}`));
      }
      resolve(Array.isArray(payload) ? payload : [payload]);
    });
  });
}

/**
 * Run an action against a set of assets.
 * Resolves with one result per machine - never throws for a single failure,
 * because "3 of 5 rebooted" is the answer, not an error.
 */
async function runAction({ action, assetIds, command, target, operation, delaySeconds, message, actor }) {
  if (!ACTIONS.includes(action)) throw httpError(400, `Unknown action "${action}"`);
  if (!Array.isArray(assetIds) || !assetIds.length) throw httpError(400, 'Choose at least one machine');
  if (action === 'command' && !String(command || '').trim()) throw httpError(400, 'Enter a command to run');

  const assets = all(`SELECT * FROM assets WHERE id IN (${assetIds.map(() => '?').join(',')})`, assetIds);
  if (!assets.length) throw httpError(404, 'None of those assets exist');

  const reachable = assets.map((a) => ({ asset: a, host: reachableHost(a) })).filter((x) => x.host);
  if (!reachable.length) throw httpError(400, 'None of those machines have a usable name or address.');

  const timeoutMs = (action === 'command' ? 300 : 120) * 1000 * Math.max(1, Math.ceil(reachable.length / 4));

  const args = ['-ComputerName', reachable.map((r) => r.host).join(','), '-Action', action];
  if (command) args.push('-Command', command);
  if (target) args.push('-Target', String(target));
  if (operation) args.push('-Operation', operation);
  if (message) args.push('-Message', message);
  if (delaySeconds !== undefined && delaySeconds !== null) args.push('-DelaySeconds', String(delaySeconds));

  const raw = await runScript(args, timeoutMs);

  const results = await Promise.all(reachable.map(async ({ asset, host }) => {
    const found = raw.find((r) => r.host === host) || {};
    let error = found.error ?? null;

    if (error) {
      const note = await dnsNote(host, asset);
      if (note) error = `${error}\n\n${note}`;
    }

    return {
      asset_id: asset.id,
      asset_name: asset.name,
      host,
      ok: !!found.ok,
      output: found.output ?? null,
      error,
      data: found.data ?? null,
      duration_ms: found.duration_ms ?? null,
      via: found.via ?? null,
    };
  }));

  // Machines with no usable address never got tried; say so rather than
  // leaving them silently missing from the results.
  for (const asset of assets) {
    if (!reachable.some((r) => r.asset.id === asset.id)) {
      results.push({
        asset_id: asset.id, asset_name: asset.name, host: null, ok: false,
        error: 'This asset has no name or address the portal can reach it on.', output: null, data: null,
      });
    }
  }

  if (DESTRUCTIVE.has(action)) {
    logAction({
      actor, action: `asset.${action}`, entity_type: 'asset',
      entity_id: results[0] ? results[0].asset_id : null,
      entity_label: results.map((r) => r.asset_name).slice(0, 5).join(', '),
      details: {
        machines: results.length,
        succeeded: results.filter((r) => r.ok).length,
        command: command || undefined,
        target: target || undefined,
        operation: operation || undefined,
      },
    });
  }

  return results;
}

/* ------------------------------------------------------ wake on LAN ----- */

/**
 * Send a magic packet. Broadcast only reaches the portal server's own subnet -
 * a machine at another site needs its router configured for directed
 * broadcast, which most are not, so we say so rather than pretending.
 */
function wakeOnLan(macAddress, { broadcast = '255.255.255.255', port = 9 } = {}) {
  const hex = String(macAddress || '').replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) throw httpError(400, `"${macAddress}" is not a usable MAC address`);

  const mac = Buffer.from(hex, 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => mac)]);

  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => { socket.close(); reject(err); });
    socket.bind(() => {
      socket.setBroadcast(true);
      socket.send(packet, 0, packet.length, port, broadcast, (err) => {
        socket.close();
        if (err) reject(err); else resolve({ sent: true, mac: hex.match(/../g).join(':').toUpperCase(), broadcast, port });
      });
    });
  });
}

/* --------------------------------------------------- remote shortcuts --- */

/**
 * Build the bits a browser cannot do itself: an .rdp file, and the UNC and
 * MMC commands to paste. The portal deliberately hands these to the
 * administrator's own tools rather than proxying a session.
 */
function remoteShortcuts(asset) {
  const host = reachableHost(asset);
  if (!host) return null;

  const rdp = [
    'screen mode id:i:2',
    'use multimon:i:0',
    'desktopwidth:i:1920',
    'desktopheight:i:1080',
    'session bpp:i:32',
    `full address:s:${host}`,
    'audiomode:i:2',
    'redirectprinters:i:0',
    'redirectclipboard:i:1',
    'autoreconnection enabled:i:1',
    'authentication level:i:2',
    'prompt for credentials:i:1',
    'negotiate security layer:i:1',
  ].join('\r\n');

  return {
    host,
    rdp_file: rdp,
    admin_share: `\\\\${host}\\C$`,
    computer_management: `compmgmt.msc /computer=${host}`,
    event_viewer: `eventvwr.msc /computer=${host}`,
    powershell_session: `Enter-PSSession -ComputerName ${host}`,
  };
}

module.exports = { ACTIONS, runAction, wakeOnLan, remoteShortcuts, reachableHost };
