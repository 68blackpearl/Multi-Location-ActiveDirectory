'use strict';

const { all, get, run, transaction } = require('../db');
const { parseLocked, today } = require('../helpers');
const { lookupVendor } = require('./oui');

/**
 * Turning a scan result into rows.
 *
 * The rule that matters: a scan never overwrites a field an administrator has
 * edited by hand. Those fields are pinned in locked_fields exactly as they are
 * for Active Directory sync, so both data sources defer to a human.
 */

const CHILD_TABLES = [
  'asset_disks', 'asset_memory', 'asset_processors', 'asset_network',
  'asset_video', 'asset_monitors', 'asset_software', 'asset_updates',
  'asset_services', 'asset_shares', 'asset_local_users', 'asset_supplies',
  'asset_ports', 'asset_startup', 'asset_devices', 'asset_printers',
  'asset_volumes', 'asset_security', 'asset_events', 'asset_environment',
];

function clean(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return value;
}

const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * Take the host part of a name - but only for real host names.
 * "pc-01.corp.local" -> "pc-01", while "192.168.1.10" must stay whole, or
 * every address on the subnet collapses to "192".
 */
function shortenName(name) {
  const text = String(name || '').trim();
  if (!text || IPV4.test(text)) return text;
  return text.split('.')[0];
}

function normaliseMac(mac) {
  if (!mac) return null;
  const hex = String(mac).replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) return null;
  return hex.match(/../g).join(':');
}

/**
 * Find the asset a scan result belongs to.
 *
 * Order matters: serial number and MAC survive a rename or a new DHCP lease,
 * so they are tried before the name, and the IP address is the last resort
 * because addresses get recycled.
 */
function matchAsset(candidate, locationId) {
  const { serial, mac, name, ip } = candidate;

  if (serial && serial.length > 4 && !/^(to be filled|default string|none|n\/a|system serial)/i.test(serial)) {
    const bySerial = get('SELECT * FROM assets WHERE serial_number = ? COLLATE NOCASE', [serial]);
    if (bySerial) return bySerial;
  }
  if (mac) {
    const byMac = get('SELECT * FROM assets WHERE mac_address = ? COLLATE NOCASE', [mac]);
    if (byMac) return byMac;
    const byNic = get(
      `SELECT a.* FROM assets a JOIN asset_network n ON n.asset_id = a.id
        WHERE REPLACE(REPLACE(UPPER(n.mac_address), '-', ''), ':', '') = ? LIMIT 1`,
      [mac.replace(/:/g, '')]
    );
    if (byNic) return byNic;
  }

  const byIp = ip
    ? get('SELECT * FROM assets WHERE ip_address = ? AND location_id = ?', [ip, locationId])
    : null;

  // With no serial and no MAC the name is weak evidence - a router handing out
  // the same generic PTR for every lease would merge the whole subnet into one
  // asset. Trust the address first in that case.
  if (!serial && !mac) {
    if (byIp) return byIp;
  }

  if (name) {
    const short = shortenName(name);
    const byName = get(
      'SELECT * FROM assets WHERE location_id = ? AND (name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE)',
      [locationId, name, short]
    );
    if (byName) return byName;
  }

  return byIp || null;
}

/**
 * Fold one asset record into another and delete the loser.
 *
 * The same machine routinely arrives twice: discovery finds an address with a
 * MAC but no name, Active Directory supplies a name but no address, and
 * nothing links them until a credentialed scan reports both. Without this,
 * that scan tries to rename the discovery stub onto the AD record's name and
 * trips the unique index.
 *
 * The surviving record keeps its own values and gains anything it was missing.
 */
