'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { parseJson } = require('../helpers');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'Scan-Windows.ps1');

function powershellExecutable() {
  return process.env.POWERSHELL_PATH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
}

/**
 * Run the WMI collector against a batch of hosts.
 *
 * Batching matters: starting PowerShell costs about a second, so scanning 50
 * machines one process at a time would waste a minute before any real work.
 */
function scanBatch(hosts, credential = {}, { include = ['software', 'updates'], timeoutMs = 15 * 60 * 1000 } = {}) {
  if (!hosts.length) return Promise.resolve([]);

  const outFile = path.join(os.tmpdir(), `scan-win-${crypto.randomBytes(6).toString('hex')}.json`);
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT,
    '-ComputerName', hosts.join(','),
    '-OutFile', outFile,
    '-Include', include.join(','),
  ];
  if (credential.username && credential.password) {
    args.push('-Username', credential.username, '-Password', credential.password);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(powershellExecutable(), args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`The Windows scan timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not start PowerShell (${powershellExecutable()}): ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      let payload = null;
      try {
        if (fs.existsSync(outFile)) payload = parseJson(fs.readFileSync(outFile, 'utf8'));
      } catch (err) {
        return reject(new Error(`Could not read the scan output: ${err.message}`));
      } finally {
        fs.rm(outFile, { force: true }, () => {});
      }

      if (!payload) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-6).join('\n');
        return reject(new Error(`The Windows scan produced no output (exit ${code}). ${detail}`));
      }
      // A single result may come back as an object rather than an array.
      resolve(Array.isArray(payload) ? payload : [payload]);
    });
  });
}

/** Convenience wrapper for a single host. */
async function scan(host, credential, options) {
  const [result] = await scanBatch([host], credential, options);
  if (!result) throw new Error('The scanner returned no result for that host');
  if (!result.ok) throw new Error(result.error || 'The WMI scan failed');
  return result;
}

module.exports = { scan, scanBatch };
