'use strict';

/**
 * MAC address vendor lookup.
 *
 * The official IEEE OUI registry is ~35k entries and changes constantly, so
 * rather than bundle a stale copy we keep the prefixes an office network
 * actually runs into. Drop extra "AA:BB:CC": "Vendor" pairs into
 * data/oui-extra.json to extend it without touching this file.
 */

const fs = require('node:fs');
const path = require('node:path');

const BUILT_IN = {
  // Virtualisation - worth spotting because these are not physical machines
  '00:05:69': 'VMware', '00:0C:29': 'VMware', '00:1C:14': 'VMware', '00:50:56': 'VMware',
  '00:15:5D': 'Microsoft Hyper-V', '00:03:FF': 'Microsoft', '00:1D:D8': 'Microsoft',
  '08:00:27': 'Oracle VirtualBox', '0A:00:27': 'Oracle VirtualBox',
  '52:54:00': 'QEMU/KVM', '00:16:3E': 'Xen',
  '00:1C:42': 'Parallels', '02:42:AC': 'Docker',

  // PC and server makers
  '00:14:22': 'Dell', '00:1E:C9': 'Dell', '00:21:9B': 'Dell', '00:24:E8': 'Dell',
  'B8:2A:72': 'Dell', 'D4:BE:D9': 'Dell', 'F8:BC:12': 'Dell', '18:66:DA': 'Dell',
  '00:1A:A0': 'Dell', '84:2B:2B': 'Dell', 'A4:BB:6D': 'Dell', '54:BF:64': 'Dell',
  '00:0B:CD': 'HP', '00:1B:78': 'HP', '00:23:7D': 'HP', '3C:D9:2B': 'HP',
  '9C:8E:99': 'HP', 'B4:B5:2F': 'HP', '00:25:B3': 'HP', '10:60:4B': 'HP',
  '00:21:5A': 'HP', '2C:41:38': 'HP', '80:C1:6E': 'HP', '98:E7:F4': 'HP',
  '00:21:CC': 'Lenovo', '00:59:07': 'Lenovo', '54:EE:75': 'Lenovo', '8C:16:45': 'Lenovo',
  'E4:54:E8': 'Lenovo', '48:2A:E3': 'Lenovo', '00:12:FE': 'Lenovo',
  '00:1B:63': 'Apple', '00:25:00': 'Apple', '3C:07:54': 'Apple', 'A4:5E:60': 'Apple',
  'F0:18:98': 'Apple', '8C:85:90': 'Apple', 'AC:BC:32': 'Apple', '00:CD:FE': 'Apple',
  '00:0A:27': 'Apple', '68:AB:1E': 'Apple', 'D0:81:7A': 'Apple',
  '00:07:E9': 'Intel', '00:1B:21': 'Intel', '00:1E:67': 'Intel', '8C:16:45': 'Intel',
  'A4:4C:C8': 'Intel', '94:C6:91': 'Intel', '00:15:17': 'Intel',
  '00:15:F2': 'ASUS', '00:1B:FC': 'ASUS', '2C:56:DC': 'ASUS', '50:46:5D': 'ASUS',
  '00:19:DB': 'MSI', '00:16:17': 'MSI', '30:9C:23': 'Micro-Star',
  '00:E0:4C': 'Realtek', '52:54:AB': 'Realtek',
  '00:1C:C4': 'Fujitsu', '00:19:99': 'Fujitsu', '00:0B:5D': 'Fujitsu',
  '00:11:0A': 'Toshiba', '00:1C:7E': 'Toshiba', '00:00:39': 'Toshiba',
  '00:24:81': 'Acer', '00:1E:68': 'Acer',

  // Printers
  '00:00:48': 'Epson', '00:26:AB': 'Epson', 'A4:EE:57': 'Epson',
  '00:00:74': 'Ricoh', '00:26:73': 'Ricoh', '58:38:79': 'Ricoh',
  '00:1B:A9': 'Brother', '00:80:77': 'Brother', '30:05:5C': 'Brother',
  '00:00:85': 'Canon', '00:1E:8F': 'Canon', '2C:9E:FC': 'Canon', '88:87:17': 'Canon',
  '00:00:AA': 'Xerox', '00:20:5B': 'Xerox', '9C:93:4E': 'Xerox',
  '00:17:C8': 'Kyocera', '00:C0:EE': 'Kyocera',
  '00:20:6B': 'Konica Minolta', '00:60:B0': 'Konica Minolta',
  '00:01:E6': 'HP Printer', '00:04:EA': 'HP Printer', '00:11:85': 'HP Printer',
  '00:0D:9D': 'HP Printer', '00:1F:29': 'HP Printer', '00:30:C1': 'HP Printer',
  '00:0E:7F': 'HP Printer', '3C:52:82': 'HP Printer',
  '08:00:37': 'Fuji Xerox', '00:00:F4': 'Allied Telesis',
  '00:80:92': 'Silex/Print server', '00:40:01': 'Zebra',

  // Network gear
  '00:00:0C': 'Cisco', '00:1A:A1': 'Cisco', '00:1B:D4': 'Cisco', '00:26:0B': 'Cisco',
  'F4:CF:E2': 'Cisco', '00:0F:34': 'Cisco', '00:24:97': 'Cisco', '6C:20:56': 'Cisco',
  'B0:AA:77': 'Cisco', '00:1D:A1': 'Cisco', '00:24:C4': 'Cisco',
  '00:0C:42': 'MikroTik', '4C:5E:0C': 'MikroTik', '48:8F:5A': 'MikroTik', '6C:3B:6B': 'MikroTik',
  '00:1D:7E': 'Cisco-Linksys', '00:14:BF': 'Cisco-Linksys', '48:F8:B3': 'Linksys',
  '00:09:0F': 'Fortinet', '00:15:6D': 'Ubiquiti', '24:A4:3C': 'Ubiquiti',
  '74:83:C2': 'Ubiquiti', 'B4:FB:E4': 'Ubiquiti', 'FC:EC:DA': 'Ubiquiti', '78:8A:20': 'Ubiquiti',
  '00:18:0A': 'Meraki', '00:0B:86': 'Aruba', '6C:F3:7F': 'Aruba', '94:B4:0F': 'Aruba',
  '00:1F:45': 'Enterasys', '00:04:96': 'Extreme Networks',
  '00:E0:2B': 'Extreme Networks', '00:12:F2': 'Brocade',
  'B0:5A:DA': 'HP/Aruba', '00:24:A8': 'ProCurve', '00:1C:2E': 'ProCurve',
  '00:26:F2': 'Netgear', '00:14:6C': 'Netgear', '20:4E:7F': 'Netgear', 'A0:40:A0': 'Netgear',
  '00:1E:58': 'D-Link', '00:26:5A': 'D-Link', '1C:7E:E5': 'D-Link', '78:54:2E': 'D-Link',
  '00:15:E9': 'D-Link', '00:0F:B5': 'Netgear', '00:1F:33': 'Netgear',
  '00:25:9C': 'TP-Link', '14:CC:20': 'TP-Link', '50:C7:BF': 'TP-Link', 'A4:2B:B0': 'TP-Link',
  '00:1D:0F': 'TP-Link', 'EC:08:6B': 'TP-Link',
  '00:11:32': 'Synology', '00:08:9B': 'ICP Electronics', '00:D0:B8': 'Iomega',
  '00:14:FD': 'Thecus', '00:1B:11': 'D-Link NAS', '24:5E:BE': 'QNAP',
  '00:04:0E': 'AVM', '38:10:D5': 'AVM/FRITZ!Box',
  '00:1C:B3': 'Apple AirPort', '00:0D:93': 'Apple AirPort',
  '00:50:C2': 'IEEE Registration Authority',

  // Phones, cameras, UPS
  '00:04:F2': 'Polycom', '00:0E:08': 'Cisco/Sipura', '00:15:65': 'Yealink',
  '80:5E:C0': 'Yealink', '00:1F:9F': 'Yealink', '00:04:13': 'Snom',
  '00:40:8C': 'Axis Communications', 'AC:CC:8E': 'Axis Communications',
  '00:0F:7C': 'ACTi', '00:18:AE': 'Hikvision', '44:19:B6': 'Hikvision',
  'BC:AD:28': 'Hikvision', '00:12:12': 'Dahua', '90:02:A9': 'Dahua',
  '00:C0:B7': 'APC', '00:20:85': 'APC', '28:29:86': 'APC',
  '00:03:EA': 'Eaton', '00:20:36': 'Eaton/Powerware',
};

