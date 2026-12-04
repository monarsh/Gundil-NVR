'use strict';
// Backup and restore of the whole portal: users, sites, cameras, settings,
// recorders (with their access keys), the activity log and the remembered
// SSH host keys, plus each reachable recorder's own configuration. Not the
// recordings (they stay on the recorders) and not sign-in sessions.
//
// The file is encrypted with a password the admin types, never stored:
//   "SPBAK1" | salt (16) | iv (12) | GCM tag (16) | AES-256-GCM(gzip(JSON))
// with the key from scrypt(password, salt, N=2^15, r=8, p=1).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAGIC = Buffer.from('SPBAK1');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const FORMAT = 'gundil-backup';
const KEEP_SAFETY = 5;

const keyFor = (password, salt) => crypto.scryptSync(String(password), salt, 32, SCRYPT);

function encrypt(obj, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(password, salt), iv);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(Buffer.from(JSON.stringify(obj)))), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

// Throws an Error with a message for the admin.
function decrypt(buf, password) {
  if (!Buffer.isBuffer(buf) || buf.length < 50 || !buf.subarray(0, 6).equals(MAGIC)) throw new Error('This is not a Gundil backup file.');
  const salt = buf.subarray(6, 22); const iv = buf.subarray(22, 34); const tag = buf.subarray(34, 50);
  let plain;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', keyFor(password, salt), iv);
    d.setAuthTag(tag);
    plain = Buffer.concat([d.update(buf.subarray(50)), d.final()]);
  } catch {
    throw new Error('Wrong password, or the file is damaged.');
  }
  let obj;
  try { obj = JSON.parse(zlib.gunzipSync(plain, { maxOutputLength: 200 * 1024 * 1024 }).toString('utf8')); } catch { throw new Error('The backup file is damaged.'); }
  if (!obj || obj.format !== FORMAT || !obj.portal || !obj.portal.db) throw new Error('This is not a Gundil backup file.');
  const d = obj.portal.db;
  for (const k of ['users', 'groups', 'cameras', 'recorders']) if (!Array.isArray(d[k])) throw new Error(`The backup is incomplete (${k}).`);
  if (!d.users.some((u) => u && u.role === 'admin')) throw new Error('The backup has no admin account.');
  return obj;
}

function summary(obj) {
  const d = obj.portal.db;
  const recs = obj.recorders || [];
  return {
    created: obj.created, appVersion: obj.app || '',
    users: d.users.length, sites: d.groups.length, cameras: d.cameras.length, recorders: d.recorders.length,
    activity: (obj.portal.activity || []).length,
    recorderConfigs: recs.filter((r) => r.config).length,
    recordersMissing: recs.filter((r) => !r.config).map((r) => ({ name: r.name, error: r.error || '' })),
  };
}

// The current data, kept on the server before a restore replaces it.
function safetyCopy(dataDir, snapshot) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(snapshot), { mode: 0o600 });
  const old = fs.readdirSync(dir).filter((f) => f.startsWith('before-restore-')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_SAFETY))) fs.rmSync(path.join(dir, f), { force: true });
  return `backups/${name}`;
}

module.exports = { encrypt, decrypt, summary, safetyCopy, FORMAT };
