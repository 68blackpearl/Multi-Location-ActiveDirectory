'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'portal.db');

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

/* ------------------------------------------------------------------ *
 * Pre-schema migrations
 *
 * Version 1 of this portal tracked "computers". Everything is now an
 * "asset" so that printers, switches and other network kit can live in the
 * same registry. Rename in place before the schema below runs, otherwise it
 * would create an empty assets table alongside the old data.
 * ------------------------------------------------------------------ */

function tableExists(name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function columnExists(table, column) {
  if (!tableExists(table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function migrateComputersToAssets() {
  if (!tableExists('computers') || tableExists('assets')) return;

  console.log('  [migrate] Renaming "computers" to "assets" and widening it for network kit...');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('ALTER TABLE computers RENAME TO assets');
  if (columnExists('assignments', 'computer_id')) {
    db.exec('ALTER TABLE assignments RENAME COLUMN computer_id TO asset_id');
  }
  // device_type described a form factor; asset_type is the broader class.
  if (columnExists('assets', 'device_type') && !columnExists('assets', 'form_factor')) {
    db.exec('ALTER TABLE assets RENAME COLUMN device_type TO form_factor');
  }
  db.exec('PRAGMA foreign_keys = ON');
  console.log('  [migrate] Done. Assignment history was preserved.');
}

migrateComputersToAssets();

/* ------------------------------------------------------------------ *
 * Schema
 * ------------------------------------------------------------------ */

db.exec(`
CREATE TABLE IF NOT EXISTS locations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  code            TEXT    NOT NULL UNIQUE,
  name            TEXT    NOT NULL,
  description     TEXT,
  timezone        TEXT,
  ad_domain       TEXT,
  ad_server       TEXT,
  ad_user_ou      TEXT,
  ad_computer_ou  TEXT,
  ad_username     TEXT,
  ad_password     TEXT,
  sync_enabled    INTEGER NOT NULL DEFAULT 1,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id     INTEGER NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  username        TEXT    NOT NULL,
  employee_id     TEXT,
  upn             TEXT,
  display_name    TEXT,
  first_name      TEXT,
  last_name       TEXT,
  email           TEXT,
  title           TEXT,
  department      TEXT,
  office          TEXT,
  phone           TEXT,
  manager         TEXT,
  status          TEXT    NOT NULL DEFAULT 'active',
  source          TEXT    NOT NULL DEFAULT 'manual',
  ad_guid         TEXT,
  ad_dn           TEXT,
  ad_last_logon   TEXT,
  last_synced_at  TEXT,
  notes           TEXT,
  locked_fields   TEXT    NOT NULL DEFAULT '[]',
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (location_id, username)
);

-- The asset registry. Not only computers: printers, switches, routers,
-- firewalls, NAS units and anything else discovered on the network lives here,
-- distinguished by asset_type.
CREATE TABLE IF NOT EXISTS assets (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id     INTEGER NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  name            TEXT    NOT NULL,
  asset_type      TEXT    NOT NULL DEFAULT 'windows',
  form_factor     TEXT,
  dns_name        TEXT,
  fqdn            TEXT,
  domain          TEXT,
  workgroup       TEXT,
  description     TEXT,
  department      TEXT,
  room            TEXT,
  os              TEXT,
  os_version      TEXT,
  os_build        TEXT,
  os_architecture TEXT,
  os_install_date TEXT,
  service_pack    TEXT,
  manufacturer    TEXT,
  model           TEXT,
  serial_number   TEXT,
  asset_tag       TEXT,
  system_sku      TEXT,
  chassis         TEXT,
  ip_address      TEXT,
  mac_address     TEXT,
  mac_vendor      TEXT,
  purchase_date   TEXT,
  warranty_expiry TEXT,
  status          TEXT    NOT NULL DEFAULT 'active',
  source          TEXT    NOT NULL DEFAULT 'manual',

  -- Live inventory, filled in by the scanner
  logged_on_user  TEXT,
  logged_on_at    TEXT,
  uptime_seconds  INTEGER,
  cpu_name        TEXT,
  cpu_count       INTEGER,
  cpu_cores       INTEGER,
  cpu_logical     INTEGER,
  cpu_speed_mhz   INTEGER,
  memory_bytes    INTEGER,
  memory_slots_total INTEGER,
  memory_slots_used  INTEGER,
  disk_total_bytes   INTEGER,
  disk_free_bytes    INTEGER,
  bios_vendor     TEXT,
  bios_version    TEXT,
  bios_date       TEXT,
  tpm_version     TEXT,
  secure_boot     INTEGER,
  is_virtual      INTEGER,
  virtual_host    TEXT,
  software_count  INTEGER NOT NULL DEFAULT 0,

  -- SNMP identity for printers and network gear
  snmp_sysname    TEXT,
  snmp_descr      TEXT,
  snmp_object_id  TEXT,
  snmp_contact    TEXT,
  snmp_location   TEXT,

  -- Directory identity
  ad_guid         TEXT,
  ad_dn           TEXT,
  ad_enabled      INTEGER,
  ad_last_logon   TEXT,
  last_synced_at  TEXT,

  -- Scan bookkeeping
  first_seen      TEXT,
  last_seen       TEXT,
  last_scanned_at TEXT,
  scan_status     TEXT    NOT NULL DEFAULT 'never',
  scan_method     TEXT,
  scan_error      TEXT,
  scan_duration_ms INTEGER,
  discovered_by   TEXT,

  notes           TEXT,
  locked_fields   TEXT    NOT NULL DEFAULT '[]',
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (location_id, name)
);

CREATE TABLE IF NOT EXISTS assignments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id        INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  start_date      TEXT    NOT NULL,
  end_date        TEXT,
  assignment_type TEXT    NOT NULL DEFAULT 'primary',
  reason          TEXT,
  release_reason  TEXT,
  notes           TEXT,
  created_by      TEXT,
  ended_by        TEXT,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  username        TEXT    NOT NULL UNIQUE,
  password_hash   TEXT    NOT NULL,
  full_name       TEXT,
  email           TEXT,
  role            TEXT    NOT NULL DEFAULT 'viewer',
  active          INTEGER NOT NULL DEFAULT 1,
  must_change_pw  INTEGER NOT NULL DEFAULT 0,
  last_login      TEXT,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              TEXT    NOT NULL DEFAULT (datetime('now')),
  actor           TEXT,
  action          TEXT    NOT NULL,
  entity_type     TEXT,
  entity_id       INTEGER,
  entity_label    TEXT,
  details         TEXT
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id        INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  started_at         TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at        TEXT,
  status             TEXT NOT NULL DEFAULT 'running',
  mode               TEXT,
  users_added        INTEGER NOT NULL DEFAULT 0,
  users_updated      INTEGER NOT NULL DEFAULT 0,
  computers_added    INTEGER NOT NULL DEFAULT 0,
  computers_updated  INTEGER NOT NULL DEFAULT 0,
  message            TEXT,
  triggered_by       TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  sid      TEXT PRIMARY KEY,
  expires  INTEGER NOT NULL,
  data     TEXT NOT NULL
);

/* ---------------------------- scanned inventory ---------------------- *
 * One row per component per asset. Every table is wiped and rewritten for
 * an asset each time it is scanned, so it always mirrors the last scan.   */

CREATE TABLE IF NOT EXISTS asset_disks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  drive         TEXT,
  label         TEXT,
  file_system   TEXT,
  size_bytes    INTEGER,
  free_bytes    INTEGER,
  model         TEXT,
  serial_number TEXT,
  media_type    TEXT,
  interface_type TEXT
);

CREATE TABLE IF NOT EXISTS asset_memory (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  slot          TEXT,
  capacity_bytes INTEGER,
  speed_mhz     INTEGER,
  manufacturer  TEXT,
  part_number   TEXT,
  serial_number TEXT,
  form_factor   TEXT,
  memory_type   TEXT
);

CREATE TABLE IF NOT EXISTS asset_processors (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  manufacturer  TEXT,
  cores         INTEGER,
  logical       INTEGER,
  speed_mhz     INTEGER,
  socket        TEXT,
  architecture  TEXT
);

CREATE TABLE IF NOT EXISTS asset_network (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  mac_address   TEXT,
  ip_addresses  TEXT,
  subnet        TEXT,
  gateway       TEXT,
  dns_servers   TEXT,
  dhcp_enabled  INTEGER,
  dhcp_server   TEXT,
  speed_bps     INTEGER,
  adapter_type  TEXT
);

CREATE TABLE IF NOT EXISTS asset_video (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  ram_bytes     INTEGER,
  driver_version TEXT,
  resolution    TEXT
);

CREATE TABLE IF NOT EXISTS asset_monitors (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  manufacturer  TEXT,
  model         TEXT,
  serial_number TEXT,
  year          INTEGER,
  size_inches   REAL
);

CREATE TABLE IF NOT EXISTS asset_software (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  version       TEXT,
  publisher     TEXT,
  install_date  TEXT,
  install_location TEXT,
  size_bytes    INTEGER,
  architecture  TEXT,
  package_type  TEXT,
  -- What it takes to remove this title again
  registry_key           TEXT,
  product_code           TEXT,
  uninstall_string       TEXT,
  quiet_uninstall_string TEXT
);

CREATE TABLE IF NOT EXISTS asset_updates (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  hotfix_id     TEXT,
  description   TEXT,
  installed_on  TEXT,
  installed_by  TEXT
);

CREATE TABLE IF NOT EXISTS asset_services (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  display_name  TEXT,
  state         TEXT,
  start_mode    TEXT,
  account       TEXT,
  path          TEXT
);

CREATE TABLE IF NOT EXISTS asset_shares (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  path          TEXT,
  description   TEXT
);

CREATE TABLE IF NOT EXISTS asset_local_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  full_name     TEXT,
  disabled      INTEGER,
  is_admin      INTEGER,
  last_logon    TEXT
);

-- Printer toner / drum levels, straight from SNMP
CREATE TABLE IF NOT EXISTS asset_supplies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  supply_type   TEXT,
  colour        TEXT,
  level         INTEGER,
  max_capacity  INTEGER,
  percent       INTEGER
);

-- Open TCP ports found by the discovery sweep
CREATE TABLE IF NOT EXISTS asset_ports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  port          INTEGER,
  protocol      TEXT NOT NULL DEFAULT 'tcp',
  service       TEXT
);

/* --------------------------------- scanning -------------------------- */

CREATE TABLE IF NOT EXISTS scan_credentials (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  username       TEXT,
  password       TEXT,
  domain         TEXT,
  ssh_key_path   TEXT,
  snmp_community TEXT,
  snmp_version   TEXT DEFAULT '2c',
  port           INTEGER,
  notes          TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scan_targets (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'range',
  value          TEXT NOT NULL,
  location_id    INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  methods        TEXT NOT NULL DEFAULT '["discovery"]',
  credential_ids TEXT NOT NULL DEFAULT '[]',
  enabled        INTEGER NOT NULL DEFAULT 1,
  auto_assign    INTEGER NOT NULL DEFAULT 0,
  schedule_minutes INTEGER NOT NULL DEFAULT 0,
  last_run_at    TEXT,
  next_run_at    TEXT,
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scan_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id      INTEGER REFERENCES scan_targets(id) ON DELETE SET NULL,
  target_name    TEXT,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT,
  status         TEXT NOT NULL DEFAULT 'running',
  methods        TEXT,
  hosts_probed   INTEGER NOT NULL DEFAULT 0,
  hosts_alive    INTEGER NOT NULL DEFAULT 0,
  assets_created INTEGER NOT NULL DEFAULT 0,
  assets_updated INTEGER NOT NULL DEFAULT 0,
  assets_failed  INTEGER NOT NULL DEFAULT 0,
  progress       INTEGER NOT NULL DEFAULT 0,
  phase          TEXT,
  message        TEXT,
  triggered_by   TEXT
);

/* -------------------------- extra scanned detail --------------------- *
 * Wiped and rewritten per asset on every scan, like the other child
 * tables, so they always mirror the most recent scan.                    */

CREATE TABLE IF NOT EXISTS asset_startup (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  command       TEXT,
  location      TEXT,
  run_as        TEXT
);

CREATE TABLE IF NOT EXISTS asset_devices (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  device_class  TEXT,
  manufacturer  TEXT,
  device_id     TEXT,
  status        TEXT
);

CREATE TABLE IF NOT EXISTS asset_printers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  driver        TEXT,
  port          TEXT,
  is_default    INTEGER,
  is_network    INTEGER,
  status        TEXT
);

CREATE TABLE IF NOT EXISTS asset_volumes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  drive         TEXT,
  protection    TEXT,
  method        TEXT,
  percentage    INTEGER
);

CREATE TABLE IF NOT EXISTS asset_security (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  product       TEXT,
  kind          TEXT,
  state         TEXT,
  up_to_date    INTEGER,
  enabled       INTEGER
);

CREATE TABLE IF NOT EXISTS asset_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  log_name      TEXT,
  level         TEXT,
  source        TEXT,
  event_id      INTEGER,
  message       TEXT,
  logged_at     TEXT
);

CREATE TABLE IF NOT EXISTS asset_environment (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name          TEXT,
  value         TEXT,
  scope         TEXT
);

/* ----------------------------- custom fields ------------------------- *
 * Values here are the portal's own - no scan or sync ever writes them.   */

CREATE TABLE IF NOT EXISTS custom_fields (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  key           TEXT NOT NULL UNIQUE,
  label         TEXT NOT NULL,
  field_type    TEXT NOT NULL DEFAULT 'text',
  options       TEXT,
  applies_to    TEXT NOT NULL DEFAULT 'asset',
  help_text     TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS asset_custom_values (
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  field_id      INTEGER NOT NULL REFERENCES custom_fields(id) ON DELETE CASCADE,
  value         TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by    TEXT,
  PRIMARY KEY (asset_id, field_id)
);

/* -------------------------- groups and relations --------------------- */

CREATE TABLE IF NOT EXISTS asset_groups (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  description   TEXT,
  kind          TEXT NOT NULL DEFAULT 'manual',
  rule          TEXT,
  colour        TEXT,
  created_by    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS asset_group_members (
  group_id      INTEGER NOT NULL REFERENCES asset_groups(id) ON DELETE CASCADE,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  added_at      TEXT NOT NULL DEFAULT (datetime('now')),
  added_by      TEXT,
  PRIMARY KEY (group_id, asset_id)
);

CREATE TABLE IF NOT EXISTS asset_relations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id     INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  child_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  relation      TEXT NOT NULL DEFAULT 'connected_to',
  notes         TEXT,
  created_by    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (parent_id, child_id, relation)
);

/* --------------------------------- agents ---------------------------- *
 * Machines that report in by themselves, for anything the portal cannot
 * reach: laptops off the network, sites without WinRM, other subnets.    */

CREATE TABLE IF NOT EXISTS agents (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_key      TEXT NOT NULL UNIQUE,
  asset_id       INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  hostname       TEXT,
  location_id    INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  version        TEXT,
  os             TEXT,
  ip_address     TEXT,
  status         TEXT NOT NULL DEFAULT 'active',
  interval_minutes INTEGER NOT NULL DEFAULT 240,
  first_seen     TEXT NOT NULL DEFAULT (datetime('now')),
  last_checkin   TEXT,
  last_result    TEXT,
  checkin_count  INTEGER NOT NULL DEFAULT 0,
  notes          TEXT
);

-- Shared enrolment secrets. An agent registers with one of these, then gets
-- its own key; revoking a token stops new enrolments without disturbing
-- agents already reporting.
CREATE TABLE IF NOT EXISTS agent_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token         TEXT NOT NULL UNIQUE,
  label         TEXT,
  location_id   INTEGER REFERENCES locations(id) ON DELETE SET NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  uses          INTEGER NOT NULL DEFAULT 0,
  max_uses      INTEGER,
  expires_at    TEXT,
  created_by    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

/* ------------------------------- settings ---------------------------- */

CREATE TABLE IF NOT EXISTS settings (
  key           TEXT PRIMARY KEY,
  value         TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by    TEXT
);

/* ------------------------------ deployment --------------------------- *
 * Installing and removing software on scanned machines. Every job records
 * who asked for it, exactly what command ran, and the exit code from each
 * machine - this is remote code execution, so it stays fully accountable.  */

CREATE TABLE IF NOT EXISTS packages (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  version        TEXT,
  publisher      TEXT,
  file_name      TEXT NOT NULL,
  original_name  TEXT,
  kind           TEXT NOT NULL,
  size_bytes     INTEGER,
  sha256         TEXT,
  install_args   TEXT,
  uninstall_args TEXT,
  detect_name    TEXT,
  notes          TEXT,
  uploaded_by    TEXT,
  source         TEXT NOT NULL DEFAULT 'upload',
  share_path     TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deployments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  action         TEXT NOT NULL,
  package_id     INTEGER REFERENCES packages(id) ON DELETE SET NULL,
  package_name   TEXT,
  software_name  TEXT,
  command        TEXT,
  target_count   INTEGER NOT NULL DEFAULT 0,
  succeeded      INTEGER NOT NULL DEFAULT 0,
  failed         INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'running',
  progress       INTEGER NOT NULL DEFAULT 0,
  message        TEXT,
  requested_by   TEXT,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT
);

CREATE TABLE IF NOT EXISTS deployment_targets (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id  INTEGER NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  asset_id       INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  asset_name     TEXT,
  host           TEXT,
  status         TEXT NOT NULL DEFAULT 'pending',
  exit_code      INTEGER,
  output         TEXT,
  error          TEXT,
  command        TEXT,
  duration_ms    INTEGER,
  started_at     TEXT,
  finished_at    TEXT
);

CREATE TABLE IF NOT EXISTS scan_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        INTEGER REFERENCES scan_runs(id) ON DELETE CASCADE,
  asset_id      INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  host          TEXT,
  method        TEXT,
  status        TEXT,
  message       TEXT,
  duration_ms   INTEGER,
  ts            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_location    ON users(location_id);
CREATE INDEX IF NOT EXISTS idx_users_department  ON users(department);
CREATE INDEX IF NOT EXISTS idx_users_display     ON users(display_name);
CREATE INDEX IF NOT EXISTS idx_asset_location    ON assets(location_id);
CREATE INDEX IF NOT EXISTS idx_asset_department  ON assets(department);
CREATE INDEX IF NOT EXISTS idx_asset_name        ON assets(name);
CREATE INDEX IF NOT EXISTS idx_asset_type        ON assets(asset_type);
CREATE INDEX IF NOT EXISTS idx_asset_ip          ON assets(ip_address);
CREATE INDEX IF NOT EXISTS idx_asset_mac         ON assets(mac_address);
CREATE INDEX IF NOT EXISTS idx_asg_asset         ON assignments(asset_id);
CREATE INDEX IF NOT EXISTS idx_asg_user          ON assignments(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity      ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires  ON sessions(expires);

CREATE INDEX IF NOT EXISTS idx_sw_asset          ON asset_software(asset_id);
CREATE INDEX IF NOT EXISTS idx_sw_name           ON asset_software(name);
CREATE INDEX IF NOT EXISTS idx_disks_asset       ON asset_disks(asset_id);
CREATE INDEX IF NOT EXISTS idx_mem_asset         ON asset_memory(asset_id);
CREATE INDEX IF NOT EXISTS idx_cpu_asset         ON asset_processors(asset_id);
CREATE INDEX IF NOT EXISTS idx_net_asset         ON asset_network(asset_id);
CREATE INDEX IF NOT EXISTS idx_upd_asset         ON asset_updates(asset_id);
CREATE INDEX IF NOT EXISTS idx_svc_asset         ON asset_services(asset_id);
CREATE INDEX IF NOT EXISTS idx_ports_asset       ON asset_ports(asset_id);
CREATE INDEX IF NOT EXISTS idx_scanlog_run       ON scan_log(run_id);
`);

// One open (unreturned) assignment per asset.
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_asg_one_active
  ON assignments(asset_id) WHERE end_date IS NULL;
`);

/* ------------------------------------------------------------------ *
 * Post-schema migrations
 *
 * Add any column the schema above gained since an existing database was
 * created. CREATE TABLE IF NOT EXISTS will not do this for us.
 * ------------------------------------------------------------------ */

const ASSET_COLUMNS_ADDED_LATER = [
  ['asset_type', "TEXT NOT NULL DEFAULT 'windows'"], ['form_factor', 'TEXT'],
  ['fqdn', 'TEXT'], ['domain', 'TEXT'], ['workgroup', 'TEXT'],
  ['os_build', 'TEXT'], ['os_architecture', 'TEXT'], ['os_install_date', 'TEXT'],
  ['service_pack', 'TEXT'], ['system_sku', 'TEXT'], ['chassis', 'TEXT'],
  ['mac_vendor', 'TEXT'], ['logged_on_user', 'TEXT'], ['logged_on_at', 'TEXT'],
  ['uptime_seconds', 'INTEGER'],
  ['cpu_name', 'TEXT'], ['cpu_count', 'INTEGER'], ['cpu_cores', 'INTEGER'],
  ['cpu_logical', 'INTEGER'], ['cpu_speed_mhz', 'INTEGER'],
  ['memory_bytes', 'INTEGER'], ['memory_slots_total', 'INTEGER'], ['memory_slots_used', 'INTEGER'],
  ['disk_total_bytes', 'INTEGER'], ['disk_free_bytes', 'INTEGER'],
  ['bios_vendor', 'TEXT'], ['bios_version', 'TEXT'], ['bios_date', 'TEXT'],
  ['tpm_version', 'TEXT'], ['secure_boot', 'INTEGER'],
  ['is_virtual', 'INTEGER'], ['virtual_host', 'TEXT'],
  ['software_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['snmp_sysname', 'TEXT'], ['snmp_descr', 'TEXT'], ['snmp_object_id', 'TEXT'],
  ['snmp_contact', 'TEXT'], ['snmp_location', 'TEXT'],
  ['first_seen', 'TEXT'], ['last_seen', 'TEXT'], ['last_scanned_at', 'TEXT'],
  ['scan_status', "TEXT NOT NULL DEFAULT 'never'"], ['scan_method', 'TEXT'],
  ['scan_error', 'TEXT'], ['scan_duration_ms', 'INTEGER'], ['discovered_by', 'TEXT'],
];

for (const [column, ddl] of ASSET_COLUMNS_ADDED_LATER) {
  if (!columnExists('assets', column)) {
    db.exec(`ALTER TABLE assets ADD COLUMN ${column} ${ddl}`);
  }
}

if (!columnExists('scan_targets', 'auto_assign')) {
  db.exec('ALTER TABLE scan_targets ADD COLUMN auto_assign INTEGER NOT NULL DEFAULT 0');
}

for (const [column, ddl] of [
  ['registry_key', 'TEXT'], ['product_code', 'TEXT'],
  ['uninstall_string', 'TEXT'], ['quiet_uninstall_string', 'TEXT'],
]) {
  if (!columnExists('asset_software', column)) {
    db.exec(`ALTER TABLE asset_software ADD COLUMN ${column} ${ddl}`);
  }
}

// Packages can now live on a network share instead of being uploaded.
for (const [column, ddl] of [['source', "TEXT NOT NULL DEFAULT 'upload'"], ['share_path', 'TEXT']]) {
  if (!columnExists('packages', column)) {
    db.exec(`ALTER TABLE packages ADD COLUMN ${column} ${ddl}`);
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_deploy_targets ON deployment_targets(deployment_id);
  CREATE INDEX IF NOT EXISTS idx_deploy_asset   ON deployment_targets(asset_id);
  CREATE INDEX IF NOT EXISTS idx_startup_asset  ON asset_startup(asset_id);
  CREATE INDEX IF NOT EXISTS idx_devices_asset  ON asset_devices(asset_id);
  CREATE INDEX IF NOT EXISTS idx_printers_asset ON asset_printers(asset_id);
  CREATE INDEX IF NOT EXISTS idx_volumes_asset  ON asset_volumes(asset_id);
  CREATE INDEX IF NOT EXISTS idx_security_asset ON asset_security(asset_id);
  CREATE INDEX IF NOT EXISTS idx_events_asset   ON asset_events(asset_id);
  CREATE INDEX IF NOT EXISTS idx_env_asset      ON asset_environment(asset_id);
  CREATE INDEX IF NOT EXISTS idx_custom_asset   ON asset_custom_values(asset_id);
  CREATE INDEX IF NOT EXISTS idx_groupmem_asset ON asset_group_members(asset_id);
  CREATE INDEX IF NOT EXISTS idx_rel_parent     ON asset_relations(parent_id);
  CREATE INDEX IF NOT EXISTS idx_rel_child      ON asset_relations(child_id);
  CREATE INDEX IF NOT EXISTS idx_agents_asset   ON agents(asset_id);
`);

/** Simple key/value settings, JSON-encoded. */
function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row || row.value === null) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

function setSetting(key, value, actor = 'system') {
  db.prepare(
    `INSERT INTO settings (key, value, updated_by) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       updated_at = datetime('now'), updated_by = excluded.updated_by`
  ).run(key, JSON.stringify(value ?? null), actor);
  return value;
}

/* ------------------------------------------------------------------ *
 * Password hashing (node:crypto scrypt - no native dependency)
 * ------------------------------------------------------------------ */

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(plain, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(plain), Buffer.from(saltHex, 'hex'), expected.length);
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Query helpers
 * ------------------------------------------------------------------ */

const all = (sql, params = []) => db.prepare(sql).all(...params);
const get = (sql, params = []) => db.prepare(sql).get(...params);
const run = (sql, params = []) => db.prepare(sql).run(...params);

function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

/* ------------------------------------------------------------------ *
 * Seed
 * ------------------------------------------------------------------ */

function seed() {
  const locationCount = get('SELECT COUNT(*) AS n FROM locations').n;
  if (locationCount === 0) {
    const defaults = [
      { code: 'HQ',  name: 'Head Office',   description: 'Primary site' },
      { code: 'BR1', name: 'Branch One',    description: 'Second site' },
      { code: 'BR2', name: 'Branch Two',    description: 'Third site' },
    ];
    for (const loc of defaults) {
      run(
        `INSERT INTO locations (code, name, description, sync_enabled, active)
         VALUES (?, ?, ?, 0, 1)`,
        [loc.code, loc.name, loc.description]
      );
    }
  }

  const adminCount = get('SELECT COUNT(*) AS n FROM app_users').n;
  if (adminCount === 0) {
    const initialPassword = process.env.INITIAL_ADMIN_PASSWORD || 'ChangeMe#123';
    run(
      `INSERT INTO app_users (username, password_hash, full_name, role, active, must_change_pw)
       VALUES (?, ?, ?, 'admin', 1, 1)`,
      ['admin', hashPassword(initialPassword), 'Portal Administrator']
    );
    console.log('  [seed] Created default portal account  ->  admin / ' + initialPassword);
    console.log('  [seed] You will be asked to change this password at first login.');
  }
}

seed();

module.exports = {
  db, all, get, run, transaction,
  hashPassword, verifyPassword,
  getSetting, setSetting,
  DB_FILE, DATA_DIR,
};
