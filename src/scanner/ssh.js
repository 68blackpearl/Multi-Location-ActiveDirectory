'use strict';

const { execFile } = require('node:child_process');

/**
 * Linux and macOS inventory over the system OpenSSH client.
 *
 * Windows 10/11 and Server 2019+ ship an OpenSSH client, so there is nothing
 * to install. Authentication is key-based: the ssh client cannot take a
 * password non-interactively without a helper such as sshpass, which is not
 * available on Windows. Point a credential at a private key file instead.
 */

const DEFAULT_TIMEOUT = 30000;

function sshExecutable() {
  return process.env.SSH_PATH || 'ssh';
}

function runSsh(host, command, { username, keyPath, port = 22, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', `ConnectTimeout=${Math.max(5, Math.round(timeoutMs / 3000))}`,
    '-o', 'LogLevel=ERROR',
    '-p', String(port),
  ];
  if (keyPath) args.push('-i', keyPath);
  args.push(username ? `${username}@${host}` : host, command);

  return new Promise((resolve, reject) => {
    execFile(sshExecutable(), args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message).trim().split('\n').slice(0, 3).join(' ');
          return reject(new Error(detail || 'ssh failed'));
        }
        resolve(String(stdout));
      });
  });
}

/**
 * One shell script gathers everything in a single round trip, emitting
 * "key=value" lines and delimited blocks we parse below. Works on both
 * Linux and macOS by preferring portable commands and falling back.
 */
const PROBE = `
uname_s=$(uname -s 2>/dev/null); echo "kernel=$uname_s"
echo "kernel_release=$(uname -r 2>/dev/null)"
echo "arch=$(uname -m 2>/dev/null)"
echo "hostname=$(hostname 2>/dev/null)"
echo "uptime_seconds=$(cat /proc/uptime 2>/dev/null | cut -d' ' -f1 | cut -d'.' -f1)"
if [ -f /etc/os-release ]; then . /etc/os-release; echo "os_name=$NAME"; echo "os_version=$VERSION_ID"; echo "os_pretty=$PRETTY_NAME"; fi
if [ "$uname_s" = "Darwin" ]; then
  echo "os_name=macOS"
  echo "os_version=$(sw_vers -productVersion 2>/dev/null)"
  echo "os_build=$(sw_vers -buildVersion 2>/dev/null)"
  echo "model=$(sysctl -n hw.model 2>/dev/null)"
  echo "manufacturer=Apple"
  echo "cpu_name=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
  echo "cpu_logical=$(sysctl -n hw.logicalcpu 2>/dev/null)"
  echo "cpu_cores=$(sysctl -n hw.physicalcpu 2>/dev/null)"
  echo "memory_bytes=$(sysctl -n hw.memsize 2>/dev/null)"
  echo "serial_number=$(ioreg -l 2>/dev/null | awk -F'"' '/IOPlatformSerialNumber/{print $4; exit}')"
  echo "uptime_seconds=$(( $(date +%s) - $(sysctl -n kern.boottime 2>/dev/null | sed 's/.*sec = \\([0-9]*\\).*/\\1/') ))"
else
  echo "cpu_name=$(awk -F': ' '/model name/{print $2; exit}' /proc/cpuinfo 2>/dev/null)"
  echo "cpu_logical=$(grep -c ^processor /proc/cpuinfo 2>/dev/null)"
  echo "cpu_cores=$(awk -F': ' '/^cpu cores/{print $2; exit}' /proc/cpuinfo 2>/dev/null)"
  echo "memory_bytes=$(( $(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null) * 1024 ))"
  echo "manufacturer=$(cat /sys/class/dmi/id/sys_vendor 2>/dev/null)"
  echo "model=$(cat /sys/class/dmi/id/product_name 2>/dev/null)"
  echo "serial_number=$(cat /sys/class/dmi/id/product_serial 2>/dev/null)"
  echo "bios_vendor=$(cat /sys/class/dmi/id/bios_vendor 2>/dev/null)"
  echo "bios_version=$(cat /sys/class/dmi/id/bios_version 2>/dev/null)"
  echo "bios_date=$(cat /sys/class/dmi/id/bios_date 2>/dev/null)"
fi
echo "logged_on_user=$(who 2>/dev/null | awk '{print $1}' | sort -u | head -1)"
echo "---DISKS---"
df -Pk 2>/dev/null | tail -n +2 | grep -E '^/dev/' | awk '{print $1"|"$6"|"$2"|"$4}'
echo "---NICS---"
if command -v ip >/dev/null 2>&1; then
  ip -o link show 2>/dev/null | awk -F': ' '{print $2}' | while read n; do
    [ "$n" = "lo" ] && continue
    mac=$(cat /sys/class/net/$n/address 2>/dev/null)
    ips=$(ip -o -4 addr show dev $n 2>/dev/null | awk '{print $4}' | paste -sd, -)
    echo "$n|$mac|$ips"
  done
else
  ifconfig 2>/dev/null | awk '/^[a-z]/{iface=$1} /ether/{mac=$2} /inet /{print iface"|"mac"|"$2}' | sed 's/://'
fi
echo "---PACKAGES---"
if command -v dpkg-query >/dev/null 2>&1; then
  dpkg-query -W -f='\${Package}|\${Version}|\${Maintainer}\\n' 2>/dev/null
elif command -v rpm >/dev/null 2>&1; then
  rpm -qa --qf '%{NAME}|%{VERSION}-%{RELEASE}|%{VENDOR}\\n' 2>/dev/null
elif command -v pacman >/dev/null 2>&1; then
  pacman -Q 2>/dev/null | awk '{print $1"|"$2"|"}'
elif [ "$uname_s" = "Darwin" ]; then
  ls /Applications 2>/dev/null | sed 's/\\.app$//' | while read a; do
    v=$(defaults read "/Applications/$a.app/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)
    echo "$a|$v|"
  done
fi
echo "---END---
`;

