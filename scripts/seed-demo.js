#!/usr/bin/env node
'use strict';

/**
 * Fills the portal with realistic sample data - users, endpoints, network kit,
 * scanned hardware detail, installed software and years of assignment history
 * - so you can explore every screen before pointing it at a real network.
 *
 *   node scripts/seed-demo.js          add sample data
 *   node scripts/seed-demo.js --reset  wipe assets/users/assignments first
 *
 * Safe to leave alone in production: it only runs when you invoke it.
 */

const { all, get, run, transaction } = require('../src/db');

/* ------------------------------------------------------------- catalogue -- */

const DEPARTMENTS = ['Finance', 'Operations', 'Sales', 'IT', 'Human Resources', 'Engineering', 'Customer Support'];
const TITLES = {
  Finance: ['Accountant', 'Finance Manager', 'Payroll Officer'],
  Operations: ['Operations Analyst', 'Logistics Coordinator', 'Operations Manager'],
  Sales: ['Account Executive', 'Sales Manager', 'Sales Assistant'],
  IT: ['Systems Administrator', 'Service Desk Analyst', 'IT Manager'],
  'Human Resources': ['HR Advisor', 'Recruiter', 'HR Manager'],
  Engineering: ['Design Engineer', 'Project Engineer', 'Engineering Lead'],
  'Customer Support': ['Support Agent', 'Support Team Leader'],
};
const FIRST = ['Amara', 'Ben', 'Chloe', 'Daniel', 'Elena', 'Farhan', 'Grace', 'Hassan', 'Iris', 'Jonas',
  'Kavya', 'Liam', 'Maya', 'Noah', 'Olivia', 'Priya', 'Quentin', 'Rosa', 'Sam', 'Tara',
  'Umar', 'Vera', 'Will', 'Xenia', 'Yusuf', 'Zara', 'Adam', 'Bianca', 'Carlos', 'Dina'];
const LAST = ['Ahmed', 'Baker', 'Chen', 'Diaz', 'Evans', 'Fischer', 'Garcia', 'Hughes', 'Ibrahim', 'Jensen',
  'Kaur', 'Lopez', 'Murphy', 'Novak', 'Owusu', 'Patel', 'Quinn', 'Rossi', 'Silva', 'Tanaka'];

const HARDWARE = [
  { make: 'Dell',   model: 'OptiPlex 7010',      form: 'desktop',     cpu: 'Intel Core i7-13700 @ 2.10GHz', cores: 16, logical: 24, mhz: 2100 },
  { make: 'Dell',   model: 'Latitude 5450',      form: 'laptop',      cpu: 'Intel Core i5-1345U @ 1.60GHz', cores: 10, logical: 12, mhz: 1600 },
  { make: 'HP',     model: 'EliteDesk 800 G9',   form: 'desktop',     cpu: 'Intel Core i5-12500 @ 3.00GHz', cores: 6,  logical: 12, mhz: 3000 },
  { make: 'HP',     model: 'ProBook 450 G10',    form: 'laptop',      cpu: 'Intel Core i7-1355U @ 1.70GHz', cores: 10, logical: 12, mhz: 1700 },
  { make: 'Lenovo', model: 'ThinkCentre M70q',   form: 'desktop',     cpu: 'Intel Core i5-13400T @ 1.30GHz', cores: 10, logical: 16, mhz: 1300 },
  { make: 'Lenovo', model: 'ThinkPad T14 Gen 4', form: 'laptop',      cpu: 'AMD Ryzen 7 PRO 7840U',         cores: 8,  logical: 16, mhz: 3300 },
  { make: 'Dell',   model: 'Precision 3660',     form: 'workstation', cpu: 'Intel Xeon W-1370P @ 3.60GHz',  cores: 8,  logical: 16, mhz: 3600 },
  { make: 'Apple',  model: 'MacBook Pro 14"',    form: 'laptop',      cpu: 'Apple M3 Pro',                  cores: 11, logical: 11, mhz: 4050 },
];

