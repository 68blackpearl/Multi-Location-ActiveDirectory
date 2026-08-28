#!/usr/bin/env node
'use strict';

/**
 * Command-line directory sync, for running from Task Scheduler:
 *
 *   node scripts/run-sync.js            all sync-enabled locations
 *   node scripts/run-sync.js HQ BR1     only these location codes
 *   node scripts/run-sync.js --auto-assign
 *
 * Exits non-zero if any location fails, so the scheduled task shows as failed.
 */

const { all, get } = require('../src/db');
const { syncLocation } = require('../src/adsync');

(async function main() {
  const args = process.argv.slice(2);
  const autoAssign = args.includes('--auto-assign');
  const codes = args.filter((a) => !a.startsWith('--'));

  const targets = codes.length
    ? codes.map((code) => {
        const row = get('SELECT * FROM locations WHERE code = ? COLLATE NOCASE', [code]);
        if (!row) {
          console.error(`  ! No location with the code "${code}"`);
          process.exitCode = 1;
        }
        return row;
      }).filter(Boolean)
    : all('SELECT * FROM locations WHERE sync_enabled = 1 AND active = 1');

  if (!targets.length) {
    console.error('  ! Nothing to sync. Enable AD sync on at least one location first.');
    process.exit(1);
  }

  let failures = 0;
  for (const location of targets) {
    process.stdout.write(`  Syncing ${location.name} (${location.code})… `);
    try {
      const result = await syncLocation(location.id, { actor: 'scheduled-task', autoAssign });
      console.log('ok');
      console.log(`    ${result.message}`);
    } catch (err) {
      failures += 1;
      console.log('FAILED');
      console.error(`    ${err.message}`);
    }
  }

  console.log(`\n  Done. ${targets.length - failures}/${targets.length} location(s) synchronised.`);
  process.exit(failures ? 1 : 0);
})();
