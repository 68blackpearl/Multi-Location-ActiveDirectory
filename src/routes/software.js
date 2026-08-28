'use strict';

const express = require('express');
const { all, get } = require('../db');
const { asyncRoute, httpError, parsePaging, parseSort, toCsv } = require('../helpers');

const router = express.Router();

/**
 * The software catalogue: one row per title across the whole estate, with
 * install counts. This is the view that answers "how many copies of X are we
 * actually running" without trusting anybody's spreadsheet.
 */

const SORTABLE = ['name', 'publisher', 'installs', 'versions', 'newest_version'];

function buildFilters(query) {
  const where = [];
  const params = [];

  if (query.q) {
    const term = `%${query.q}%`;
    where.push('(s.name LIKE ? OR s.publisher LIKE ?)');
    params.push(term, term);
  }
  if (query.publisher) { where.push('s.publisher = ?'); params.push(query.publisher); }
  if (query.location_id) { where.push('a.location_id = ?'); params.push(query.location_id); }
  if (query.asset_type) { where.push('a.asset_type = ?'); params.push(query.asset_type); }

  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

router.get('/', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const { limit, page, offset } = parsePaging(req.query);
  const { column, direction } = parseSort(req.query, SORTABLE, 'installs');
  const dir = req.query.sort ? direction : 'DESC';

  const total = get(`
    SELECT COUNT(*) AS n FROM (
      SELECT s.name FROM asset_software s JOIN assets a ON a.id = s.asset_id
      ${clause} GROUP BY s.name COLLATE NOCASE
    )`, params).n;

  const rows = all(`
    SELECT s.name,
           MAX(s.publisher)                        AS publisher,
           COUNT(DISTINCT s.asset_id)              AS installs,
           COUNT(DISTINCT COALESCE(s.version,''))  AS versions,
           MAX(s.version)                          AS newest_version,
           MIN(s.version)                          AS oldest_version,
           MAX(s.install_date)                     AS latest_install,
           SUM(COALESCE(s.size_bytes, 0))          AS total_size
      FROM asset_software s
      JOIN assets a ON a.id = s.asset_id
      ${clause}
     GROUP BY s.name COLLATE NOCASE
     ORDER BY ${column} ${dir}, s.name COLLATE NOCASE ASC
     LIMIT ? OFFSET ?
  `, [...params, limit, offset]);

  res.json({ total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), rows });
}));

router.get('/export', asyncRoute((req, res) => {
  const { clause, params } = buildFilters(req.query);
  const rows = all(`
    SELECT s.name,
           MAX(s.publisher) AS publisher,
           COUNT(DISTINCT s.asset_id) AS installs,
           COUNT(DISTINCT COALESCE(s.version,'')) AS versions,
           MAX(s.version) AS newest_version
      FROM asset_software s JOIN assets a ON a.id = s.asset_id
      ${clause}
     GROUP BY s.name COLLATE NOCASE
     ORDER BY installs DESC
  `, params);

  const csv = toCsv(rows, [
    { key: 'name', label: 'Software' },
    { key: 'publisher', label: 'Publisher' },
    { key: 'installs', label: 'Installations' },
    { key: 'versions', label: 'Distinct Versions' },
    { key: 'newest_version', label: 'Newest Version' },
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="software.csv"');
  res.send('﻿' + csv);
}));

router.get('/publishers', asyncRoute((req, res) => {
  res.json(all(`
    SELECT publisher, COUNT(DISTINCT name) AS titles, COUNT(*) AS installs
      FROM asset_software
     WHERE publisher IS NOT NULL AND publisher <> ''
     GROUP BY publisher COLLATE NOCASE
     ORDER BY installs DESC
     LIMIT 100
  `));
}));

/** Everywhere one title is installed, broken down by version. */
router.get('/detail', asyncRoute((req, res) => {
  const name = req.query.name;
  if (!name) throw httpError(400, 'A software name is required');

  const versions = all(`
    SELECT COALESCE(NULLIF(s.version, ''), '(no version)') AS version,
           COUNT(DISTINCT s.asset_id) AS installs
      FROM asset_software s
     WHERE s.name = ? COLLATE NOCASE
     GROUP BY version
     ORDER BY installs DESC
  `, [name]);

  const installs = all(`
    SELECT a.id, a.name, a.asset_type, a.os, a.department, a.status,
           l.name AS location_name, l.code AS location_code,
           s.version, s.install_date, s.architecture,
           u.display_name AS assigned_to
      FROM asset_software s
      JOIN assets a ON a.id = s.asset_id
      JOIN locations l ON l.id = a.location_id
      LEFT JOIN assignments asg ON asg.asset_id = a.id AND asg.end_date IS NULL
      LEFT JOIN users u ON u.id = asg.user_id
     WHERE s.name = ? COLLATE NOCASE
     ORDER BY a.name
     LIMIT 500
  `, [name]);

  const summary = get(`
    SELECT MAX(publisher) AS publisher, COUNT(DISTINCT asset_id) AS installs
      FROM asset_software WHERE name = ? COLLATE NOCASE
  `, [name]);

  res.json({ name, publisher: summary.publisher, installs: summary.installs, versions, assets: installs });
}));

module.exports = router;