function mergeAssets(fromId, intoId) {
  if (fromId === intoId) return intoId;

  const from = get('SELECT * FROM assets WHERE id = ?', [fromId]);
  const into = get('SELECT * FROM assets WHERE id = ?', [intoId]);
  if (!from || !into) return intoId;

  // Fill blanks on the survivor from the record being absorbed.
  const fillable = [
    'ip_address', 'mac_address', 'mac_vendor', 'dns_name', 'fqdn', 'serial_number',
    'asset_tag', 'manufacturer', 'model', 'department', 'room', 'purchase_date',
    'warranty_expiry', 'notes', 'first_seen', 'ad_guid', 'ad_dn',
  ];
  const fill = {};
  for (const field of fillable) {
    if ((into[field] === null || into[field] === '') && from[field] !== null && from[field] !== '') {
      fill[field] = from[field];
    }
  }
  const columns = Object.keys(fill);
  if (columns.length) {
    run(`UPDATE assets SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
      [...columns.map((c) => fill[c]), intoId]);
  }

  // Assignment history moves across, except an open one that would clash with
  // an open assignment the survivor already has.
  const survivorOpen = get('SELECT id FROM assignments WHERE asset_id = ? AND end_date IS NULL', [intoId]);
  for (const asg of all('SELECT * FROM assignments WHERE asset_id = ?', [fromId])) {
    if (!asg.end_date && survivorOpen) {
      run('DELETE FROM assignments WHERE id = ?', [asg.id]);
    } else {
      run('UPDATE assignments SET asset_id = ? WHERE id = ?', [intoId, asg.id]);
    }
  }

  for (const table of CHILD_TABLES) {
    run(`UPDATE ${table} SET asset_id = ? WHERE asset_id = ?`, [intoId, fromId]);
  }
  run('UPDATE scan_log SET asset_id = ? WHERE asset_id = ?', [intoId, fromId]);

  run('DELETE FROM assets WHERE id = ?', [fromId]);
  return intoId;
}

/** Apply scanned values to an asset row, skipping anything pinned by hand. */
function applyFields(existing, fields) {
  const locked = new Set(parseLocked(existing ? existing.locked_fields : '[]'));
  const changes = {};
  for (const [key, rawValue] of Object.entries(fields)) {
    const value = clean(rawValue);
    if (value === null) continue;
    if (locked.has(key)) continue;
    if (existing && String(existing[key] ?? '') === String(value)) continue;
    changes[key] = value;
  }
  return changes;
}

function replaceChildRows(assetId, table, rows, columns) {
  run(`DELETE FROM ${table} WHERE asset_id = ?`, [assetId]);
  if (!rows || !rows.length) return 0;

  const placeholders = ['?', ...columns.map(() => '?')].join(', ');
  const statement = `INSERT INTO ${table} (asset_id, ${columns.join(', ')}) VALUES (${placeholders})`;
  let inserted = 0;
  for (const row of rows) {
    if (!row) continue;
    run(statement, [assetId, ...columns.map((c) => clean(row[c]))]);
    inserted += 1;
  }
  return inserted;
}

/**
 * Merge one scan result. `result` is whatever a collector produced; `context`
 * carries the location, the run id and how the host was found.
 */
function ingest(result, context = {}) {
  const {
    locationId, runId = null, actor = 'scanner',
    discoveredBy = null, method = 'unknown', autoAssign = false,
  } = context;

  const system = result.system || {};
  const osInfo = result.os || {};
  const bios = result.bios || {};
  const cpu = result.cpu_summary || {};

  const name = clean(system.name) || clean(result.hostname) || clean(result.host);
  if (!name) throw new Error('The scan result has no host name to identify it by');

  const shortName = shortenName(name);
  const mac = normaliseMac(result.mac_address || (result.network || []).map((n) => n.mac_address).find(Boolean));
  const ip = clean(result.address) || clean(result.ip_address)
    || (result.network || []).map((n) => (n.ip_addresses || '').split(',')[0].trim()).find(Boolean) || null;
  const serial = clean(system.serial_number) || clean(bios.serial_number) || clean(result.serial) || null;

  return transaction(() => {
    let existing = matchAsset({ serial, mac, name: shortName, ip }, locationId);

    /*
     * A credentialed scan reports the machine's real name, which is the
     * strongest identity we ever get. If another record already holds that
     * name, the two are the same machine - fold them together rather than
     * renaming into a unique-index collision.
     */
    const nameHolder = get(
      'SELECT * FROM assets WHERE location_id = ? AND name = ? COLLATE NOCASE',
      [locationId, shortName]
    );
    if (nameHolder && existing && nameHolder.id !== existing.id) {
      mergeAssets(existing.id, nameHolder.id);
      existing = get('SELECT * FROM assets WHERE id = ?', [nameHolder.id]);
    } else if (nameHolder && !existing) {
      existing = nameHolder;
    }

    const scanned = {
      name: shortName,
      fqdn: name.includes('.') ? name : null,
      dns_name: clean(result.hostname) || null,
      asset_type: result.asset_type || null,
      form_factor: clean(system.chassis) || null,
      domain: clean(system.domain) || null,
      workgroup: clean(system.workgroup) || null,
      manufacturer: clean(system.manufacturer) || null,
      model: clean(system.model) || null,
      serial_number: serial,
      asset_tag: clean(system.asset_tag) || null,
      system_sku: clean(system.system_sku) || null,
      chassis: clean(system.chassis) || null,
      ip_address: ip,
      mac_address: mac,
      mac_vendor: mac ? lookupVendor(mac) : null,
      logged_on_user: cleanUser(system.logged_on_user),
      logged_on_at: clean(system.logged_on_at),
      uptime_seconds: clean(system.uptime_seconds),
      is_virtual: system.is_virtual === undefined ? null : (system.is_virtual ? 1 : 0),

      os: clean(osInfo.caption),
      os_version: clean(osInfo.version),
      os_build: clean(osInfo.build),
      os_architecture: clean(osInfo.architecture),
      os_install_date: clean(osInfo.install_date),
      service_pack: clean(osInfo.service_pack),

      cpu_name: clean(cpu.name),
      cpu_count: clean(cpu.count),
      cpu_cores: clean(cpu.cores),
      cpu_logical: clean(cpu.logical),
      cpu_speed_mhz: clean(cpu.speed_mhz),

      memory_bytes: clean(system.memory_bytes),
      memory_slots_total: clean(result.memory_slots_total),
      memory_slots_used: clean(result.memory_slots_used),
      disk_total_bytes: clean(result.disk_total_bytes),
      disk_free_bytes: clean(result.disk_free_bytes),

      bios_vendor: clean(bios.vendor),
      bios_version: clean(bios.version),
      bios_date: clean(bios.release_date),
      tpm_version: clean(result.tpm_version),
      secure_boot: result.secure_boot === undefined || result.secure_boot === null
        ? null : (result.secure_boot ? 1 : 0),

      snmp_sysname: clean(result.snmp_sysname),
      snmp_descr: clean(result.snmp_descr),
      snmp_object_id: clean(result.snmp_object_id),
      snmp_contact: clean(result.snmp_contact),
      snmp_location: clean(result.snmp_location),
    };

    let assetId;
    let created = false;

    if (!existing) {
      const columns = Object.keys(scanned).filter((k) => scanned[k] !== null);
      const info = run(
        `INSERT INTO assets (location_id, ${columns.join(', ')}, source, scan_status, scan_method,
                             discovered_by, first_seen, last_seen, last_scanned_at, scan_duration_ms)
         VALUES (?, ${columns.map(() => '?').join(', ')}, 'scan', 'ok', ?, ?,
                 datetime('now'), datetime('now'), datetime('now'), ?)`,
        [locationId, ...columns.map((c) => scanned[c]), method, discoveredBy, clean(result.duration_ms)]
      );
      assetId = Number(info.lastInsertRowid);
      created = true;
    } else {
      assetId = existing.id;
      const changes = applyFields(existing, scanned);
      const columns = Object.keys(changes);
      const sets = [
        ...columns.map((c) => `${c} = ?`),
        "scan_status = 'ok'",
        'scan_method = ?',
        'scan_error = NULL',
        'scan_duration_ms = ?',
        "last_seen = datetime('now')",
        "last_scanned_at = datetime('now')",
        "first_seen = COALESCE(first_seen, datetime('now'))",
        "updated_at = datetime('now')",
      ];
      run(
        `UPDATE assets SET ${sets.join(', ')} WHERE id = ?`,
        [...columns.map((c) => changes[c]), method, clean(result.duration_ms), assetId]
      );
    }

    /* --------------------------- component rows -------------------------- */

    if (Array.isArray(result.disks)) {
      replaceChildRows(assetId, 'asset_disks', result.disks,
        ['drive', 'label', 'file_system', 'size_bytes', 'free_bytes', 'model', 'serial_number', 'media_type', 'interface_type']);
    }
    if (Array.isArray(result.memory)) {
      replaceChildRows(assetId, 'asset_memory', result.memory,
        ['slot', 'capacity_bytes', 'speed_mhz', 'manufacturer', 'part_number', 'serial_number', 'form_factor', 'memory_type']);
    }
    if (Array.isArray(result.processors)) {
      replaceChildRows(assetId, 'asset_processors', result.processors,
        ['name', 'manufacturer', 'cores', 'logical', 'speed_mhz', 'socket', 'architecture']);
    }
    if (Array.isArray(result.network)) {
      replaceChildRows(assetId, 'asset_network', result.network.map((n) => ({ ...n, mac_address: normaliseMac(n.mac_address) || n.mac_address })),
        ['name', 'mac_address', 'ip_addresses', 'subnet', 'gateway', 'dns_servers', 'dhcp_enabled', 'dhcp_server', 'speed_bps', 'adapter_type']);
    }
    if (Array.isArray(result.video)) {
      replaceChildRows(assetId, 'asset_video', result.video, ['name', 'ram_bytes', 'driver_version', 'resolution']);
    }
    if (Array.isArray(result.monitors)) {
      replaceChildRows(assetId, 'asset_monitors', result.monitors,
        ['manufacturer', 'model', 'serial_number', 'year', 'size_inches']);
    }
    if (Array.isArray(result.updates)) {
      replaceChildRows(assetId, 'asset_updates', result.updates,
        ['hotfix_id', 'description', 'installed_on', 'installed_by']);
    }
    if (Array.isArray(result.services)) {
      replaceChildRows(assetId, 'asset_services', result.services,
        ['name', 'display_name', 'state', 'start_mode', 'account', 'path']);
    }
    if (Array.isArray(result.shares)) {
      replaceChildRows(assetId, 'asset_shares', result.shares, ['name', 'path', 'description']);
    }
    if (Array.isArray(result.local_users)) {
      replaceChildRows(assetId, 'asset_local_users', result.local_users,
        ['name', 'full_name', 'disabled', 'is_admin', 'last_logon']);
    }
    if (Array.isArray(result.supplies)) {
      replaceChildRows(assetId, 'asset_supplies', result.supplies.map((s) => ({
        name: s.name, supply_type: s.supply_type || null, colour: s.colour,
        level: s.level, max_capacity: s.maxCapacity ?? s.max_capacity, percent: s.percent,
      })), ['name', 'supply_type', 'colour', 'level', 'max_capacity', 'percent']);
    }
    if (Array.isArray(result.startup)) {
      replaceChildRows(assetId, 'asset_startup', result.startup, ['name', 'command', 'location', 'run_as']);
    }
    if (Array.isArray(result.devices)) {
      replaceChildRows(assetId, 'asset_devices', result.devices,
        ['name', 'device_class', 'manufacturer', 'device_id', 'status']);
    }
    if (Array.isArray(result.printers)) {
      replaceChildRows(assetId, 'asset_printers', result.printers,
        ['name', 'driver', 'port', 'is_default', 'is_network', 'status']);
    }
    if (Array.isArray(result.volumes)) {
      replaceChildRows(assetId, 'asset_volumes', result.volumes,
        ['drive', 'protection', 'method', 'percentage']);
    }
    if (Array.isArray(result.security)) {
      replaceChildRows(assetId, 'asset_security', result.security,
        ['product', 'kind', 'state', 'up_to_date', 'enabled']);
    }
    if (Array.isArray(result.events)) {
      replaceChildRows(assetId, 'asset_events', result.events,
        ['log_name', 'level', 'source', 'event_id', 'message', 'logged_at']);
    }
    if (Array.isArray(result.environment)) {
      replaceChildRows(assetId, 'asset_environment', result.environment, ['name', 'value', 'scope']);
    }

    if (Array.isArray(result.openPorts)) {
      replaceChildRows(assetId, 'asset_ports', result.openPorts.map((p) => ({
        port: p.port, protocol: 'tcp', service: p.service,
      })), ['port', 'protocol', 'service']);
    }

    let softwareCount = null;
    if (Array.isArray(result.software)) {
      // De-duplicate: 32- and 64-bit registry views often list the same title.
      const seen = new Set();
      const unique = [];
      for (const app of result.software) {
        const appName = clean(app.name);
        if (!appName) continue;
        const key = `${appName.toLowerCase()}|${clean(app.version) || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(app);
      }
      softwareCount = replaceChildRows(assetId, 'asset_software', unique,
        ['name', 'version', 'publisher', 'install_date', 'install_location', 'size_bytes',
         'architecture', 'package_type', 'registry_key', 'product_code',
         'uninstall_string', 'quiet_uninstall_string']);
      run('UPDATE assets SET software_count = ? WHERE id = ?', [softwareCount, assetId]);
    }

    /* ------------------- seed an assignment from the scan ---------------- *
     * Opt-in. Active Directory cannot tell you who uses a machine, but the
     * account logged into it almost always can. Only ever fills a gap: a
     * machine somebody already holds in the portal is left alone, because a
     * hand-recorded assignment outranks a guess from a scan.               */
    let assignedUserId = null;
    if (autoAssign && scanned.logged_on_user) {
      const account = String(scanned.logged_on_user).split('\\').pop().trim();
      const person = account
        ? get(
            `SELECT * FROM users
              WHERE location_id = ? AND username = ? COLLATE NOCASE AND status = 'active'`,
            [locationId, account]
          )
        : null;

      if (person) {
        const open = get('SELECT id, user_id FROM assignments WHERE asset_id = ? AND end_date IS NULL', [assetId]);
        if (!open) {
          run(
            `INSERT INTO assignments (asset_id, user_id, start_date, assignment_type, reason, created_by)
             VALUES (?, ?, ?, 'primary', 'Detected by network scan (logged-on user)', ?)`,
            [assetId, person.id, today(), actor]
          );
          assignedUserId = person.id;
        }
      }
    }

    if (runId) {
      const notes = [created ? 'New asset created' : 'Asset updated'];
      if (assignedUserId) notes.push('assigned from logged-on user');
      run(
        `INSERT INTO scan_log (run_id, asset_id, host, method, status, message, duration_ms)
         VALUES (?, ?, ?, ?, 'ok', ?, ?)`,
        [runId, assetId, result.host || name, method, notes.join(', '), clean(result.duration_ms)]
      );
    }

    return { assetId, created, name: shortName, softwareCount, assignedUserId };
  });
}

