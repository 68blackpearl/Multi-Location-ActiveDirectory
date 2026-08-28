'use strict';

/**
 * Turning a target expression into a concrete list of hosts to probe.
 *
 * Accepted forms, comma or newline separated:
 *   10.0.0.0/24              CIDR block
 *   10.0.0.1-10.0.0.254      explicit range
 *   10.0.0.1-254             short range (last octet)
 *   10.0.0.5                 single address
 *   server01.corp.local      single host name
 */

const MAX_HOSTS = 65536;

function ipToLong(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255 || part.trim() === '') return null;
    value = value * 256 + n;
  }
  return value;
}

function longToIp(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

const isIpv4 = (text) => ipToLong(text) !== null;

function expandCidr(text) {
  const [base, bitsText] = text.split('/');
  const bits = Number(bitsText);
  const baseLong = ipToLong(base);
  if (baseLong === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    throw new Error(`"${text}" is not a valid CIDR block`);
  }
  const size = 2 ** (32 - bits);
  const network = baseLong & (size === 4294967296 ? 0 : ~(size - 1) >>> 0);

  // Skip the network and broadcast addresses on anything wider than a /31.
  const first = size > 2 ? network + 1 : network;
  const last = size > 2 ? network + size - 2 : network + size - 1;
  return { first, last };
}

function expandRange(text) {
  const [fromText, toText] = text.split('-').map((s) => s.trim());
  const first = ipToLong(fromText);
  if (first === null) throw new Error(`"${fromText}" is not a valid IPv4 address`);

  let last;
  if (isIpv4(toText)) {
    last = ipToLong(toText);
  } else {
    // Short form: 10.0.0.1-254
    const lastOctet = Number(toText);
    if (!Number.isInteger(lastOctet) || lastOctet < 0 || lastOctet > 255) {
      throw new Error(`"${text}" is not a valid range`);
    }
    last = (first & 0xffffff00) + lastOctet;
  }
  if (last < first) throw new Error(`"${text}" runs backwards`);
  return { first, last };
}

/** Expand a target expression into { hosts, names } without duplicates. */
function expandTarget(expression) {
  const pieces = String(expression || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const hosts = [];
  const seen = new Set();
  const add = (host) => {
    if (seen.has(host)) return;
    seen.add(host);
    hosts.push(host);
  };

  for (const piece of pieces) {
    let span = null;
    if (piece.includes('/')) span = expandCidr(piece);
    else if (piece.includes('-')) span = expandRange(piece);
    else if (isIpv4(piece)) span = { first: ipToLong(piece), last: ipToLong(piece) };
    else { add(piece); continue; }   // treat as a host name

    const count = span.last - span.first + 1;
    if (hosts.length + count > MAX_HOSTS) {
      throw new Error(`That target covers more than ${MAX_HOSTS} addresses. Split it into smaller ranges.`);
    }
    for (let value = span.first; value <= span.last; value += 1) add(longToIp(value));
  }

  if (!hosts.length) throw new Error('The target did not resolve to any hosts');
  return hosts;
}

/** Count without building the whole list - used to warn before a huge scan. */
function countTarget(expression) {
  try {
    return expandTarget(expression).length;
  } catch {
    return 0;
  }
}

module.exports = { expandTarget, countTarget, ipToLong, longToIp, isIpv4 };