function parseProbe(stdout) {
  const result = {
    fields: {}, disks: [], nics: [], packages: [],
  };
  let section = 'fields';

  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === '---DISKS---') { section = 'disks'; continue; }
    if (line === '---NICS---') { section = 'nics'; continue; }
    if (line === '---PACKAGES---') { section = 'packages'; continue; }
    if (line === '---END---') break;

    if (section === 'fields') {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index);
      const value = line.slice(index + 1).trim();
      if (value && value !== 'unknown') result.fields[key] = value;
      continue;
    }

    const parts = line.split('|');
    if (section === 'disks' && parts.length >= 4) {
      const sizeKb = Number(parts[2]);
      const freeKb = Number(parts[3]);
      result.disks.push({
        drive: parts[1] || parts[0],
        label: parts[0],
        size_bytes: Number.isFinite(sizeKb) ? sizeKb * 1024 : null,
        free_bytes: Number.isFinite(freeKb) ? freeKb * 1024 : null,
      });
    } else if (section === 'nics' && parts.length >= 2) {
      result.nics.push({ name: parts[0], mac_address: parts[1] || null, ip_addresses: parts[2] || null });
    } else if (section === 'packages' && parts[0]) {
      result.packages.push({ name: parts[0], version: parts[1] || null, publisher: parts[2] || null });
    }
  }
  return result;
}

/** Inventory one host. Throws when SSH cannot connect or authenticate. */
async function scan(host, credential = {}) {
  const started = Date.now();
  const stdout = await runSsh(host, PROBE, {
    username: credential.username,
    keyPath: credential.ssh_key_path,
    port: credential.port || 22,
  });

  const { fields, disks, nics, packages } = parseProbe(stdout);
  const isMac = String(fields.kernel || '').toLowerCase() === 'darwin';

  const totalBytes = disks.reduce((sum, d) => sum + (d.size_bytes || 0), 0);
  const freeBytes = disks.reduce((sum, d) => sum + (d.free_bytes || 0), 0);
  const primaryNic = nics.find((n) => n.mac_address) || null;

  return {
    ok: true,
    host,
    protocol: 'ssh',
    duration_ms: Date.now() - started,
    asset_type: isMac ? 'mac' : 'linux',
    system: {
      name: fields.hostname || host,
      manufacturer: fields.manufacturer || null,
      model: fields.model || null,
      serial_number: fields.serial_number || null,
      logged_on_user: fields.logged_on_user || null,
      memory_bytes: Number(fields.memory_bytes) || null,
      uptime_seconds: Number(fields.uptime_seconds) || null,
      is_virtual: /kvm|qemu|vmware|virtualbox|xen/i.test(`${fields.manufacturer} ${fields.model}`),
    },
    os: {
      caption: fields.os_pretty || fields.os_name || fields.kernel || null,
      version: fields.os_version || fields.kernel_release || null,
      build: fields.os_build || null,
      architecture: fields.arch || null,
    },
    bios: {
      vendor: fields.bios_vendor || null,
      version: fields.bios_version || null,
      release_date: fields.bios_date || null,
    },
    cpu_summary: {
      name: fields.cpu_name || null,
      cores: Number(fields.cpu_cores) || null,
      logical: Number(fields.cpu_logical) || null,
    },
    processors: fields.cpu_name
      ? [{ name: fields.cpu_name, cores: Number(fields.cpu_cores) || null, logical: Number(fields.cpu_logical) || null }]
      : [],
    disks,
    disk_total_bytes: totalBytes || null,
    disk_free_bytes: freeBytes || null,
    network: nics,
    mac_address: primaryNic ? primaryNic.mac_address : null,
    software: packages.map((p) => ({ ...p, package_type: isMac ? 'app' : 'package' })),
    memory: [],
    updates: [],
  };
}

/** Is an ssh client available at all? Used to give a clear error up front. */
function available() {
  return new Promise((resolve) => {
    execFile(sshExecutable(), ['-V'], { timeout: 5000, windowsHide: true }, (err) => resolve(!err));
  });
}

module.exports = { scan, available, runSsh };