/** Record a host we could not scan, and mark the asset if we already knew it. */
function recordFailure({ host, error, method, runId, locationId, durationMs }) {
  const existing = matchAsset({ name: shortenName(host), ip: host }, locationId);
  if (existing) {
    run(
      `UPDATE assets SET scan_status = 'failed', scan_error = ?, scan_method = ?,
              last_seen = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
      [String(error).slice(0, 500), method, existing.id]
    );
  }
  if (runId) {
    run(
      `INSERT INTO scan_log (run_id, asset_id, host, method, status, message, duration_ms)
       VALUES (?, ?, ?, ?, 'failed', ?, ?)`,
      [runId, existing ? existing.id : null, host, method, String(error).slice(0, 500), durationMs || null]
    );
  }
  return existing ? existing.id : null;
}

/**
 * A device found by the sweep that we could not log into. Still worth a
 * record - an unmanaged device on the network is exactly what you want to see.
 */
function ingestDiscoveryOnly(found, context) {
  const { locationId, runId, discoveredBy } = context;
  const { classify } = require('./discovery');

  const assetType = classify(found.openPorts || [], found.hostname, found.snmpDescr);
  // Fall back to the address, not a truncated one: "192.168.1.10" must not
  // become "192".
  const name = shortenName(found.hostname) || found.address || found.host;

  return ingest({
    host: found.host,
    hostname: found.hostname,
    address: found.address,
    asset_type: assetType,
    mac_address: found.mac,
    duration_ms: found.duration_ms || null,
    openPorts: found.openPorts || [],
    system: { name },
    snmp_descr: found.snmpDescr || null,
  }, { locationId, runId, discoveredBy, method: 'discovery' });
}

/** UserName from Win32_ComputerSystem is "DOMAIN\user"; keep it readable. */
function cleanUser(value) {
  const text = clean(value);
  if (!text) return null;
  return text.includes('\\') ? text.split('\\').pop() : text;
}

module.exports = {
  ingest, ingestDiscoveryOnly, recordFailure, matchAsset, mergeAssets,
  normaliseMac, shortenName, CHILD_TABLES,
};
