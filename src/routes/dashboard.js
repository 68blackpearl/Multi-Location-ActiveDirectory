'use strict';

const express = require('express');
const { all, get } = require('../db');
const { asyncRoute } = require('../helpers');

const router = express.Router();

router.get('/', asyncRoute((req, res) => {
  const locationId = req.query.location_id ? Number(req.query.location_id) : null;
  const scope = locationId ? { clause: 'WHERE location_id = ?', params: [locationId] } : { clause: '', params: [] };
  const andLoc = locationId ? 'AND c.location_id = ?' : '';
  const p = scope.params;

  const totals = {
    locations: get('SELECT COUNT(*) AS n FROM locations WHERE active = 1').n,
    users: get(`SELECT COUNT(*) AS n FROM users ${scope.clause}`, p).n,
    activeUsers: get(
      locationId ? "SELECT COUNT(*) AS n FROM users WHERE status = 'active' AND location_id = ?" : "SELECT COUNT(*) AS n FROM users WHERE status = 'active'",
      p
    ).n,
    assets: get(`SELECT COUNT(*) AS n FROM assets ${scope.clause}`, p).n,

    endpoints: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE c.asset_type IN ('windows','linux','mac','vm','mobile') ${andLoc}`, p).n,
    networkDevices: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE c.asset_type IN ('printer','switch','router','firewall','access_point','nas','ups','camera','ip_phone') ${andLoc}`, p).n,

    assignedAssets: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE EXISTS (SELECT 1 FROM assignments a WHERE a.asset_id = c.id AND a.end_date IS NULL) ${andLoc}`, p).n,
    unassignedAssets: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE NOT EXISTS (SELECT 1 FROM assignments a WHERE a.asset_id = c.id AND a.end_date IS NULL)
         AND c.status <> 'retired'
         AND c.asset_type IN ('windows','linux','mac','vm','mobile') ${andLoc}`, p).n,
    usersWithoutAsset: get(`
      SELECT COUNT(*) AS n FROM users u
       WHERE u.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.user_id = u.id AND a.end_date IS NULL)
       ${locationId ? 'AND u.location_id = ?' : ''}`, p).n,
    historicalAssignments: get(`
      SELECT COUNT(*) AS n FROM assignments a JOIN assets c ON c.id = a.asset_id
       WHERE a.end_date IS NOT NULL ${andLoc}`, p).n,

    warrantyExpiring: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE c.warranty_expiry IS NOT NULL
         AND c.warranty_expiry BETWEEN date('now') AND date('now','+90 day')
         AND c.status <> 'retired' ${andLoc}`, p).n,

    /* -------------------------- scanning health ------------------------ */
    neverScanned: get(`SELECT COUNT(*) AS n FROM assets c WHERE c.scan_status = 'never' ${andLoc}`, p).n,
    scanFailed: get(`SELECT COUNT(*) AS n FROM assets c WHERE c.scan_status = 'failed' ${andLoc}`, p).n,
    staleScans: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE c.last_scanned_at IS NOT NULL
         AND c.last_scanned_at < datetime('now','-30 day') ${andLoc}`, p).n,
    scannedToday: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE c.last_scanned_at >= datetime('now','-1 day') ${andLoc}`, p).n,

    lowDisk: get(`
      SELECT COUNT(*) AS n FROM assets c
       WHERE c.disk_total_bytes > 0
         AND (c.disk_free_bytes * 100.0) / c.disk_total_bytes < 10 ${andLoc}`, p).n,
    softwareTitles: get(`
      SELECT COUNT(*) AS n FROM (
        SELECT s.name FROM asset_software s JOIN assets c ON c.id = s.asset_id
        ${locationId ? 'WHERE c.location_id = ?' : ''}
        GROUP BY s.name COLLATE NOCASE)`, p).n,
    softwareInstalls: get(`
      SELECT COUNT(*) AS n FROM asset_software s JOIN assets c ON c.id = s.asset_id
       ${locationId ? 'WHERE c.location_id = ?' : ''}`, p).n,
  };

  totals.assignmentRate = totals.endpoints
    ? Math.round((totals.assignedAssets / totals.endpoints) * 100)
    : 0;
  totals.scanCoverage = totals.assets
    ? Math.round(((totals.assets - totals.neverScanned) / totals.assets) * 100)
    : 0;

  const byLocation = all(`
    SELECT l.id, l.code, l.name, l.active, l.sync_enabled,
           (SELECT COUNT(*) FROM users u WHERE u.location_id = l.id) AS users,
           (SELECT COUNT(*) FROM users u WHERE u.location_id = l.id AND u.status = 'active') AS active_users,
           (SELECT COUNT(*) FROM assets c WHERE c.location_id = l.id) AS assets,
           (SELECT COUNT(*) FROM assets c WHERE c.location_id = l.id
              AND c.asset_type IN ('windows','linux','mac','vm','mobile')) AS endpoints,
           (SELECT COUNT(*) FROM assets c
             WHERE c.location_id = l.id
               AND EXISTS (SELECT 1 FROM assignments a WHERE a.asset_id = c.id AND a.end_date IS NULL)) AS assigned,
           (SELECT COUNT(*) FROM assets c
             WHERE c.location_id = l.id AND c.status <> 'retired'
               AND c.asset_type IN ('windows','linux','mac','vm','mobile')
               AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.asset_id = c.id AND a.end_date IS NULL)) AS unassigned,
           (SELECT COUNT(*) FROM assets c WHERE c.location_id = l.id AND c.scan_status = 'never') AS never_scanned,
           (SELECT MAX(finished_at) FROM sync_runs s WHERE s.location_id = l.id AND s.status = 'success') AS last_sync
      FROM locations l
     ORDER BY l.active DESC, l.name
  `);

  const byType = all(`
    SELECT asset_type, COUNT(*) AS n FROM assets ${scope.clause}
     GROUP BY asset_type ORDER BY n DESC
  `, p);

  const byDepartment = all(`
    SELECT COALESCE(NULLIF(department, ''), '(none)') AS department, COUNT(*) AS assets
      FROM assets ${scope.clause}
     GROUP BY COALESCE(NULLIF(department, ''), '(none)')
     ORDER BY assets DESC LIMIT 12
  `, p);

  const byStatus = all(`
    SELECT status, COUNT(*) AS n FROM assets ${scope.clause} GROUP BY status ORDER BY n DESC
  `, p);

  const byOs = all(`
    SELECT COALESCE(NULLIF(os, ''), '(unknown)') AS os, COUNT(*) AS n
      FROM assets ${scope.clause}
     GROUP BY COALESCE(NULLIF(os, ''), '(unknown)')
     ORDER BY n DESC LIMIT 8
  `, p);

  const byManufacturer = all(`
    SELECT COALESCE(NULLIF(manufacturer, ''), '(unknown)') AS manufacturer, COUNT(*) AS n
      FROM assets ${scope.clause}
     GROUP BY COALESCE(NULLIF(manufacturer, ''), '(unknown)')
     ORDER BY n DESC LIMIT 8
  `, p);

  const topSoftware = all(`
    SELECT s.name, COUNT(DISTINCT s.asset_id) AS installs
      FROM asset_software s JOIN assets c ON c.id = s.asset_id
     ${locationId ? 'WHERE c.location_id = ?' : ''}
     GROUP BY s.name COLLATE NOCASE
     ORDER BY installs DESC LIMIT 10
  `, p);

  const lowDiskAssets = all(`
    SELECT c.id, c.name, c.asset_type, c.disk_total_bytes, c.disk_free_bytes,
           CAST((c.disk_free_bytes * 100.0) / c.disk_total_bytes AS INTEGER) AS free_percent,
           l.code AS location_code
      FROM assets c JOIN locations l ON l.id = c.location_id
     WHERE c.disk_total_bytes > 0
       AND (c.disk_free_bytes * 100.0) / c.disk_total_bytes < 15 ${andLoc}
     ORDER BY free_percent ASC LIMIT 8
  `, p);

  const lowSupplies = all(`
    SELECT c.id, c.name, s.name AS supply, s.colour, s.percent, l.code AS location_code
      FROM asset_supplies s
      JOIN assets c ON c.id = s.asset_id
      JOIN locations l ON l.id = c.location_id
     WHERE s.percent IS NOT NULL AND s.percent <= 20 ${andLoc}
     ORDER BY s.percent ASC LIMIT 8
  `, p);

  const recentAssignments = all(`
    SELECT a.id, a.start_date, a.end_date, a.assignment_type,
           c.id AS asset_id, c.name AS asset_name,
           u.id AS user_id, u.display_name, u.username, l.name AS location_name,
           CASE WHEN a.end_date IS NULL THEN 1 ELSE 0 END AS is_active
      FROM assignments a
      JOIN assets c    ON c.id = a.asset_id
      JOIN users u     ON u.id = a.user_id
      JOIN locations l ON l.id = c.location_id
     ${locationId ? 'WHERE c.location_id = ?' : ''}
     ORDER BY a.id DESC LIMIT 10
  `, p);

  const recentlyDiscovered = all(`
    SELECT c.id, c.name, c.asset_type, c.ip_address, c.mac_vendor, c.first_seen,
           c.scan_status, l.code AS location_code
      FROM assets c JOIN locations l ON l.id = c.location_id
     WHERE c.source = 'scan' ${andLoc}
     ORDER BY c.id DESC LIMIT 8
  `, p);

  const recentActivity = all(`
    SELECT id, ts, actor, action, entity_type, entity_id, entity_label
      FROM audit_log ORDER BY id DESC LIMIT 12
  `);

  const lastSyncs = all(`
    SELECT s.*, l.name AS location_name, l.code AS location_code
      FROM sync_runs s LEFT JOIN locations l ON l.id = s.location_id
     ORDER BY s.id DESC LIMIT 5
  `);

  const lastScans = all(`
    SELECT r.id, r.target_name, r.started_at, r.finished_at, r.status, r.phase, r.progress,
           r.hosts_alive, r.hosts_probed, r.assets_created, r.assets_updated, r.assets_failed
      FROM scan_runs r ORDER BY r.id DESC LIMIT 5
  `);

  res.json({
    totals, byLocation, byType, byDepartment, byStatus, byOs, byManufacturer,
    topSoftware, lowDiskAssets, lowSupplies,
    recentAssignments, recentlyDiscovered, recentActivity, lastSyncs, lastScans,
  });
}));

module.exports = router;