let extra = null;

function loadExtra() {
  if (extra !== null) return extra;
  extra = {};
  try {
    const file = path.join(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'oui-extra.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [prefix, vendor] of Object.entries(parsed)) {
        extra[normalisePrefix(prefix)] = vendor;
      }
      console.log(`  [oui] Loaded ${Object.keys(extra).length} extra vendor prefix(es).`);
    }
  } catch (err) {
    console.error('  [oui] Could not read oui-extra.json:', err.message);
  }
  return extra;
}

function normalisePrefix(text) {
  const hex = String(text).replace(/[^0-9a-f]/gi, '').toUpperCase();
  return hex.slice(0, 6).replace(/(..)(..)(..)/, '$1:$2:$3');
}

/** Return the vendor for a MAC address, or null when the prefix is unknown. */
function lookupVendor(mac) {
  if (!mac) return null;
  const prefix = normalisePrefix(mac);
  if (prefix.length < 8) return null;
  return loadExtra()[prefix] || BUILT_IN[prefix] || null;
}

/** Locally administered MACs are almost always virtual or randomised. */
function isLocallyAdministered(mac) {
  if (!mac) return false;
  const firstOctet = parseInt(String(mac).replace(/[^0-9a-f]/gi, '').slice(0, 2), 16);
  return Number.isFinite(firstOctet) && (firstOctet & 0x02) !== 0;
}

module.exports = { lookupVendor, isLocallyAdministered, normalisePrefix };
