'use strict';

const { all, get, run } = require('../db');
const { logAction } = require('../audit');
const { decrypt } = require('../secrets');
const { httpError } = require('../helpers');

const { expandTarget } = require('./targets');
const discovery = require('./discovery');
const snmp = require('./snmp');
const windows = require('./windows');
const ssh = require('./ssh');
const { ingest, ingestDiscoveryOnly, recordFailure, shortenName } = require('./ingest');

/**
 * Scan orchestration.
 *
 * A run walks four phases. Discovery finds what is alive and guesses what it
 * is; the deep phases then log in with whatever credentials fit. Every phase
 * is optional, so a target can be "just tell me what is on this subnet" or
 * "fully inventory these known machines".
 */

const WINDOWS_BATCH = 12;
const activeRuns = new Map();      // runId -> { cancel(), progress }

/* ------------------------------------------------------------ helpers -- */

function credentialsFor(ids) {
  if (!ids || !ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  return all(`SELECT * FROM scan_credentials WHERE id IN (${placeholders}) AND active = 1`, ids)
    .map((row) => ({
      ...row,
      password: decrypt(row.password),
      snmp_community: decrypt(row.snmp_community) || 'public',
    }));
}

function parseJsonColumn(text, fallback) {
  try {
    const parsed = JSON.parse(text || 'null');
    return parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function updateRun(runId, fields) {
  const columns = Object.keys(fields);
  if (!columns.length) return;
  run(
    `UPDATE scan_runs SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
    [...columns.map((c) => fields[c]), runId]
  );
}

/* --------------------------------------------------------------- run --- */

/**
 * Execute a scan. Resolves when the run finishes; callers that do not want to
 * wait should not await it (the run is tracked in scan_runs either way).
 */
async function runScan({
  hosts, methods, credentials, locationId, targetId = null, targetName = 'Ad-hoc scan',
  actor = 'system', include = ['software', 'updates'], autoAssign = false,
}) {
  const runId = Number(run(
    `INSERT INTO scan_runs (target_id, target_name, methods, status, phase, triggered_by)
     VALUES (?, ?, ?, 'running', 'starting', ?)`,
    [targetId, targetName, JSON.stringify(methods), actor]
  ).lastInsertRowid);

  const controller = new AbortController();
  const state = { created: 0, updated: 0, failed: 0, alive: 0, probed: 0 };
  activeRuns.set(runId, { cancel: () => controller.abort(), state });

  const finish = (status, message) => {
    updateRun(runId, {
      status,
      message: message ? String(message).slice(0, 2000) : null,
      finished_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      progress: 100,
      phase: status === 'cancelled' ? 'cancelled' : 'done',
      hosts_probed: state.probed,
      hosts_alive: state.alive,
      assets_created: state.created,
      assets_updated: state.updated,
      assets_failed: state.failed,
    });
    activeRuns.delete(runId);
  };

  try {
    const winCreds = credentials.filter((c) => c.kind === 'windows');
    const sshCreds = credentials.filter((c) => c.kind === 'ssh');
    const snmpCreds = credentials.filter((c) => c.kind === 'snmp');

    /* ------------------------- phase 1: discovery ---------------------- */
    let alive = [];
    if (methods.includes('discovery')) {
      updateRun(runId, { phase: 'discovery', progress: 1 });
      alive = await discovery.sweep(hosts, {
        signal: controller.signal,
        onProgress: (done, total) => {
          state.probed = done;
          updateRun(runId, {
            hosts_probed: done,
            hosts_alive: alive.length,
            progress: Math.round((done / total) * 40),
            phase: `discovery (${done}/${total})`,
          });
        },
      });
      state.probed = hosts.length;
    } else {
      // Deep scan of an explicit host list without sweeping first.
      alive = hosts.map((host) => ({ host, address: null, hostname: null, openPorts: [] }));
      state.probed = hosts.length;
    }

    state.alive = alive.length;
    updateRun(runId, { hosts_alive: alive.length, progress: 40 });
    if (controller.signal.aborted) { finish('cancelled', 'Cancelled by an administrator'); return { runId, ...state }; }

    /* ---------------------------- phase 2: SNMP ------------------------ */
    if (methods.includes('snmp') && alive.length) {
      updateRun(runId, { phase: 'snmp', progress: 45 });
      const community = snmpCreds.length ? snmpCreds[0].snmp_community : 'public';
      const version = snmpCreds.length ? (snmpCreds[0].snmp_version || '2c') : '2c';
      const port = snmpCreds.length && snmpCreds[0].port ? snmpCreds[0].port : 161;

      for (const entry of alive) {
        if (controller.signal.aborted) break;
        try {
          const info = await snmp.inspect(entry.address || entry.host, { community, version, port, timeoutMs: 2000, retries: 0 });
          if (info) {
            entry.snmp = info;
            entry.snmpDescr = info.sysDescr;
          }
        } catch { /* device simply does not speak SNMP */ }
      }
    }

    /* ------------------- classify and route to deep scans --------------- */
    const windowsHosts = [];
    const sshHosts = [];
    const snmpOnly = [];

    for (const entry of alive) {
      const type = discovery.classify(entry.openPorts || [], entry.hostname, entry.snmpDescr);
      entry.assetType = type;

      if (methods.includes('windows') && (type === 'windows' || !methods.includes('discovery'))) windowsHosts.push(entry);
      else if (methods.includes('ssh') && (type === 'linux' || type === 'mac')) sshHosts.push(entry);
      else snmpOnly.push(entry);
    }

    /* --------------------------- phase 3: Windows ---------------------- */
    if (windowsHosts.length) {
      updateRun(runId, { phase: `windows (0/${windowsHosts.length})`, progress: 50 });
      let done = 0;

      for (let i = 0; i < windowsHosts.length; i += WINDOWS_BATCH) {
        if (controller.signal.aborted) break;
        const batch = windowsHosts.slice(i, i + WINDOWS_BATCH);
        const targets = batch.map((e) => e.address || e.host);

        // Try each Windows credential until one gets in.
        let results = null;
        const attempts = winCreds.length ? winCreds : [{}];
        let lastError = null;

        for (const credential of attempts) {
          try {
            results = await windows.scanBatch(targets, credential, { include });
            if (results.some((r) => r.ok)) break;
            lastError = (results.find((r) => r.error) || {}).error || null;
          } catch (err) {
            lastError = err.message;
          }
        }

        for (const entry of batch) {
          const host = entry.address || entry.host;
          const result = (results || []).find((r) => r.host === host);
          try {
            if (result && result.ok) {
              const outcome = ingest({ ...result, asset_type: 'windows', address: entry.address, hostname: entry.hostname, mac_address: entry.mac, openPorts: entry.openPorts },
                { locationId, runId, method: 'windows', discoveredBy: 'scan', autoAssign, actor });
              if (outcome.created) state.created += 1; else state.updated += 1;
            } else {
              const message = (result && result.error) || lastError || 'No WMI response';
              // Still record the device from what discovery saw.
              if (entry.openPorts && entry.openPorts.length) {
                const outcome = ingestDiscoveryOnly(entry, { locationId, runId, discoveredBy: 'scan' });
                if (outcome.created) state.created += 1; else state.updated += 1;
              }
              recordFailure({ host, error: message, method: 'windows', runId, locationId });
              state.failed += 1;
            }
          } catch (err) {
            recordFailure({ host, error: err.message, method: 'windows', runId, locationId });
            state.failed += 1;
          }
          done += 1;
        }

        updateRun(runId, {
          phase: `windows (${done}/${windowsHosts.length})`,
          progress: 50 + Math.round((done / windowsHosts.length) * 25),
          assets_created: state.created, assets_updated: state.updated, assets_failed: state.failed,
        });
      }
    }

    /* ----------------------------- phase 4: SSH ------------------------ */
    if (sshHosts.length) {
      updateRun(runId, { phase: `ssh (0/${sshHosts.length})`, progress: 78 });
      let done = 0;

      for (const entry of sshHosts) {
        if (controller.signal.aborted) break;
        const host = entry.address || entry.host;
        let scanned = null;
        let lastError = 'No SSH credential matched';

        for (const credential of (sshCreds.length ? sshCreds : [{}])) {
          try {
            scanned = await ssh.scan(host, credential);
            break;
          } catch (err) {
            lastError = err.message;
          }
        }

        try {
          if (scanned) {
            const outcome = ingest({ ...scanned, address: entry.address, hostname: entry.hostname, mac_address: scanned.mac_address || entry.mac, openPorts: entry.openPorts },
              { locationId, runId, method: 'ssh', discoveredBy: 'scan', autoAssign, actor });
            if (outcome.created) state.created += 1; else state.updated += 1;
          } else {
            if (entry.openPorts && entry.openPorts.length) {
              const outcome = ingestDiscoveryOnly(entry, { locationId, runId, discoveredBy: 'scan' });
              if (outcome.created) state.created += 1; else state.updated += 1;
            }
            recordFailure({ host, error: lastError, method: 'ssh', runId, locationId });
            state.failed += 1;
          }
        } catch (err) {
          recordFailure({ host, error: err.message, method: 'ssh', runId, locationId });
          state.failed += 1;
        }

        done += 1;
        updateRun(runId, {
          phase: `ssh (${done}/${sshHosts.length})`,
          progress: 78 + Math.round((done / sshHosts.length) * 12),
          assets_created: state.created, assets_updated: state.updated, assets_failed: state.failed,
        });
      }
    }

    /* ------------------- everything else: record what we saw ------------ */
    updateRun(runId, { phase: 'recording', progress: 92 });
    for (const entry of snmpOnly) {
      if (controller.signal.aborted) break;
      try {
        const enriched = { ...entry };
        if (entry.snmp) {
          enriched.snmp_sysname = entry.snmp.sysName;
          enriched.snmp_descr = entry.snmp.sysDescr;
          enriched.snmp_object_id = entry.snmp.sysObjectID;
          enriched.snmp_contact = entry.snmp.sysContact;
          enriched.snmp_location = entry.snmp.sysLocation;
        }

        const outcome = ingest({
          host: entry.host,
          hostname: entry.hostname,
          address: entry.address,
          asset_type: discovery.classify(entry.openPorts || [], entry.hostname, entry.snmpDescr),
          mac_address: entry.mac,
          openPorts: entry.openPorts || [],
          supplies: entry.snmp ? entry.snmp.supplies : [],
          serial: entry.snmp ? entry.snmp.serial : null,
          system: {
            // shortenName leaves bare IP addresses whole - splitting one on
            // the first dot would name every host on the subnet "192".
            name: (entry.snmp && entry.snmp.sysName)
              || shortenName(entry.hostname)
              || entry.address
              || entry.host,
            serial_number: entry.snmp ? entry.snmp.serial : null,
          },
          snmp_sysname: enriched.snmp_sysname,
          snmp_descr: enriched.snmp_descr,
          snmp_object_id: enriched.snmp_object_id,
          snmp_contact: enriched.snmp_contact,
          snmp_location: enriched.snmp_location,
        }, { locationId, runId, method: entry.snmp ? 'snmp' : 'discovery', discoveredBy: 'scan' });

        if (outcome.created) state.created += 1; else state.updated += 1;
      } catch (err) {
        recordFailure({ host: entry.host, error: err.message, method: 'discovery', runId, locationId });
        state.failed += 1;
      }
    }

    if (controller.signal.aborted) {
      finish('cancelled', 'Cancelled by an administrator');
    } else {
      finish('success',
        `${state.alive} of ${state.probed} host(s) responded. ${state.created} new asset(s), ${state.updated} updated, ${state.failed} could not be scanned.`);
      logAction({
        actor, action: 'scan.run', entity_type: 'scan_run', entity_id: runId, entity_label: targetName,
        details: { ...state, methods },
      });
    }
  } catch (err) {
    finish('failed', err.message);
    logAction({
      actor, action: 'scan.failed', entity_type: 'scan_run', entity_id: runId,
      entity_label: targetName, details: { error: err.message },
    });
    throw err;
  }

  return { runId, ...state };
}

/** Start a run for a saved target, without waiting for it to finish. */
function startTargetScan(targetId, { actor = 'system' } = {}) {
  const target = get('SELECT * FROM scan_targets WHERE id = ?', [targetId]);
  if (!target) throw httpError(404, 'Scan target not found');
  if (!target.enabled) throw httpError(400, `"${target.name}" is disabled.`);

  const methods = parseJsonColumn(target.methods, ['discovery']);
  const credentialIds = parseJsonColumn(target.credential_ids, []);
  const hosts = expandTarget(target.value);

  const locationId = target.location_id
    || (get('SELECT id FROM locations WHERE active = 1 ORDER BY id LIMIT 1') || {}).id;
  if (!locationId) throw httpError(400, 'No active location exists to file discovered assets against.');

  run("UPDATE scan_targets SET last_run_at = datetime('now') WHERE id = ?", [targetId]);

  const promise = runScan({
    hosts, methods,
    credentials: credentialsFor(credentialIds),
    locationId, targetId, targetName: target.name, actor,
    autoAssign: !!target.auto_assign,
  }).catch((err) => {
    console.error(`[scanner] "${target.name}" failed:`, err.message);
  });

  return { hosts: hosts.length, promise };
}

function cancelRun(runId) {
  const active = activeRuns.get(Number(runId));
  if (!active) return false;
  active.cancel();
  return true;
}

const isRunning = (runId) => activeRuns.has(Number(runId));

/* ---------------------------------------------------------- scheduler -- */

let schedulerTimer = null;

/** Run any target whose interval has elapsed. Checked once a minute. */
function tick() {
  let due;
  try {
    due = all(`
      SELECT * FROM scan_targets
       WHERE enabled = 1 AND schedule_minutes > 0
         AND (last_run_at IS NULL
              OR datetime(last_run_at, '+' || schedule_minutes || ' minutes') <= datetime('now'))
    `);
  } catch (err) {
    console.error('[scanner] scheduler query failed:', err.message);
    return;
  }

  for (const target of due) {
    if (activeRuns.size >= 2) break;          // never pile scans on top of each other
    try {
      console.log(`[scanner] Scheduled scan starting: ${target.name}`);
      startTargetScan(target.id, { actor: 'scheduler' });
    } catch (err) {
      console.error(`[scanner] Could not start "${target.name}":`, err.message);
    }
  }
}

function startScheduler() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(tick, 60 * 1000);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
}

function stopScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
}

module.exports = {
  runScan, startTargetScan, cancelRun, isRunning,
  startScheduler, stopScheduler, credentialsFor, parseJsonColumn,
  activeRuns,
};
