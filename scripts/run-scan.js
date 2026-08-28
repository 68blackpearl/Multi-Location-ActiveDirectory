#!/usr/bin/env node
'use strict';

/**
 * Command-line network scan, for running from Task Scheduler:
 *
 *   node scripts/run-scan.js                  every enabled target
 *   node scripts/run-scan.js "HQ workstations"  only these targets, by name
 *   node scripts/run-scan.js --range 10.0.0.0/24 --location HQ
 *
 * Exits non-zero if any target fails, so the scheduled task shows as failed.
 */

const { all, get } = require('../src/db');
const scanner = require('../src/scanner');
const { expandTarget } = require('../src/scanner/targets');

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index > -1 ? process.argv[index + 1] : null;
}

(async function main() {
  const range = argValue('--range');
  const locationCode = argValue('--location');
  const names = process.argv.slice(2).filter((a) => !a.startsWith('--'))
    .filter((a) => a !== range && a !== locationCode);

  /* ------------------------- ad-hoc range from the CLI ------------------ */
  if (range) {
    const location = locationCode
      ? get('SELECT * FROM locations WHERE code = ? COLLATE NOCASE', [locationCode])
      : get('SELECT * FROM locations WHERE active = 1 ORDER BY id LIMIT 1');
    if (!location) {
      console.error(`  ! No location${locationCode ? ` with the code "${locationCode}"` : ' is configured'}.`);
      process.exit(1);
    }

    let hosts;
    try {
      hosts = expandTarget(range);
    } catch (err) {
      console.error(`  ! ${err.message}`);
      process.exit(1);
    }

    const methods = (argValue('--methods') || 'discovery,windows,snmp').split(',');
    const credentials = scanner.credentialsFor(
      all('SELECT id FROM scan_credentials WHERE active = 1').map((c) => c.id)
    );

    console.log(`  Scanning ${hosts.length} host(s) in ${range} for ${location.name}...`);
    try {
      const result = await scanner.runScan({
        hosts, methods, credentials,
        locationId: location.id,
        targetName: `Scheduled: ${range}`,
        actor: 'scheduled-task',
      });
      console.log(`  Done. ${result.alive} responded, ${result.created} new, ${result.updated} updated, ${result.failed} failed.`);
      process.exit(result.failed && !result.alive ? 1 : 0);
    } catch (err) {
      console.error(`  ! ${err.message}`);
      process.exit(1);
    }
  }

  /* --------------------------- saved targets ---------------------------- */
  const targets = names.length
    ? names.map((name) => {
        const row = get('SELECT * FROM scan_targets WHERE name = ? COLLATE NOCASE', [name]);
        if (!row) {
          console.error(`  ! No scan target named "${name}"`);
          process.exitCode = 1;
        }
        return row;
      }).filter(Boolean)
    : all('SELECT * FROM scan_targets WHERE enabled = 1');

  if (!targets.length) {
    console.error('  ! Nothing to scan. Create an enabled scan target first, or pass --range.');
    process.exit(1);
  }

  let failures = 0;
  for (const target of targets) {
    process.stdout.write(`  Scanning ${target.name} (${target.value})... `);
    try {
      const started = scanner.startTargetScan(target.id, { actor: 'scheduled-task' });
      await started.promise;
      console.log('done');
    } catch (err) {
      failures += 1;
      console.log('FAILED');
      console.error(`    ${err.message}`);
    }
  }

  console.log(`\n  ${targets.length - failures}/${targets.length} target(s) scanned.`);
  process.exit(failures ? 1 : 0);
})();