const SERVERS = [
  { make: 'Dell', model: 'PowerEdge R650', cpu: 'Intel Xeon Silver 4310 @ 2.10GHz', cores: 24, logical: 48, mhz: 2100, ram: 128 },
  { make: 'HPE',  model: 'ProLiant DL380 Gen10', cpu: 'Intel Xeon Gold 5218 @ 2.30GHz', cores: 32, logical: 64, mhz: 2300, ram: 256 },
];

const OPERATING_SYSTEMS = [
  { name: 'Microsoft Windows 11 Pro',   version: '10.0.26100', build: '26100', arch: '64-bit' },
  { name: 'Microsoft Windows 11 Pro',   version: '10.0.22631', build: '22631', arch: '64-bit' },
  { name: 'Microsoft Windows 10 Pro',   version: '10.0.19045', build: '19045', arch: '64-bit' },
];

const SOFTWARE = [
  ['Microsoft 365 Apps for enterprise', '16.0.17928.20114', 'Microsoft Corporation', 0.92],
  ['Google Chrome', '127.0.6533.100', 'Google LLC', 0.88],
  ['Microsoft Edge', '127.0.2651.86', 'Microsoft Corporation', 0.97],
  ['Adobe Acrobat Reader', '24.002.20933', 'Adobe Inc.', 0.74],
  ['7-Zip 24.07', '24.07', 'Igor Pavlov', 0.55],
  ['Mozilla Firefox', '128.0.3', 'Mozilla', 0.31],
  ['Zoom Workplace', '6.1.5', 'Zoom Video Communications', 0.48],
  ['Microsoft Teams', '24193.1805.3040.8975', 'Microsoft Corporation', 0.81],
  ['Notepad++', '8.6.9', 'Notepad++ Team', 0.22],
  ['VLC media player', '3.0.21', 'VideoLAN', 0.18],
  ['PuTTY release 0.81', '0.81', 'Simon Tatham', 0.12],
  ['Visual Studio Code', '1.92.1', 'Microsoft Corporation', 0.19],
  ['Java 8 Update 411', '8.0.4110.9', 'Oracle Corporation', 0.27],
  ['Slack', '4.39.90', 'Slack Technologies', 0.16],
  ['Sophos Endpoint Agent', '2024.2.1.4', 'Sophos Limited', 0.86],
  ['Dell Command | Update', '5.4.0', 'Dell Inc.', 0.29],
  ['TeamViewer', '15.56.3', 'TeamViewer Germany GmbH', 0.14],
  ['Sage 50 Accounts', '30.1.246.0', 'Sage Group plc', 0.07],
  ['AutoCAD 2024', '24.3.61.0', 'Autodesk', 0.05],
  ['Python 3.12.4 (64-bit)', '3.12.4', 'Python Software Foundation', 0.09],
];

const NETWORK_KIT = [
  { type: 'printer', make: 'HP',      model: 'LaserJet Enterprise M507dn', descr: 'HP ETHERNET MULTI-ENVIRONMENT' },
  { type: 'printer', make: 'Ricoh',   model: 'IM C3000',                   descr: 'RICOH IM C3000 1.05' },
  { type: 'printer', make: 'Brother', model: 'HL-L6400DW',                 descr: 'Brother NC-9100h, Firmware Ver.1.24' },
  { type: 'switch',  make: 'Cisco',   model: 'Catalyst 2960-X',            descr: 'Cisco IOS Software, C2960X Software' },
  { type: 'switch',  make: 'Netgear', model: 'GS724Tv4',                   descr: 'GS724Tv4 ProSAFE 24-port Gigabit Smart Switch' },
  { type: 'router',  make: 'MikroTik', model: 'CCR2004-1G-12S+2XS',        descr: 'RouterOS CCR2004' },
  { type: 'firewall', make: 'Fortinet', model: 'FortiGate 60F',            descr: 'FortiGate-60F v7.2.8' },
  { type: 'access_point', make: 'Ubiquiti', model: 'UniFi U6-Pro',         descr: 'UAP-U6-Pro 6.6.55' },
  { type: 'nas',     make: 'Synology', model: 'DS1522+',                   descr: 'Synology DiskStation DS1522+' },
  { type: 'ups',     make: 'APC',     model: 'Smart-UPS 1500',             descr: 'APC Smart-UPS 1500 RM' },
];

