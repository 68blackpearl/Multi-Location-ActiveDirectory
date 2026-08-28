'use strict';

const net = require('node:net');
const dns = require('node:dns').promises;
const { execFile } = require('node:child_process');

const { lookupVendor } = require('./oui');

/**
 * Agentless host discovery.
 *
 * A TCP connect sweep rather than an ICMP ping sweep: raw ICMP sockets need
 * administrator rights on Windows, while a TCP connect does not, and the open
 * ports double as the fingerprint we use to guess what the device is.
 */

const PROBE_PORTS = [
  { port: 445,  service: 'smb' },
  { port: 135,  service: 'msrpc' },
  { port: 3389, service: 'rdp' },
  { port: 5985, service: 'winrm' },
  { port: 22,   service: 'ssh' },
  { port: 80,   service: 'http' },
  { port: 443,  service: 'https' },
  { port: 9100, service: 'jetdirect' },
  { port: 515,  service: 'lpd' },
  { port: 631,  service: 'ipp' },
  { port: 23,   service: 'telnet' },
  { port: 139,  service: 'netbios' },
  { port: 21,   service: 'ftp' },
  { port: 8080, service: 'http-alt' },
  { port: 1433, service: 'mssql' },
  { port: 3306, service: 'mysql' },
  { port: 5432, service: 'postgres' },
  { port: 548,  service: 'afp' },
];

/** Try one TCP port. Resolves true if something accepted the connection. */
function probePort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

async function probeHost(host, { timeoutMs = 600, ports = PROBE_PORTS } = {}) {
  const results = await Promise.all(
    ports.map(async (p) => ((await probePort(host, p.port, timeoutMs)) ? p : null))
  );
  return results.filter(Boolean);
}

/** Reverse DNS, best effort. */
async function reverseDns(host) {
  try {
    const names = await dns.reverse(host);
    return names[0] || null;
  } catch {
    return null;
  }
}

/** Forward-resolve a host name so we always end up with an address too. */
async function resolveHost(name) {
  try {
    const { address } = await dns.lookup(name, { family: 4 });
    return address;
  } catch {
    return null;
  }
}

/**
 * Read the local ARP cache. Only useful for hosts on the same broadcast
 * domain as the portal server, but that is exactly where a subnet sweep runs.
 */
function readArpTable() {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32';
    execFile(isWindows ? 'arp' : '/usr/sbin/arp', ['-a'], { timeout: 10000 }, (err, stdout) => {
      const table = new Map();
      if (err || !stdout) return resolve(table);

      for (const line of String(stdout).split(/\r?\n/)) {
        // Windows: "  10.0.0.1    aa-bb-cc-dd-ee-ff   dynamic"
        // Unix:    "host (10.0.0.1) at aa:bb:cc:dd:ee:ff on en0"
        const ip = (line.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/) || [])[1];
        const mac = (line.match(/([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i) || [])[0];
        if (ip && mac) table.set(ip, mac.replace(/-/g, ':').toUpperCase());
      }
      resolve(table);
    });
  });
}

/** Guess what a device is from the ports it answers on. */
function classify(openPorts, hostname, snmpDescr) {
  const open = new Set(openPorts.map((p) => p.port));
  const descr = String(snmpDescr || '').toLowerCase();

  if (descr.includes('printer') || descr.includes('laserjet') || descr.includes('officejet')) return 'printer';
  if (open.has(9100) || open.has(515) || open.has(631)) return 'printer';
  if (descr.includes('switch')) return 'switch';
  if (descr.includes('router') || descr.includes('gateway')) return 'router';
  if (descr.includes('firewall') || descr.includes('fortigate') || descr.includes('palo alto')) return 'firewall';
  if (descr.includes('access point') || descr.includes('wireless')) return 'access_point';

  if (open.has(445) || open.has(135) || open.has(3389) || open.has(5985)) return 'windows';
  if (open.has(548)) return 'mac';
  if (open.has(22) && !open.has(445)) return 'linux';
  if (open.size) return 'other';
  return 'unknown';
}

const SERVICE_HINT = {
  windows: 'windows', linux: 'ssh', mac: 'ssh',
  printer: 'snmp', switch: 'snmp', router: 'snmp', firewall: 'snmp', access_point: 'snmp',
};

/** Which deep-scan method suits a discovered device. */
function suggestedMethod(assetType) {
  return SERVICE_HINT[assetType] || null;
}

/**
 * Sweep a list of hosts. Calls onProgress(done, total) as it goes and returns
 * only the hosts that answered.
 */
async function sweep(hosts, { concurrency = 64, timeoutMs = 600, onProgress, signal } = {}) {
  const alive = [];
  let done = 0;
  let index = 0;

  async function worker() {
    while (index < hosts.length) {
      if (signal && signal.aborted) return;
      const host = hosts[index++];

      const openPorts = await probeHost(host, { timeoutMs });
      if (openPorts.length) {
        const isAddress = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
        const hostname = isAddress ? await reverseDns(host) : host;
        const address = isAddress ? host : await resolveHost(host);
        alive.push({ host, address, hostname, openPorts });
      }

      done += 1;
      if (onProgress && (done % 8 === 0 || done === hosts.length)) onProgress(done, hosts.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, worker));

  // One ARP read at the end is far cheaper than one per host.
  const arp = await readArpTable();
  for (const entry of alive) {
    const mac = entry.address ? arp.get(entry.address) : null;
    entry.mac = mac || null;
    entry.macVendor = mac ? lookupVendor(mac) : null;
  }

  return alive;
}

module.exports = { sweep, probeHost, probePort, classify, suggestedMethod, reverseDns, readArpTable, PROBE_PORTS };
