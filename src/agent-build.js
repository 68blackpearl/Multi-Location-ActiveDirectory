'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { DATA_DIR } = require('./db');
const { httpError } = require('./helpers');

/**
 * Builds the agent installer.
 *
 * The C# compiler that ships with the .NET Framework is used, so the portal
 * server needs no build tools installed. The server address and enrolment
 * token are compiled in, which is the whole point: whoever runs the installer
 * only has to double-click it.
 *
 * Builds are cached per (server, token, version) - the same token always
 * yields the same file, and a second download costs nothing.
 */

const SCRIPT = path.join(__dirname, '..', 'agent', 'build-agent.ps1');
const SOURCE = path.join(__dirname, '..', 'agent', 'src', 'ITAssetAgent.cs');
const CACHE_DIR = path.join(DATA_DIR, 'agent-builds');
const AGENT_VERSION = '1.0.0';

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

function powershellExecutable() {
  return process.env.POWERSHELL_PATH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
}

/** Is building an installer possible on this machine at all? */
function capability() {
  if (process.platform !== 'win32') {
    return { available: false, reason: 'Building the .exe needs Windows - the portal is running on ' + process.platform + '.' };
  }
  if (!fs.existsSync(SOURCE)) {
    return { available: false, reason: 'The agent source is missing from agent/src.' };
  }

  const roots = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework'),
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (!entry.startsWith('v4.')) continue;
      if (fs.existsSync(path.join(root, entry, 'csc.exe'))) {
        return { available: true, compiler: path.join(root, entry, 'csc.exe') };
      }
    }
  }
  return {
    available: false,
    reason: 'No .NET Framework 4.x C# compiler (csc.exe) was found on the portal server, so the .exe cannot be built here.',
  };
}

function cacheKey(server, token) {
  return crypto.createHash('sha256')
    .update(`${server}|${token}|${AGENT_VERSION}|${sourceStamp()}`)
    .digest('hex')
    .slice(0, 20);
}

/** Include the source's mtime so editing the agent invalidates the cache. */
function sourceStamp() {
  try {
    return String(fs.statSync(SOURCE).mtimeMs);
  } catch {
    return '0';
  }
}

/**
 * Produce the installer for a given server + token, building it if the
 * cached copy is missing. Resolves with the path to the .exe.
 */
function build({ server, token }) {
  const can = capability();
  if (!can.available) throw httpError(501, can.reason);
  if (!server) throw httpError(400, 'A server address is required');
  if (!token) throw httpError(400, 'An enrolment token is required');

  const outFile = path.join(CACHE_DIR, `ITAssetAgent-${cacheKey(server, token)}.exe`);
  if (fs.existsSync(outFile) && fs.statSync(outFile).size > 1024) {
    return Promise.resolve(outFile);
  }

  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT,
    '-Server', server,
    '-Token', token,
    '-OutFile', outFile,
    '-Version', AGENT_VERSION,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(powershellExecutable(), args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });

    const timer = setTimeout(() => {
      child.kill();
      reject(httpError(504, 'Building the installer timed out.'));
    }, 120000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(httpError(500, `Could not start PowerShell to build the installer: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !fs.existsSync(outFile)) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-8).join('\n');
        return reject(httpError(500, `Building the installer failed (exit ${code}).\n${detail}`));
      }
      resolve(outFile);
    });
  });
}

/** Drop cached builds - used when the agent source changes. */
function clearCache() {
  let removed = 0;
  for (const file of fs.readdirSync(CACHE_DIR)) {
    if (!file.endsWith('.exe')) continue;
    try { fs.rmSync(path.join(CACHE_DIR, file)); removed += 1; } catch { /* in use */ }
  }
  return removed;
}

module.exports = { build, capability, clearCache, CACHE_DIR, AGENT_VERSION };
