'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('./db');

/**
 * AES-256-GCM at rest for the AD bind passwords we have to be able to replay.
 * The key comes from PORTAL_SECRET when set; otherwise a random key is written
 * once to data/secret.key so the value survives restarts.
 */
function loadKey() {
  if (process.env.PORTAL_SECRET) {
    return crypto.createHash('sha256').update(process.env.PORTAL_SECRET).digest();
  }
  const keyFile = path.join(DATA_DIR, 'secret.key');
  if (fs.existsSync(keyFile)) {
    return Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return key;
}

const KEY = loadKey();

function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

function decrypt(stored) {
  if (!stored) return null;
  const parts = String(stored).split(':');
  if (parts[0] !== 'v1' || parts.length !== 4) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(parts[1], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key (e.g. PORTAL_SECRET changed) - treat as "no credential stored".
    return null;
  }
}

module.exports = { encrypt, decrypt };