const GB = 1024 ** 3;

/* ------------------------------------------------------------ generator -- */

// Deterministic pseudo-random so repeated runs stay comparable.
let seed = 20260826;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (list) => list[Math.floor(rnd() * list.length)];
const chance = (p) => rnd() < p;
const between = (min, max) => min + Math.floor(rnd() * (max - min + 1));
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const stamp = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 19).replace('T', ' ');
const macFor = (prefix, i, j) =>
  `${prefix}:${String(between(16, 255).toString(16)).padStart(2, '0')}:${(i % 256).toString(16).padStart(2, '0')}:${(j % 256).toString(16).padStart(2, '0')}`.toUpperCase();

function main() {
  if (process.argv.includes('--reset')) {
    transaction(() => {
      run('DELETE FROM assignments');
      run('DELETE FROM assets');
      run('DELETE FROM users');
      run('DELETE FROM scan_log');
      run('DELETE FROM scan_runs');
    });
    console.log('  Cleared existing users, assets and assignments.');
  }

  const locations = all('SELECT * FROM locations ORDER BY id');
  if (!locations.length) {
    console.error('  ! No locations exist. Start the server once to create the defaults.');
    process.exit(1);
  }

  const created = { users: 0, assets: 0, network: 0, assignments: 0, software: 0 };

  transaction(() => {
    for (const [index, location] of locations.entries()) {
      const subnet = `10.${20 + index}.10`;
      const userCount = [26, 18, 14][index] || 12;
      const users = [];

      /* ------------------------------- users ------------------------------ */
      for (let i = 0; i < userCount; i += 1) {
        const first = pick(FIRST);
        const last = pick(LAST);
        const department = pick(DEPARTMENTS);
        const username = `${first[0]}${last}${i}`.toLowerCase();
        if (get('SELECT id FROM users WHERE location_id = ? AND username = ?', [location.id, username])) continue;

        const info = run(
          `INSERT INTO users (location_id, username, display_name, first_name, last_name, email, title,
                              department, office, phone, employee_id, status, source, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
          [
            location.id, username, `${first} ${last}`, first, last,
            `${first}.${last}@example.com`.toLowerCase(),
            pick(TITLES[department]), department, location.name,
            `+44 20 7${String(1000000 + Math.floor(rnd() * 8999999)).slice(0, 7)}`,
            `E${10000 + Math.floor(rnd() * 89999)}`,
            chance(0.9) ? 'active' : (chance(0.5) ? 'disabled' : 'left'),
            chance(0.75) ? 'ad' : 'manual',
          ]
        );
        users.push({ id: Number(info.lastInsertRowid), name: `${first} ${last}`, department });
        created.users += 1;
      }

      /* ----------------------------- endpoints ---------------------------- */
      const endpointCount = Math.round(userCount * 1.25);
      for (let i = 0; i < endpointCount; i += 1) {
        const hw = pick(HARDWARE);
        const isMac = hw.make === 'Apple';
        const os = isMac
          ? { name: 'macOS Sonoma', version: '14.6.1', build: '23G93', arch: 'arm64' }
          : pick(OPERATING_SYSTEMS);
        const prefix = hw.form === 'laptop' ? 'LT' : 'PC';
        const name = `${location.code}-${prefix}-${String(101 + i).padStart(4, '0')}`;
        if (get('SELECT id FROM assets WHERE location_id = ? AND name = ?', [location.id, name])) continue;

        const purchased = daysAgo(between(180, 1600));
        const status = chance(0.86) ? 'active' : pick(['spare', 'in_repair', 'retired']);
        const ramGb = pick([8, 16, 16, 32, 32, 64]);
        const diskGb = pick([256, 512, 512, 1024]);
        const freeGb = Math.max(4, Math.round(diskGb * (chance(0.12) ? 0.05 : 0.2 + rnd() * 0.6)));
        const scannedDaysAgo = chance(0.85) ? between(0, 6) : between(35, 120);
        const ip = `${subnet}.${20 + i}`;
        const mac = macFor(isMac ? '3C:07:54' : pick(['B8:2A:72', '9C:8E:99', '54:EE:75']), index, i);

        const info = run(
          `INSERT INTO assets (
             location_id, name, asset_type, form_factor, dns_name, fqdn, domain, department, room,
             os, os_version, os_build, os_architecture, os_install_date,
             manufacturer, model, serial_number, asset_tag, system_sku, chassis,
             ip_address, mac_address, mac_vendor, purchase_date, warranty_expiry, status, source,
             logged_on_user, uptime_seconds,
             cpu_name, cpu_count, cpu_cores, cpu_logical, cpu_speed_mhz,
             memory_bytes, memory_slots_total, memory_slots_used,
             disk_total_bytes, disk_free_bytes,
             bios_vendor, bios_version, bios_date, tpm_version, secure_boot, is_virtual,
             first_seen, last_seen, last_scanned_at, scan_status, scan_method, scan_duration_ms, discovered_by,
             last_synced_at)
           VALUES (?,?,?,?,?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?,?, ?,?, ?,?,?,?,?, ?,?,?, ?,?,
                   ?,?,?,?,?,?, ?,?,?,?,?,?,?, datetime('now'))`,
          [
            location.id, name, isMac ? 'mac' : 'windows', hw.form,
            `${name.toLowerCase()}.corp.local`, `${name.toLowerCase()}.corp.local`, 'corp.local',
            pick(DEPARTMENTS), `Room ${between(1, 4)}.${String(between(1, 30)).padStart(2, '0')}`,
            os.name, os.version, os.build, os.arch, daysAgo(between(200, 1500)),
            hw.make, hw.model,
            `${hw.make.slice(0, 2).toUpperCase()}${String(Math.floor(rnd() * 1e8)).padStart(8, '0')}`,
            `AST-${location.code}-${1000 + i}`,
            `0A${between(10, 99)}`, hw.form,
            ip, mac, hw.make, purchased,
            new Date(new Date(purchased).getTime() + 1095 * 86400000).toISOString().slice(0, 10),
            status, chance(0.8) ? 'ad' : 'scan',
            null, between(3600, 1900000),
            hw.cpu, 1, hw.cores, hw.logical, hw.mhz,
            ramGb * GB, pick([2, 2, 4]), ramGb <= 16 ? 1 : 2,
            diskGb * GB, freeGb * GB,
            isMac ? 'Apple' : pick(['Dell Inc.', 'HP', 'LENOVO']),
            `${between(1, 2)}.${between(1, 30)}.0`, daysAgo(between(200, 900)),
            isMac ? null : pick(['2.0', '2.0', '1.2']), isMac ? null : (chance(0.8) ? 1 : 0), 0,
            stamp(between(200, 1500)), stamp(scannedDaysAgo), stamp(scannedDaysAgo),
            chance(0.93) ? 'ok' : 'failed', isMac ? 'ssh' : 'windows', between(1200, 9000), 'scan',
          ]
        );

        const assetId = Number(info.lastInsertRowid);
        created.assets += 1;

        addComponents(assetId, { hw, os, ramGb, diskGb, freeGb, ip, mac, isMac, subnet });
        created.software += addSoftware(assetId, isMac);
        addAssignments(assetId, users, status);
      }

      /* --------------------------- servers ------------------------------- */
      for (let i = 0; i < 2; i += 1) {
        const hw = pick(SERVERS);
        const name = `${location.code}-SRV-${String(1 + i).padStart(2, '0')}`;
        if (get('SELECT id FROM assets WHERE location_id = ? AND name = ?', [location.id, name])) continue;

        const info = run(
          `INSERT INTO assets (location_id, name, asset_type, form_factor, dns_name, domain, department,
             os, os_version, manufacturer, model, serial_number, ip_address, mac_address, mac_vendor,
             status, source, cpu_name, cpu_cores, cpu_logical, cpu_speed_mhz, memory_bytes,
             disk_total_bytes, disk_free_bytes, uptime_seconds,
             first_seen, last_seen, last_scanned_at, scan_status, scan_method, discovered_by)
           VALUES (?,?, 'server', 'server', ?, 'corp.local', 'IT', ?,?,?,?,?,?,?,?, 'active', 'scan',
                   ?,?,?,?,?,?,?,?, ?,?,?, 'ok', 'windows', 'scan')`,
          [
            location.id, name, `${name.toLowerCase()}.corp.local`,
            'Microsoft Windows Server 2022 Standard', '10.0.20348',
            hw.make, hw.model, `SRV${String(Math.floor(rnd() * 1e7)).padStart(7, '0')}`,
            `${subnet}.${5 + i}`, macFor('00:1B:78', index, 200 + i), hw.make,
            hw.cpu, hw.cores, hw.logical, hw.mhz, hw.ram * GB,
            4000 * GB, between(600, 2400) * GB, between(1000000, 20000000),
            stamp(between(400, 1200)), stamp(between(0, 2)), stamp(between(0, 2)),
          ]
        );
        const assetId = Number(info.lastInsertRowid);
        created.assets += 1;
        addServerComponents(assetId, hw, `${subnet}.${5 + i}`);
        created.software += addSoftware(assetId, false, true);
      }

      /* ------------------------- network kit ----------------------------- */
      for (const [i, kit] of NETWORK_KIT.entries()) {
        if (index > 0 && i % 2 === 1) continue;        // smaller sites hold less
        const shortType = { printer: 'PRN', switch: 'SW', router: 'RTR', firewall: 'FW', access_point: 'AP', nas: 'NAS', ups: 'UPS' }[kit.type];
        const name = `${location.code}-${shortType}-${String(1 + Math.floor(i / 2)).padStart(2, '0')}`;
        if (get('SELECT id FROM assets WHERE location_id = ? AND name = ?', [location.id, name])) continue;

        const ip = `${subnet}.${200 + i}`;
        const info = run(
          `INSERT INTO assets (location_id, name, asset_type, dns_name, department, room,
             manufacturer, model, serial_number, ip_address, mac_address, mac_vendor,
             status, source, snmp_sysname, snmp_descr, snmp_contact, snmp_location, snmp_object_id,
             uptime_seconds, first_seen, last_seen, last_scanned_at, scan_status, scan_method, discovered_by)
           VALUES (?,?,?,?, 'IT', ?, ?,?,?,?,?,?, 'active', 'scan', ?,?,?,?,?, ?, ?,?,?, 'ok', 'snmp', 'scan')`,
          [
            location.id, name, kit.type, `${name.toLowerCase()}.corp.local`,
            `Comms room ${location.code}`,
            kit.make, kit.model, `${kit.make.slice(0, 3).toUpperCase()}${String(Math.floor(rnd() * 1e7)).padStart(7, '0')}`,
            ip, macFor(pick(['00:00:0C', '00:1B:A9', '00:26:AB', '24:A4:3C']), index, 100 + i), kit.make,
            name.toLowerCase(), kit.descr, 'it-support@example.com', location.name,
            '1.3.6.1.4.1.' + between(9, 4413), between(100000, 30000000),
            stamp(between(300, 900)), stamp(between(0, 2)), stamp(between(0, 2)),
          ]
        );
        const assetId = Number(info.lastInsertRowid);
        created.assets += 1;
        created.network += 1;

        run(`INSERT INTO asset_network (asset_id, name, mac_address, ip_addresses)
             VALUES (?, 'eth0', ?, ?)`,
          [assetId, macFor('00:00:0C', index, 100 + i), ip]);

        for (const [port, service] of (kit.type === 'printer'
          ? [[80, 'http'], [443, 'https'], [515, 'lpd'], [631, 'ipp'], [9100, 'jetdirect']]
          : [[22, 'ssh'], [80, 'http'], [443, 'https']])) {
          run("INSERT INTO asset_ports (asset_id, port, protocol, service) VALUES (?, ?, 'tcp', ?)", [assetId, port, service]);
        }

        if (kit.type === 'printer') {
          for (const [supply, colour] of [['Black Toner Cartridge', 'black'], ['Cyan Toner Cartridge', 'cyan'],
            ['Magenta Toner Cartridge', 'magenta'], ['Yellow Toner Cartridge', 'yellow'], ['Imaging Drum', 'drum']]) {
            if (kit.model.includes('LaserJet') && colour !== 'black' && colour !== 'drum') continue;
            const percent = chance(0.25) ? between(2, 18) : between(25, 98);
            run(`INSERT INTO asset_supplies (asset_id, name, supply_type, colour, level, max_capacity, percent)
                 VALUES (?, ?, 'toner', ?, ?, 100, ?)`, [assetId, supply, colour, percent, percent]);
          }
        }
      }
    }
  });

  console.log(`  Added ${created.users} users, ${created.assets} assets (${created.network} network devices),`);
  console.log(`  ${created.software} software installations and ${created.assignments} assignment records`);
  console.log(`  across ${locations.length} location(s): ${locations.map((l) => l.name).join(', ')}.`);

  /* ------------------------------- helpers -------------------------------- */

  function addComponents(assetId, { hw, os, ramGb, diskGb, freeGb, ip, mac, isMac }) {
    run(`INSERT INTO asset_processors (asset_id, name, manufacturer, cores, logical, speed_mhz, socket, architecture)
         VALUES (?, ?, ?, ?, ?, ?, ?, '64')`,
      [assetId, hw.cpu, isMac ? 'Apple' : (hw.cpu.includes('AMD') ? 'AuthenticAMD' : 'GenuineIntel'),
       hw.cores, hw.logical, hw.mhz, 'U3E1']);

    const sticks = ramGb <= 16 ? 1 : 2;
    for (let s = 0; s < sticks; s += 1) {
      run(`INSERT INTO asset_memory (asset_id, slot, capacity_bytes, speed_mhz, manufacturer, part_number, form_factor, memory_type)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [assetId, `DIMM ${s}`, (ramGb / sticks) * GB, pick([3200, 4800, 5600]),
         pick(['Samsung', 'SK Hynix', 'Micron']), `M471A${between(1000, 9999)}CB0-CWE`,
         hw.form === 'laptop' ? 'SODIMM' : 'DIMM', pick(['DDR4', 'DDR5'])]);
    }

    run(`INSERT INTO asset_disks (asset_id, drive, label, file_system, size_bytes, free_bytes, model, serial_number, media_type, interface_type)
         VALUES (?, 'C:', 'OS', ?, ?, ?, ?, ?, 'SSD', 'NVMe')`,
      [assetId, isMac ? 'APFS' : 'NTFS', diskGb * GB, freeGb * GB,
       pick(['Samsung SSD 980 PRO', 'WD PC SN740', 'Micron 2450', 'KIOXIA XG8']),
       `S${String(Math.floor(rnd() * 1e10)).padStart(10, '0')}`]);

    run(`INSERT INTO asset_network (asset_id, name, mac_address, ip_addresses, subnet, gateway, dns_servers, dhcp_enabled, dhcp_server)
         VALUES (?, ?, ?, ?, '255.255.255.0', ?, ?, 1, ?)`,
      [assetId, isMac ? 'en0' : pick(['Intel(R) Ethernet Connection I219-LM', 'Realtek PCIe GbE Family Controller']),
       mac, ip, ip.replace(/\.\d+$/, '.1'), `${ip.replace(/\.\d+$/, '.1')}, 8.8.8.8`, ip.replace(/\.\d+$/, '.1')]);

    if (!isMac) {
      run(`INSERT INTO asset_video (asset_id, name, ram_bytes, driver_version, resolution)
           VALUES (?, ?, ?, ?, ?)`,
        [assetId, pick(['Intel(R) UHD Graphics 770', 'NVIDIA T400 4GB', 'AMD Radeon Graphics']),
         pick([1, 2, 4]) * GB, `31.0.${between(100, 999)}.${between(1000, 9999)}`, pick(['1920 x 1080', '2560 x 1440', '3840 x 2160'])]);

      for (let m = 0; m < (chance(0.4) ? 2 : 1); m += 1) {
        run(`INSERT INTO asset_monitors (asset_id, manufacturer, model, serial_number, year, size_inches)
             VALUES (?, ?, ?, ?, ?, ?)`,
          [assetId, pick(['Dell', 'HP', 'LG', 'Philips']), pick(['P2422H', 'E243', '24MK430H', '243V7']),
           `MON${String(Math.floor(rnd() * 1e8)).padStart(8, '0')}`, between(2019, 2025), pick([21.5, 23.8, 27])]);
      }

      for (let u = 0; u < between(3, 9); u += 1) {
        run(`INSERT INTO asset_updates (asset_id, hotfix_id, description, installed_on)
             VALUES (?, ?, ?, ?)`,
          [assetId, `KB${between(5000000, 5060000)}`, pick(['Security Update', 'Update', 'Cumulative Update']), daysAgo(between(1, 300))]);
      }

      for (const [svc, display] of [['Spooler', 'Print Spooler'], ['wuauserv', 'Windows Update'],
        ['WinDefend', 'Microsoft Defender Antivirus Service'], ['LanmanServer', 'Server'], ['Dnscache', 'DNS Client']]) {
        run(`INSERT INTO asset_services (asset_id, name, display_name, state, start_mode, account)
             VALUES (?, ?, ?, ?, ?, 'LocalSystem')`,
          [assetId, svc, display, chance(0.85) ? 'Running' : 'Stopped', pick(['Auto', 'Auto', 'Manual'])]);
      }

      run(`INSERT INTO asset_shares (asset_id, name, path, description) VALUES (?, 'ADMIN$', 'C:\\Windows', 'Remote Admin')`, [assetId]);
      run(`INSERT INTO asset_shares (asset_id, name, path, description) VALUES (?, 'C$', 'C:\\', 'Default share')`, [assetId]);
    }

    for (const [port, service] of (isMac ? [[22, 'ssh'], [548, 'afp']] : [[135, 'msrpc'], [139, 'netbios'], [445, 'smb'], [3389, 'rdp']])) {
      run("INSERT INTO asset_ports (asset_id, port, protocol, service) VALUES (?, ?, 'tcp', ?)", [assetId, port, service]);
    }
  }

  function addServerComponents(assetId, hw, ip) {
    run(`INSERT INTO asset_processors (asset_id, name, manufacturer, cores, logical, speed_mhz, socket)
         VALUES (?, ?, 'GenuineIntel', ?, ?, ?, 'CPU1')`, [assetId, hw.cpu, hw.cores, hw.logical, hw.mhz]);
    for (const [drive, size, free] of [['C:', 500, between(120, 300)], ['D:', 3500, between(400, 2000)]]) {
      run(`INSERT INTO asset_disks (asset_id, drive, label, file_system, size_bytes, free_bytes, media_type, interface_type)
           VALUES (?, ?, ?, 'NTFS', ?, ?, 'SSD', 'RAID')`,
        [assetId, drive, drive === 'C:' ? 'System' : 'Data', size * GB, free * GB]);
    }
    run(`INSERT INTO asset_network (asset_id, name, mac_address, ip_addresses, gateway, dhcp_enabled)
         VALUES (?, 'NIC1 Team', ?, ?, ?, 0)`,
      [assetId, macFor('00:1B:78', 9, 9), ip, ip.replace(/\.\d+$/, '.1')]);
  }

  /**
   * Inserts the software rows and keeps assets.software_count in step - the
   * scanner maintains that column, so seeded data has to as well or the
   * inventory list shows every machine with zero installed titles.
   */
  function addSoftware(assetId, isMac, isServer = false) {
    let count = 0;
    for (const [name, version, publisher, probability] of SOFTWARE) {
      if (isMac && /Edge|Dell Command|Sage|AutoCAD|PuTTY/.test(name)) continue;
      if (isServer && /Zoom|Slack|Teams|AutoCAD|Sage/.test(name)) continue;
      if (!chance(isServer ? probability * 0.4 : probability)) continue;

      // Some machines lag a version behind - that is what makes the software
      // catalogue's version spread interesting.
      const actual = chance(0.75) ? version : version.replace(/(\d+)$/, (m) => String(Math.max(0, Number(m) - between(1, 40))));

      // Most Windows titles are MSIs, whose registry key is the ProductCode
      // GUID msiexec needs to remove them. A few carry a vendor uninstaller
      // instead, so the "not silent" warning has something to fire on.
      let productCode = null;
      let uninstallString = null;
      let quietUninstall = null;
      if (!isMac) {
        if (chance(0.75)) {
          const hex = (n) => Array.from({ length: n }, () => '0123456789ABCDEF'[Math.floor(rnd() * 16)]).join('');
          productCode = `{${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}}`;
          uninstallString = `MsiExec.exe /X${productCode}`;
        } else {
          uninstallString = `"C:\\Program Files\\${name.split(' ')[0]}\\uninstall.exe"`;
          if (chance(0.5)) quietUninstall = `${uninstallString} /S`;
        }
      }

      run(`INSERT INTO asset_software (asset_id, name, version, publisher, install_date, size_bytes,
                                       architecture, package_type, registry_key, product_code,
                                       uninstall_string, quiet_uninstall_string)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [assetId, name, actual, publisher, daysAgo(between(5, 900)),
         between(20, 4000) * 1024 * 1024, chance(0.8) ? 'x64' : 'x86', isMac ? 'app' : 'msi/exe',
         productCode || name, productCode, uninstallString, quietUninstall]);
      count += 1;
    }
    run('UPDATE assets SET software_count = ? WHERE id = ?', [count, assetId]);
    return count;
  }

  function addAssignments(assetId, users, status) {
    if (status === 'retired' || !users.length) return;

    let cursor = between(30, 900);
    const previousHolders = chance(0.55) ? between(1, 2) : 0;

    for (let h = 0; h < previousHolders; h += 1) {
      const holder = pick(users);
      const span = between(60, 460);
      const start = cursor;
      const end = Math.max(1, cursor - span);
      run(
        `INSERT INTO assignments (asset_id, user_id, start_date, end_date, assignment_type, reason, release_reason, created_by, ended_by)
         VALUES (?, ?, ?, ?, 'primary', ?, ?, 'demo-data', 'demo-data')`,
        [
          assetId, holder.id, daysAgo(start), daysAgo(end),
          pick(['New starter', 'Replacement for faulty unit', 'Department transfer']),
          pick(['Left the organisation', 'Hardware refresh', 'Moved to a laptop', 'Role change']),
        ]
      );
      created.assignments += 1;
      cursor = Math.max(1, end - 1 - between(0, 20));
    }

    if (chance(0.82) && status === 'active') {
      const holder = pick(users);
      run(
        `INSERT INTO assignments (asset_id, user_id, start_date, assignment_type, reason, created_by)
         VALUES (?, ?, ?, ?, ?, 'demo-data')`,
        [assetId, holder.id, daysAgo(Math.max(1, cursor)), chance(0.9) ? 'primary' : pick(['shared', 'loaner']),
         pick(['New starter', 'Hardware refresh', 'Replacement device'])]
      );
      created.assignments += 1;
    }
  }
}

main();
