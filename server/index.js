'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const mtx = require('./mediamtx');
const activity = require('./activity');
const backup = require('./backup');
const recorders = require('./recorders');
const recorderPackage = require('./recorder-package');
const recorderInstall = require('./recorder-install');
const makeRecorderSync = require('./recorder-sync');
const onvif = require('./onvif');
const branding = require('./branding');
const { TapoTalk, TapoError } = require('./tapo-talk');
const webauthn = require('./webauthn');
const { makeAutoUpdate } = require('./recorder-autoupdate');

const { db } = store;
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_CAMERAS_PER_GROUP = 64;
const LAYOUTS = ['1x1', '2x2', '3x2', '3x3', '4x3', '4x4', '5x5', '6x6', '7x7'];
const TRANSPORTS = ['tcp', 'udp', 'automatic'];
const ROLES = ['admin', 'operator', 'viewer'];
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
// Automatic HTTPS (Caddy): a page opened over plain HTTP (the app port
// reached directly) goes to https://HTTPS_DOMAIN. Only pages: API calls (the
// detector, the deploy check) keep working over the compose network.
const HTTPS_DOMAIN = /^[A-Za-z0-9.-]+$/.test(process.env.HTTPS_DOMAIN || '') ? process.env.HTTPS_DOMAIN : '';
// Caddy's own root certificate (the local addresses' HTTPS): installed on a
// device, its browsers stop warning on https://<local IP>.
const LOCAL_CA = process.env.LOCAL_CA || '';
function localCa() {
  if (!LOCAL_CA) return null;
  try {
    const pem = fs.readFileSync(LOCAL_CA, 'utf8');
    if (!pem.includes('BEGIN CERTIFICATE')) return null;
    const cert = new crypto.X509Certificate(pem);
    return { pem, fingerprint: cert.fingerprint256, validTo: cert.validTo, subject: cert.subject.replace(/\n/g, ', ') };
  } catch { return null; }
}

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const newId = () => crypto.randomBytes(6).toString('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const a = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  try {
    const v = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch (e) { if (e instanceof HttpError) throw e; }
  throw new HttpError(400, 'Invalid JSON body');
}
function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

// ---------- validation ----------
function text(v, label, { max = 80, required = true } = {}) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s && required) throw new HttpError(400, `${label} is required`);
  if (s.length > max) throw new HttpError(400, `${label} is too long (max ${max})`);
  return s;
}
function rtspUrl(v, label, required = true) {
  const s = text(v, label, { max: 2048, required });
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { throw new HttpError(400, `${label} is not a valid URL`); }
  if (!['rtsp:', 'rtsps:'].includes(u.protocol) || !u.hostname) {
    throw new HttpError(400, `${label} must start with rtsp:// or rtsps://`);
  }
  return s;
}
// Rules for a NEW password. Existing passwords keep working at sign-in even if
// they predate these rules.
function password(v, username) {
  if (typeof v !== 'string' || v.length < 8 || v.length > 200) throw new HttpError(400, 'Password must be at least 8 characters');
  if (v.trim().toLowerCase() === String(username || '').trim().toLowerCase()) throw new HttpError(400, 'Password cannot be the same as the username');
  return v;
}

// ---------- sessions ----------
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || '';
}
function getCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function sessionCookie(token, maxAgeSec) {
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${COOKIE_SECURE ? '; Secure' : ''}`;
}
// The browser signs the user out after `idleMinutes` without input and reports
// input via /api/session/touch. This server-side check is the backstop for
// closed tabs and modified clients; the grace covers touch throttling.
const IDLE_GRACE_MS = 2 * 60 * 1000;
function currentSession(req) {
  const token = getCookie(req, 'sid');
  if (!token) return null;
  const h = sha256(token);
  const s = db.sessions.find((x) => x.h === h);
  if (!s || s.exp < Date.now()) return null;
  const user = db.users.find((u) => u.id === s.userId);
  if (!user) return null;
  const idleMs = db.settings.idleMinutes * 60000;
  if (idleMs && s.seen && Date.now() - s.seen > idleMs + IDLE_GRACE_MS) {
    db.sessions = db.sessions.filter((x) => x !== s);
    store.save();
    logActivity(req, user, 'Signed out', `No activity for ${db.settings.idleMinutes} minutes`);
    return null;
  }
  return { session: s, user };
}
function currentUser(req) {
  const c = currentSession(req);
  return c ? c.user : null;
}
function dropSessions(userId) {
  db.sessions = db.sessions.filter((s) => s.userId !== userId);
  const u = db.users.find((x) => x.id === userId);
  if (u && u.devices && u.devices.length) u.devices = []; // remembered devices too
  if (u && u.alarmPhones && u.alarmPhones.length) u.alarmPhones = []; // and alarm phones
}

// Activity log entry. `user` is the account that acted (or, for a failed
// sign-in, just the username that was typed).
function logActivity(req, user, action, detail = '') {
  activity.add({
    user: typeof user === 'string' ? user.slice(0, 40) : user.username,
    role: typeof user === 'string' ? '' : user.role,
    action, detail,
  });
}
const groupName = (id) => (db.groups.find((g) => g.id === id) || {}).name || '(deleted site)';
const siteList = (ids) => (ids && ids.length ? ids.map(groupName).join(', ') : 'all sites');

// Login throttle: 10 failures per IP per 15 minutes.
const failures = new Map();
function throttled(ip) {
  const f = failures.get(ip);
  if (f && f.reset < Date.now()) { failures.delete(ip); return false; }
  return !!f && f.count >= 10;
}
function recordFailure(ip) {
  const f = failures.get(ip) || { count: 0, reset: Date.now() + 15 * 60 * 1000 };
  f.count++;
  failures.set(ip, f);
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, f] of failures) if (f.reset < now) failures.delete(ip);
}, 60 * 1000).unref();

// ---------- access rules ----------
// admin: everything. operator: dashboard, live view, the sites list and
// camera management (and recordings if allowed). viewer: what an admin
// allowed: live view, recordings, or both (and always the dashboard). Operators and
// viewers are limited to the sites assigned to them (no assignment = all).
const canAccessGroup = (user, groupId) =>
  user.role === 'admin' || !user.groupIds || user.groupIds.length === 0 || user.groupIds.includes(groupId);
const visibleGroups = (user) => db.groups.filter((g) => canAccessGroup(user, g.id));
const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, groupIds: u.groupIds || [], mustChangePassword: !!u.mustChangePassword, canRecordings: canRecordings(u), canLive: canLive(u), access: accessOf(u), passkeys: (u.passkeys || []).length, devices: (u.devices || []).filter((d) => d.exp > Date.now()).length, alarmPhones: (u.alarmPhones || []).length });
// Recordings at remote sites: admins always; operators and viewers only when
// an admin enabled it for them.
function canRecordings(u) { return u.role === 'admin' || (['operator', 'viewer'].includes(u.role) && !!u.canRecordings); }
// Live view (the live wall and live video): everyone except viewers an admin
// limited to recordings. The dashboard (counts and camera status, no video)
// is open to every account. Older accounts have no canLive: allowed.
function canLive(u) { return u.role !== 'viewer' || u.canLive !== false; }
const ACCESS = ['live', 'recordings', 'both'];
function accessOf(u) {
  if (u.role === 'admin') return 'both';
  const live = canLive(u); const rec = canRecordings(u);
  return live && rec ? 'both' : rec ? 'recordings' : 'live';
}
// From the user form: access = live | recordings | both. Operators always
// keep live view. Older clients send canRecordings only.
function accessFields(body, role, old) {
  if (role === 'admin') return { canRecordings: false, canLive: true };
  let access = body.access;
  if (access === undefined) {
    const rec = body.canRecordings === undefined ? !!(old && old.canRecordings) : body.canRecordings === true;
    const live = old ? old.canLive !== false : true;
    access = live && rec ? 'both' : rec ? 'recordings' : 'live';
  }
  if (!ACCESS.includes(access)) throw new HttpError(400, 'Access must be live view, recordings, or both');
  if (role === 'operator' && access === 'recordings') throw new HttpError(400, 'Operators always have the dashboard, live view, sites and cameras: choose with or without recordings');
  return { canRecordings: access !== 'live', canLive: role !== 'viewer' || access !== 'recordings' };
}
const ACCESS_LABEL = { live: 'live view', recordings: 'recordings', both: 'live view & recordings' };
function needLive(user) { if (!canLive(user)) throw new HttpError(403, 'Live view is not enabled for your account'); }
const sortedCameras = (groupId) =>
  db.cameras.filter((c) => c.groupId === groupId).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

function cameraFor(user, id) {
  const cam = db.cameras.find((c) => c.id === id);
  if (!cam || !canAccessGroup(user, cam.groupId)) throw new HttpError(404, 'Camera not found');
  return cam;
}
function groupFor(user, id) {
  const g = db.groups.find((x) => x.id === id);
  if (!g || !canAccessGroup(user, g.id)) throw new HttpError(404, 'Site not found');
  return g;
}
function assertRoom(groupId, exceptCamId) {
  const n = db.cameras.filter((c) => c.groupId === groupId && c.id !== exceptCamId).length;
  if (n >= MAX_CAMERAS_PER_GROUP) throw new HttpError(409, `This site already has ${MAX_CAMERAS_PER_GROUP} cameras (the maximum)`);
}
function parseGroupIds(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((id) => db.groups.some((g) => g.id === id)))];
}
function adminCount() { return db.users.filter((u) => u.role === 'admin').length; }

// ---------- routes ----------
const routes = [];
function route(method, pattern, access, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, pattern, re, keys, access, handler });
}
// The only signed-in routes open while an account must change its password.
const PENDING_OK = new Set(['GET /api/me', 'PUT /api/me/password', 'POST /api/session/touch']);

route('POST', '/api/login', 'public', async (req, res) => {
  const ip = clientIp(req);
  if (throttled(ip)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
  const body = await readJson(req);
  const user = db.users.find((u) => u.username === String(body.username || '').trim().toLowerCase());
  // Always run scrypt so response time doesn't reveal whether the username exists.
  const ok = verifyPassword(String(body.password || ''), user ? user.pass : 'scrypt$00$00') && !!user;
  if (!ok) {
    recordFailure(ip);
    logActivity(req, String(body.username || '').trim().toLowerCase() || '(blank)', 'Failed sign-in', user ? 'Wrong password' : 'Unknown username');
    throw new HttpError(401, 'Wrong username or password');
  }
  startSession(req, res, user, '', rememberWish(body));
});
// remember: { deviceName } to remember this device (a new key), or a device
// that signed in with its key (kept, already given a new key).
function startSession(req, res, user, detail = '', remember = null) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttl = Math.round(db.settings.sessionHours * 3600);
  db.sessions = db.sessions.filter((s) => s.exp > Date.now());
  db.sessions.push({ h: sha256(token), userId: user.id, exp: Date.now() + ttl * 1000, seen: Date.now() });
  const cookies = [sessionCookie(token, ttl)];
  if (remember && remember.cookie) cookies.push(remember.cookie);
  else if (remember) {
    const r = rememberDevice(user, remember.deviceName);
    if (r) { cookies.push(r.cookie); detail = [detail, `remembers ${r.device.name}`].filter(Boolean).join(', '); }
  }
  store.save();
  logActivity(req, user, 'Signed in', detail);
  send(res, 200, { user: publicUser(user) }, { 'set-cookie': cookies });
}

// --- remembered devices ("Remember this device") ---
// A device that signed in with "Remember this device" gets a key in the
// HttpOnly cookie rid (<device id>.<secret>). When its session ends, the page
// signs in with it (POST /api/login/remembered), without the password. Each use
// gives a new key; the old one stays valid for a minute (two tabs at once).
// A key lasts rememberDays (Settings) after its last use. The portal keeps
// only hashes, in user.devices.
const MAX_DEVICES = 20;
const REMEMBER_GRACE_MS = 60 * 1000;
const rememberDays = () => Number(db.settings.rememberDays) || 0;
function rememberCookie(value, days) {
  return `rid=${value}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${Math.round(days * 86400)}${COOKIE_SECURE ? '; Secure' : ''}`;
}
function rememberWish(body) {
  return body && body.remember === true ? { deviceName: String(body.deviceName || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'Device' } : null;
}
function newDeviceKey(d) {
  const secret = crypto.randomBytes(32).toString('base64url');
  d.h = sha256(secret);
  d.exp = Date.now() + rememberDays() * 86400000;
  return rememberCookie(`${d.id}.${secret}`, rememberDays());
}
function rememberDevice(user, name) {
  if (!rememberDays()) return null;
  const now = Date.now();
  user.devices = (user.devices || []).filter((d) => d.exp > now);
  const d = { id: crypto.randomBytes(8).toString('hex'), name, created: new Date(now).toISOString(), used: new Date(now).toISOString() };
  const cookie = newDeviceKey(d);
  user.devices.push(d);
  user.devices = user.devices.slice(-MAX_DEVICES);
  return { device: d, cookie };
}
// The device of the request's rid cookie: { user, device, ok }.
function rememberedDevice(req) {
  const m = /^([0-9a-f]{16})\.([A-Za-z0-9_-]{20,})$/.exec(getCookie(req, 'rid') || '');
  if (!m) return null;
  const user = db.users.find((u) => (u.devices || []).some((d) => d.id === m[1]));
  if (!user) return { ok: false };
  const device = user.devices.find((d) => d.id === m[1]);
  const h = sha256(m[2]);
  const ok = device.exp > Date.now() && (h === device.h || (h === device.prevH && Date.now() < device.prevUntil));
  return { user, device, ok };
}
route('GET', '/api/login/info', 'public', async (req, res) => send(res, 200, { rememberDays: rememberDays() }));
route('POST', '/api/login/remembered', 'public', async (req, res) => {
  const ip = clientIp(req);
  if (throttled(ip)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
  const r = rememberedDevice(req);
  const forget = { 'set-cookie': rememberCookie('', 0) };
  if (!r) return send(res, 401, { error: 'This device is not remembered' });
  if (!r.ok || !rememberDays()) {
    // A wrong key counts as a failed sign-in; an expired one does not.
    if (!r.ok && !(r.device && r.device.exp <= Date.now())) { recordFailure(ip); logActivity(req, r.user ? r.user.username : '(remembered device)', 'Failed sign-in', 'Remembered device: wrong key'); }
    return send(res, 401, { error: rememberDays() ? 'This device is no longer remembered. Sign in with your password.' : 'Remembering devices is off' }, forget);
  }
  const d = r.device;
  d.prevH = d.h;
  d.prevUntil = Date.now() + REMEMBER_GRACE_MS;
  d.used = new Date().toISOString();
  startSession(req, res, r.user, `Remembered device (${d.name})`, { cookie: newDeviceKey(d) });
});
route('GET', '/api/me/devices', 'user', async (req, res, { user }) => {
  const r = rememberedDevice(req);
  const now = Date.now();
  send(res, 200, { rememberDays: rememberDays(), devices: (user.devices || []).filter((d) => d.exp > now).map((d) => ({ id: d.id, name: d.name, created: d.created, used: d.used, expires: new Date(d.exp).toISOString(), current: !!(r && r.device === d) })) });
});
route('DELETE', '/api/me/devices/:id', 'user', async (req, res, { user, params }) => {
  const d = (user.devices || []).find((x) => x.id === params.id);
  if (!d) throw new HttpError(404, 'Device not found');
  user.devices = user.devices.filter((x) => x !== d);
  store.save();
  logActivity(req, user, 'Forgot remembered device', d.name);
  const r = rememberedDevice(req);
  send(res, 200, { ok: true }, r && r.device === d ? { 'set-cookie': rememberCookie('', 0) } : {});
});

// --- alarm notifications on phones (the Android app; server/alarms.js) ---
// The app turns them on for the signed-in account: the portal gives the phone
// its own key (<phone id>.<secret>; the portal keeps a hash in
// user.alarmPhones). The app's background service asks GET /api/alarms with
// "Authorization: Bearer <key>", so alarms keep coming when the session ends.
// A phone sees the alarms of the cameras its account may see.
const MAX_ALARM_PHONES = 10;
const publicPhone = (p) => ({ id: p.id, name: p.name, created: p.created, seen: p.seen || null });
function alarmPhone(req) {
  const m = /^Bearer ([0-9a-f]{16})\.([A-Za-z0-9_-]{20,})$/.exec(String(req.headers.authorization || ''));
  if (!m) throw new HttpError(401, 'Alarm key needed');
  const user = db.users.find((u) => (u.alarmPhones || []).some((p) => p.id === m[1]));
  const phone = user && user.alarmPhones.find((p) => p.id === m[1]);
  const want = phone ? Buffer.from(phone.h, 'hex') : Buffer.alloc(32);
  const got = Buffer.from(sha256(m[2]), 'hex');
  if (!phone || !crypto.timingSafeEqual(want, got)) throw new HttpError(401, 'Alarm notifications are off for this phone: turn them on again in the app');
  // "seen" for the list in the app; saved at most every 10 minutes.
  const now = Date.now();
  if (!phone.seenAt || now - phone.seenAt > 10 * 60 * 1000) { phone.seenAt = now; phone.seen = new Date(now).toISOString(); store.save(); }
  return { user, phone };
}
// The enabled person area rules with alarm notification that this account can see.
function alarmQuietSec(user, now = Date.now()) {
  const MAX = 3600; // back at least every hour: rules may change
  if (!db.detection.enabled) return MAX;
  const rules = db.automations.filter((a) => {
    if (!a.enabled || !a.alarm || a.trigger !== 'area' || a.object !== 'person') return false;
    const cam = db.cameras.find((c) => c.id === a.cameraId);
    return !!cam && db.groups.some((g) => g.id === cam.groupId) && canAccessGroup(user, cam.groupId);
  });
  return makeAutomations.quietSeconds(rules, now, MAX);
}
const alarmAllowed = (user) => (a) => db.groups.some((g) => g.id === a.groupId) && canAccessGroup(user, a.groupId);
const publicAlarm = (a) => ({ seq: a.seq, at: a.at, camera: a.camera, activity: a.activity, rule: a.rule, count: a.count, snapshot: !!(a.detectionId && detections.snapshot(a.detectionId)) });
route('GET', '/api/alarm-phones', 'user', async (req, res, { user }) => send(res, 200, (user.alarmPhones || []).map(publicPhone)));
route('POST', '/api/alarm-phones', 'user', async (req, res, { user }) => {
  const body = await readJson(req);
  const name = String(body.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'Phone';
  const secret = crypto.randomBytes(32).toString('base64url');
  const p = { id: crypto.randomBytes(8).toString('hex'), name, h: sha256(secret), created: new Date().toISOString() };
  user.alarmPhones = [...(user.alarmPhones || []), p].slice(-MAX_ALARM_PHONES);
  store.save();
  logActivity(req, user, 'Turned on alarm notifications', name);
  send(res, 201, { ...publicPhone(p), key: `${p.id}.${secret}` });
});
route('DELETE', '/api/alarm-phones/:id', 'user', async (req, res, { user, params }) => {
  const p = (user.alarmPhones || []).find((x) => x.id === params.id);
  if (!p) throw new HttpError(404, 'Phone not found');
  user.alarmPhones = user.alarmPhones.filter((x) => x !== p);
  store.save();
  logActivity(req, user, 'Turned off alarm notifications', p.name);
  send(res, 200, { ok: true });
});
// The phone itself (its key): long poll for alarms after `after`.
route('GET', '/api/alarms', 'public', async (req, res, { query }) => {
  const { user } = alarmPhone(req);
  let after = query.has('after') ? Number(query.get('after')) : -1;
  if (after >= 0 && query.get('boot') !== alarms.boot) after = 0; // the portal restarted
  // wait=<seconds> (app 1.6.0+): a long wait with a space every beat=<seconds>.
  const waitSec = Number(query.get('wait'));
  const long = Number.isInteger(waitSec) && waitSec > 0;
  // No alarm rule of this phone in its hours (and none within 2 min): the phone
  // may go offline for quietSec and come back (app 1.6.0-rc.3+ sends quiet=1).
  if (long && query.get('quiet') === '1') {
    const quietSec = alarmQuietSec(user);
    const now1 = await alarms.wait(after, alarmAllowed(user), 0);
    if (quietSec > 0 && !now1.alarms.length) return send(res, 200, { boot: alarms.boot, seq: now1.seq, alarms: [], quietSec });
  }
  const pending = alarms.wait(after, alarmAllowed(user), long ? Math.min(waitSec * 1000, alarmsLib.MAX_WAIT_MS) : alarmsLib.WAIT_MS);
  let beat = null;
  if (long) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    beat = setInterval(() => res.write(' '), alarmsLib.beatMs(Number(query.get('beat'))));
  }
  res.on('close', () => pending.cancel()); // the phone went away
  const out = await pending;
  clearInterval(beat);
  if (res.destroyed) return;
  const body = { boot: alarms.boot, seq: out.seq, alarms: out.alarms.map(publicAlarm) };
  if (long) res.end(JSON.stringify(body));
  else send(res, 200, body);
});
route('GET', '/api/alarms/:seq/snapshot', 'public', async (req, res, { params }) => {
  const { user } = alarmPhone(req);
  const a = alarms.find(Number(params.seq));
  const jpg = a && alarmAllowed(user)(a) && alarms.snapshotAllowed(a) && a.detectionId ? detections.snapshot(a.detectionId) : null;
  if (!jpg) throw new HttpError(404, 'No picture');
  res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(jpg);
});
// The phone turns its alarms off.
route('DELETE', '/api/alarms/phone', 'public', async (req, res) => {
  const { user, phone } = alarmPhone(req);
  user.alarmPhones = user.alarmPhones.filter((x) => x !== phone);
  store.save();
  logActivity(req, user, 'Turned off alarm notifications', phone.name);
  send(res, 200, { ok: true });
});

// --- fingerprint sign-in (passkeys, WebAuthn) ---
// The device checks the fingerprint, face or PIN and signs a one-time
// challenge; the portal keeps only the public key, in user.passkeys.
// Passkeys belong to the address they were added on (rpId): a name, not an IP.
const challenges = new webauthn.Challenges();
function relyingParty(req) {
  const secure = !!req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
  try { return webauthn.relyingParty(req.headers.host, secure); } catch (e) { throw new HttpError(400, e.message); }
}
async function webauthnStep(fn) {
  try { return await fn(); } catch (e) {
    if (e instanceof webauthn.WebAuthnError) throw new HttpError(400, e.message);
    throw e;
  }
}
const passkeyName = (v) => text(v, 'Name', { max: 60, required: false }) || 'Passkey';
const publicPasskey = (k) => ({ id: k.id, name: k.name, rpId: k.rpId, created: k.created, lastUsed: k.lastUsed || null });

route('GET', '/api/passkeys', 'user', async (req, res, { user }) => {
  send(res, 200, (user.passkeys || []).map(publicPasskey));
});
route('POST', '/api/passkeys/options', 'user', async (req, res, { user }) => {
  const rp = relyingParty(req);
  if ((user.passkeys || []).length >= 20) throw new HttpError(409, 'This account already has 20 passkeys (the maximum)');
  const challenge = challenges.make({ purpose: 'add', userId: user.id, ...rp });
  send(res, 200, {
    challenge,
    rp: { id: rp.rpId, name: `Gundil ${db.settings.appName || 'NVR'}` },
    user: { id: Buffer.from(user.id).toString('base64url'), name: user.username, displayName: user.username },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    excludeCredentials: (user.passkeys || []).filter((k) => k.rpId === rp.rpId).map((k) => ({ type: 'public-key', id: k.id })),
    attestation: 'none',
    timeout: 120000,
  });
});
route('POST', '/api/passkeys', 'user', async (req, res, { user }) => {
  const body = await readJson(req);
  const name = passkeyName(body.name);
  const ch = challenges.take(webauthn.challengeOf(body.clientDataJSON));
  if (!ch || ch.purpose !== 'add' || ch.userId !== user.id) throw new HttpError(400, 'The passkey request expired. Try again.');
  const key = await webauthnStep(() => webauthn.verifyRegistration(body, { challenge: webauthn.challengeOf(body.clientDataJSON), origin: ch.origin, rpId: ch.rpId }));
  if (db.users.some((u) => (u.passkeys || []).some((k) => k.id === key.id))) throw new HttpError(409, 'This passkey is already added');
  user.passkeys = [...(user.passkeys || []), { id: key.id, name, rpId: ch.rpId, publicKey: key.publicKey, alg: key.alg, counter: key.counter, created: new Date().toISOString() }];
  store.save();
  logActivity(req, user, 'Added fingerprint sign-in', `${name} (${ch.rpId})`);
  send(res, 201, publicPasskey(user.passkeys[user.passkeys.length - 1]));
});
route('DELETE', '/api/passkeys/:id', 'user', async (req, res, { user, params }) => {
  const k = (user.passkeys || []).find((x) => x.id === params.id);
  if (!k) throw new HttpError(404, 'Passkey not found');
  user.passkeys = user.passkeys.filter((x) => x !== k);
  store.save();
  logActivity(req, user, 'Removed fingerprint sign-in', k.name);
  send(res, 200, { ok: true });
});
route('POST', '/api/login/passkey/options', 'public', async (req, res) => {
  if (throttled(clientIp(req))) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
  const rp = relyingParty(req);
  send(res, 200, { challenge: challenges.make({ purpose: 'login', ...rp }), rpId: rp.rpId, userVerification: 'required', timeout: 120000 });
});
route('POST', '/api/login/passkey', 'public', async (req, res) => {
  const ip = clientIp(req);
  if (throttled(ip)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
  const body = await readJson(req);
  const challenge = webauthn.challengeOf(body.clientDataJSON);
  const ch = challenges.take(challenge);
  if (!ch || ch.purpose !== 'login') throw new HttpError(400, 'The sign-in request expired. Try again.');
  const user = db.users.find((u) => (u.passkeys || []).some((k) => k.id === body.id && k.rpId === ch.rpId));
  if (!user) {
    recordFailure(ip);
    logActivity(req, '(passkey)', 'Failed sign-in', 'Unknown passkey');
    throw new HttpError(401, 'This passkey is not known here. Sign in with your password and add it again.');
  }
  const key = user.passkeys.find((k) => k.id === body.id);
  try {
    const r = await webauthnStep(() => webauthn.verifyAssertion(body, { challenge, origin: ch.origin, rpId: ch.rpId }, key));
    key.counter = r.counter;
  } catch (e) {
    recordFailure(ip);
    logActivity(req, user.username, 'Failed sign-in', `Passkey: ${e.message}`);
    throw e;
  }
  key.lastUsed = new Date().toISOString();
  startSession(req, res, user, `Fingerprint (${key.name})`, rememberWish(body));
});

// Logout also forgets this device; the idle sign-out (?idle=1) keeps it.
route('POST', '/api/logout', 'public', async (req, res, { query }) => {
  const token = getCookie(req, 'sid');
  const user = currentUser(req);
  const idle = !!query.get('idle');
  const r = idle ? null : rememberedDevice(req);
  const forgot = r && r.device && r.user.devices.includes(r.device) ? r.device.name : '';
  if (forgot) r.user.devices = r.user.devices.filter((d) => d !== r.device);
  if (user) logActivity(req, user, 'Signed out', idle ? `No activity for ${db.settings.idleMinutes} minutes` : forgot ? `forgot remembered device ${forgot}` : '');
  if (token) { const h = sha256(token); db.sessions = db.sessions.filter((s) => s.h !== h); }
  if (token || forgot) store.save();
  send(res, 200, { ok: true }, { 'set-cookie': idle ? [sessionCookie('', 0)] : [sessionCookie('', 0), rememberCookie('', 0)] });
});

// The browser calls this (at most about once a minute) while the user is
// using the mouse or keyboard. Background polling does not count as activity.
route('POST', '/api/session/touch', 'user', async (req, res) => {
  const c = currentSession(req);
  if (c) { c.session.seen = Date.now(); store.save(); }
  send(res, 200, { ok: true });
});

route('GET', '/api/me', 'user', async (req, res, { user }) => {
  send(res, 200, { user: publicUser(user), settings: db.settings, layouts: LAYOUTS, maxCamerasPerGroup: MAX_CAMERAS_PER_GROUP });
});

// Open to accounts that must change their password (see PENDING_OK). Those
// skip the current-password check: they have just typed it to sign in.
route('PUT', '/api/me/password', 'user', async (req, res, { user }) => {
  const body = await readJson(req);
  if (!user.mustChangePassword) {
    const ip = clientIp(req);
    if (throttled(ip)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
    if (!verifyPassword(String(body.current || ''), user.pass)) { recordFailure(ip); throw new HttpError(400, 'Current password is wrong'); }
  }
  user.pass = hashPassword(password(body.password, user.username));
  const forced = !!user.mustChangePassword;
  delete user.mustChangePassword;
  // Sign out every other session of this user.
  const h = sha256(getCookie(req, 'sid'));
  db.sessions = db.sessions.filter((s) => s.userId !== user.id || s.h === h);
  // and every other remembered device.
  const r = rememberedDevice(req);
  user.devices = (user.devices || []).filter((d) => r && r.ok && r.device === d);
  store.save();
  forgetInitialPassword();
  logActivity(req, user, 'Changed own password', forced ? 'Required at first sign-in' : '');
  send(res, 200, { user: publicUser(user) });
});

// --- sites (groups) ---
route('GET', '/api/groups', 'user', async (req, res, { user }) => {
  send(res, 200, visibleGroups(user).map((g) => ({
    ...g, cameraCount: db.cameras.filter((c) => c.groupId === g.id).length,
  })));
});
route('POST', '/api/groups', 'admin', async (req, res, { user }) => {
  const body = await readJson(req);
  const g = { id: newId(), name: text(body.name, 'Name'), description: text(body.description, 'Description', { max: 200, required: false }) };
  db.groups.push(g);
  store.save();
  logActivity(req, user, 'Added site', g.name);
  send(res, 201, g);
});
route('PUT', '/api/groups/:id', 'admin', async (req, res, { user, params }) => {
  const g = groupFor(user, params.id);
  const body = await readJson(req);
  const oldName = g.name;
  g.name = text(body.name, 'Name');
  if (body.description !== undefined) g.description = text(body.description, 'Description', { max: 200, required: false });
  store.save();
  logActivity(req, user, 'Edited site', oldName === g.name ? g.name : `${oldName} renamed to ${g.name}`);
  // Its recorders take the new name too (in the background).
  if (oldName !== g.name) {
    if (relabelRecorders()) store.save();
    for (const r of db.recorders.filter((x) => x.groupId === g.id)) syncSiteName(req, user, r);
  }
  send(res, 200, g);
});
route('DELETE', '/api/groups/:id', 'admin', async (req, res, { user, params }) => {
  const g = groupFor(user, params.id);
  const lost = db.cameras.filter((c) => c.groupId === g.id).length;
  db.groups = db.groups.filter((x) => x.id !== g.id);
  db.cameras = db.cameras.filter((c) => c.groupId !== g.id);
  for (const u of db.users) if (u.groupIds) u.groupIds = u.groupIds.filter((id) => id !== g.id);
  relabelRecorders();
  store.save();
  logActivity(req, user, 'Deleted site', `${g.name} (with ${lost} camera${lost === 1 ? '' : 's'})`);
  mtx.sync();
  send(res, 200, { ok: true });
});

// --- cameras ---
route('GET', '/api/cameras', 'user', async (req, res, { user, query }) => {
  const groups = query.get('groupId') ? [groupFor(user, query.get('groupId'))] : visibleGroups(user);
  const cams = groups.flatMap((g) => sortedCameras(g.id));
  // Viewers never get the RTSP URLs: they contain the camera passwords.
  send(res, 200, cams.map((c) => (user.role !== 'viewer'
    ? camPublic(c)
    : { id: c.id, groupId: c.groupId, name: c.name, enabled: c.enabled, order: c.order, hasSub: !!c.subUrl, ptz: !!c.ptz, talk: !!c.talk, rotation: c.rotation || 0, mirror: !!c.mirror })));
});
// A camera for admins and operators: never the TP-Link account password.
function camPublic(c) {
  const { tapoPassword, ...rest } = c;
  return { ...rest, hasSub: !!c.subUrl, hasTapoPassword: !!tapoPassword };
}
const camLabel = (cam) => `${cam.name} (${groupName(cam.groupId)})`;
function port(v, def, label) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new HttpError(400, `${label} must be 1-65535`);
  return n;
}
const onvifPort = (v) => port(v, 2020, 'ONVIF port');
function cameraFields(body, user, cam) {
  return {
    groupId: groupFor(user, String(body.groupId || '')).id,
    name: text(body.name, 'Name'),
    url: rtspUrl(body.url, 'RTSP URL'),
    subUrl: rtspUrl(body.subUrl, 'Sub-stream URL', false),
    enabled: body.enabled !== false,
    // Pan & tilt through ONVIF. Host and login come from the main RTSP URL.
    ptz: body.ptz === true,
    onvifPort: onvifPort(body.onvifPort),
    reversePan: body.reversePan === true,
    // Two-way audio (Tapo): the TP-Link account password and the stream port.
    // An empty password keeps the saved one.
    talk: body.talk === true,
    tapoPassword: typeof body.tapoPassword === 'string' && body.tapoPassword ? body.tapoPassword.slice(0, 200) : (cam ? cam.tapoPassword || '' : ''),
    talkPort: port(body.talkPort, 8800, 'Talk port'),
    // Recorded by the site's recorder (Gundil Recorder); default yes.
    // Admins only: for operators a new camera is recorded and an existing
    // one keeps its setting, whatever they send.
    record: user.role === 'admin' ? body.record !== false : (cam ? cam.record !== false : true),
    // Which stream the recorder records. The sub-stream uses less local
    // network bandwidth and disk. Admins only, like record.
    // How the camera is mounted: the picture turned clockwise, and mirrored.
    // Live view and the detector show it upright.
    rotation: [90, 180, 270].includes(Number(body.rotation)) ? Number(body.rotation) : 0,
    mirror: body.mirror === true,
    recordStream: (user.role === 'admin' ? body.recordStream : cam && cam.recordStream) === 'sub' ? 'sub' : 'main',
  };
}
route('POST', '/api/cameras', 'operator', async (req, res, { user }) => {
  const f = cameraFields(await readJson(req), user);
  if (f.talk && !f.tapoPassword) throw new HttpError(400, 'Two-way audio needs the TP-Link account password');
  assertRoom(f.groupId);
  const order = Math.max(0, ...db.cameras.filter((c) => c.groupId === f.groupId).map((c) => c.order)) + 1;
  const cam = { id: newId(), ...f, order };
  db.cameras.push(cam);
  store.save();
  logActivity(req, user, 'Added camera', camLabel(cam));
  mtx.sync();
  camSync.schedule([cam.groupId], user.username);
  send(res, 201, camPublic(cam));
});
route('PUT', '/api/cameras/:id', 'operator', async (req, res, { user, params }) => {
  const cam = cameraFor(user, params.id);
  const f = cameraFields(await readJson(req), user, cam);
  if (f.talk && !f.tapoPassword) throw new HttpError(400, 'Two-way audio needs the TP-Link account password');
  const before = camLabel(cam);
  const oldGroup = cam.groupId;
  const what = [
    f.name !== cam.name && 'renamed',
    f.groupId !== cam.groupId && 'moved to another site',
    (f.url !== cam.url || f.subUrl !== cam.subUrl) && 'stream URL changed',
    f.ptz !== !!cam.ptz && (f.ptz ? 'pan & tilt on' : 'pan & tilt off'),
    f.ptz && (f.onvifPort !== (cam.onvifPort || 2020) || f.reversePan !== !!cam.reversePan) && 'pan & tilt settings changed',
    f.talk !== !!cam.talk && (f.talk ? 'two-way audio on' : 'two-way audio off'),
    f.talk && (f.tapoPassword !== (cam.tapoPassword || '') || f.talkPort !== (cam.talkPort || 8800)) && 'two-way audio settings changed',
    f.enabled !== cam.enabled && (f.enabled ? 'enabled' : 'disabled'),
    f.record !== (cam.record !== false) && (f.record ? 'recorded at the site' : 'not recorded at the site'),
    (f.rotation !== (cam.rotation || 0) || f.mirror !== !!cam.mirror) && `picture turned ${f.rotation}°${f.mirror ? ', mirrored' : ''}`,
    f.recordStream !== (cam.recordStream || 'main') && `records the ${f.recordStream === 'sub' ? 'sub-stream' : 'main stream'}`,
  ].filter(Boolean);
  if (f.groupId !== cam.groupId) {
    assertRoom(f.groupId, cam.id);
    cam.order = Math.max(0, ...db.cameras.filter((c) => c.groupId === f.groupId).map((c) => c.order)) + 1;
  }
  // A new turn: move the camera's areas with the picture, so they mark the same place.
  const from = { rotation: cam.rotation || 0, mirror: !!cam.mirror };
  const to = { rotation: f.rotation, mirror: f.mirror };
  if (from.rotation !== to.rotation || from.mirror !== to.mirror) {
    for (const a of db.automations) if (a.cameraId === cam.id && a.zone) a.zone = makeAutomations.turnZone(a.zone, from, to);
  }
  Object.assign(cam, f);
  store.save();
  logActivity(req, user, 'Edited camera', `${before}${before !== camLabel(cam) ? ' → ' + camLabel(cam) : ''}${what.length ? ': ' + what.join(', ') : ''}`);
  mtx.sync();
  camSync.schedule([oldGroup, cam.groupId], user.username);
  for (const [id, t] of talks) if (t.camId === cam.id) endTalk(id, 'camera changed');
  send(res, 200, camPublic(cam));
});
route('POST', '/api/cameras/:id/move', 'operator', async (req, res, { user, params }) => {
  const cam = cameraFor(user, params.id);
  const dir = (await readJson(req)).dir === -1 ? -1 : 1;
  const list = sortedCameras(cam.groupId);
  const i = list.indexOf(cam);
  const j = i + dir;
  if (j >= 0 && j < list.length) {
    [list[i], list[j]] = [list[j], list[i]];
    list.forEach((c, n) => { c.order = n + 1; });
    store.save();
    logActivity(req, user, 'Reordered camera', `${camLabel(cam)} moved ${dir === -1 ? 'up' : 'down'}`);
  }
  send(res, 200, { ok: true });
});
route('DELETE', '/api/cameras/:id', 'operator', async (req, res, { user, params }) => {
  const cam = cameraFor(user, params.id);
  db.cameras = db.cameras.filter((c) => c.id !== cam.id);
  onvif.forget(cam.id);
  for (const [id, t] of talks) if (t.camId === cam.id) endTalk(id, 'camera deleted');
  store.save();
  logActivity(req, user, 'Deleted camera', camLabel(cam));
  mtx.sync();
  camSync.schedule([cam.groupId], user.username);
  send(res, 200, { ok: true });
});

// ---------- local HTTPS certificate ----------
// Public: the sign-in page offers it on a local address. A certificate, not a secret.
route('GET', '/api/https/local-ca', 'public', async (req, res) => {
  const ca = localCa();
  send(res, 200, ca ? { available: true, fingerprint: ca.fingerprint, validTo: ca.validTo, domain: HTTPS_DOMAIN } : { available: false, domain: HTTPS_DOMAIN });
});
route('GET', '/api/https/local-ca.crt', 'public', async (req, res) => {
  const ca = localCa();
  if (!ca) throw new HttpError(404, 'No local certificate: HTTPS for local addresses is off');
  res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="gundil-nvr-local.crt"', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
  res.end(ca.pem);
});

// ---------- portal version and automatic updates ----------
// scripts/self-update.sh (on the server, hourly) writes .update/status.json,
// mounted read-only at /update.
const PORTAL_VERSION = require('../package.json').version;
const UPDATE_STATUS = process.env.UPDATE_STATUS || '/update/status.json';
const UPDATE_REQUEST = process.env.UPDATE_REQUEST || '/update-request/now';
function portalUpdateView() {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(UPDATE_STATUS, 'utf8')); } catch { /* not set up */ }
  let requested = null;
  try { requested = fs.statSync(UPDATE_REQUEST).mtime.toISOString(); } catch { /* none */ }
  return { version: PORTAL_VERSION, status: st, requested, canRequest: fs.existsSync(path.dirname(UPDATE_REQUEST)) };
}
route('GET', '/api/portal-update', 'admin', async (req, res) => send(res, 200, portalUpdateView()));
// "Check for updates now": the server's cron job (every minute) sees the file,
// checks GitHub and installs a newer release.
route('POST', '/api/portal-update', 'admin', async (req, res, { user }) => {
  try {
    fs.writeFileSync(UPDATE_REQUEST, `${user.username} ${new Date().toISOString()}\n`);
  } catch {
    throw new HttpError(409, 'This server is not set up for updates from here yet: deploy once with scripts/deploy.sh.');
  }
  logActivity(req, user, 'Asked for a portal update', `version ${PORTAL_VERSION} now`);
  send(res, 200, portalUpdateView());
});

// ---------- Android app ----------
// Its version, for the app's self update. android/build.sh writes the file
// next to the APK (public/download/).
route('GET', '/api/app/android', 'public', async (req, res) => {
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'download', 'gundil-nvr.json'), 'utf8')); } catch { throw new HttpError(404, 'No Android app on this portal'); }
  send(res, 200, { versionCode: Number(info.versionCode), versionName: String(info.versionName), sha256: String(info.sha256), url: '/download/gundil-nvr.apk' });
});

// ---------- logo and icon ----------
route('GET', '/api/branding', 'public', async (req, res) => send(res, 200, branding.publicInfo(db.branding)));
for (const [name, kind] of [['logo', 'logo'], ['icon', 'icon'], ['touch-icon', 'touch']]) {
  route('GET', `/api/branding/${name}`, 'public', async (req, res) => {
    const img = branding.image(db.branding, kind);
    const headers = { 'content-type': img.type, 'cache-control': 'no-cache', etag: img.etag, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" };
    if (req.headers['if-none-match'] === img.etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, headers);
    res.end(img.body);
  });
}
// { logo, icon, touch }: a PNG data URL to set, null to keep. showName: the
// dashboard name next to the logo.
route('PUT', '/api/branding', 'admin', async (req, res, { user }) => {
  let body;
  try { body = JSON.parse((await readBody(req, 1536 * 1024)).toString('utf8')); } catch { throw new HttpError(400, 'Bad request'); }
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Bad request');
  const next = { ...db.branding };
  const what = [];
  for (const kind of ['logo', 'icon', 'touch']) {
    if (body[kind] == null) continue;
    try { next[kind] = branding.checkPng(kind, body[kind]).buf.toString('base64'); } catch (e) { throw new HttpError(400, e.message); }
    what.push(kind === 'touch' ? 'phone icon' : kind);
  }
  if (typeof body.showName === 'boolean' && body.showName !== (db.branding.showName !== false)) {
    next.showName = body.showName;
    what.push(body.showName ? 'name shown' : 'name hidden');
  }
  if (!what.length) return send(res, 200, branding.publicInfo(db.branding));
  next.updatedAt = Date.now();
  db.branding = next;
  store.save();
  logActivity(req, user, 'Changed logo and icon', what.join(', '));
  send(res, 200, branding.publicInfo(db.branding));
});
route('DELETE', '/api/branding', 'admin', async (req, res, { user }) => {
  db.branding = { updatedAt: Date.now() };
  store.save();
  logActivity(req, user, 'Changed logo and icon', 'back to the Gundil logo');
  send(res, 200, branding.publicInfo(db.branding));
});

// ONVIF: find the streams of a camera (Add/Edit camera). The answer holds the
// login the operator typed, as the RTSP URLs they see already do.
route('POST', '/api/onvif/streams', 'operator', async (req, res) => {
  const body = await readJson(req);
  const host = text(body.host, 'Camera address', { max: 253 }).replace(/^\[|\]$/g, '');
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) throw new HttpError(400, 'Camera address must be an IP address or a host name');
  const login = { host, username: text(body.username, 'Username', { max: 200, required: false }), password: typeof body.password === 'string' ? body.password.slice(0, 200) : '' };
  const cam = new onvif.Camera({ ...login, port: onvifPort(body.port) });
  let streams, ptz, info;
  try {
    streams = await cam.streams();
    ptz = await cam.hasPtz();
    info = await cam.info();
  } catch (e) {
    throw new HttpError(502, e instanceof onvif.OnvifError ? e.message : 'The camera did not answer');
  }
  send(res, 200, {
    ptz,
    manufacturer: info.manufacturer,
    model: info.model,
    // Tapo pan goes the other way than ONVIF says.
    reversePan: /tp-?link|tapo/i.test(`${info.manufacturer} ${info.model}`),
    streams: streams.map((s) => ({ name: s.name, width: s.width, height: s.height, audio: s.audio, url: onvif.withLogin(s.uri, login) })),
  });
});
// Pan & tilt: one step. Anyone who may watch the camera live may move it.
route('POST', '/api/cameras/:id/ptz', 'user', async (req, res, { user, params }) => {
  needLive(user);
  const cam = cameraFor(user, params.id);
  if (!cam.ptz) throw new HttpError(409, 'Pan & tilt is off for this camera');
  const body = await readJson(req);
  // { zoom: 1 | -1 }: optical zoom in or out; else { x, y }: pan & tilt.
  const zoom = body.zoom === undefined ? 0 : Number(body.zoom);
  const x = Number(body.x || 0), y = Number(body.y || 0);
  if (zoom ? ![1, -1].includes(zoom) : ![x, y].every((n) => [-1, 0, 1].includes(n)) || (!x && !y)) throw new HttpError(400, 'Bad direction');
  try {
    if (zoom) await onvif.forCamera(cam).zoom(zoom);
    else await onvif.forCamera(cam).move(...onvif.cameraDirection(x, y, { rotation: cam.rotation || 0, mirror: !!cam.mirror }));
  } catch (e) {
    throw new HttpError(502, e instanceof onvif.OnvifError ? e.message : 'The camera did not answer');
  }
  send(res, 200, { ok: true });
});

// ---------- two-way audio (Tapo) ----------
// The browser records the microphone, makes it A-law 8 kHz, and posts it
// in short chunks; the portal passes it to the camera's speaker. One person
// talks to a camera at a time. Plain HTTP posts work through every proxy.
const talks = new Map(); // talkId -> { camId, userId, username, talk, started, last, timer }
const TALK_IDLE_MS = 10000;
function endTalk(id, why) {
  const t = talks.get(id);
  if (!t) return;
  talks.delete(id);
  clearInterval(t.timer);
  t.talk.onClose = null;
  t.talk.close();
  const cam = db.cameras.find((c) => c.id === t.camId);
  const secs = Math.round((Date.now() - t.started) / 1000);
  activity.add({ user: t.username, role: t.role, action: 'Talked through camera', detail: `${cam ? camLabel(cam) : 'deleted camera'}, ${secs} s${why ? ` (${why})` : ''}` });
}
route('POST', '/api/cameras/:id/talk', 'user', async (req, res, { user, params }) => {
  needLive(user);
  const cam = cameraFor(user, params.id);
  if (!cam.talk || !cam.tapoPassword) throw new HttpError(409, 'Two-way audio is off for this camera');
  for (const [id, t] of talks) {
    if (t.camId !== cam.id) continue;
    if (t.userId !== user.id) throw new HttpError(409, `${t.username} is talking through this camera now`);
    endTalk(id, 'started again');
  }
  let host;
  try { host = onvif.fromRtsp(cam.url).host; } catch { throw new HttpError(409, 'The camera has no valid RTSP URL'); }
  const talk = new TapoTalk({ host, port: cam.talkPort || 8800, cloudPassword: cam.tapoPassword });
  try {
    await talk.start();
  } catch (e) {
    throw new HttpError(502, e instanceof TapoError ? e.message : 'The camera did not answer');
  }
  const id = crypto.randomUUID();
  const t = { camId: cam.id, userId: user.id, username: user.username, role: user.role, talk, started: Date.now(), last: Date.now() };
  // The browser posts every fraction of a second; silence from it means it is gone.
  t.timer = setInterval(() => { if (Date.now() - t.last > TALK_IDLE_MS) endTalk(id, 'browser stopped sending'); }, 2000);
  talk.onClose = (err) => { if (talks.has(id)) endTalk(id, err ? err.message : 'camera hung up'); };
  talks.set(id, t);
  send(res, 200, { talkId: id });
});
// A chunk of A-law audio (8000 bytes = 1 s at most).
route('POST', '/api/talk/:talkId', 'user', async (req, res, { user, params }) => {
  const t = talks.get(params.talkId);
  if (!t || t.userId !== user.id) throw new HttpError(410, 'The talk line is closed');
  const body = await readBody(req, 8000);
  t.last = Date.now();
  t.talk.send(body);
  send(res, 200, { ok: true });
});
route('DELETE', '/api/talk/:talkId', 'user', async (req, res, { user, params }) => {
  const t = talks.get(params.talkId);
  if (t && t.userId === user.id) endTalk(params.talkId);
  send(res, 200, { ok: true });
});

// Live state of each camera as MediaMTX sees it.
route('GET', '/api/status', 'user', async (req, res, { user }) => {
  let states = null;
  try { states = await mtx.pathStates(); } catch { /* reported as unreachable below */ }
  const cameras = {};
  for (const g of visibleGroups(user)) {
    for (const c of sortedCameras(g.id)) {
      const p = states && states.get(mtx.pathName(c.id, 'main'));
      const s = states && c.subUrl ? states.get(mtx.pathName(c.id, 'sub')) : null;
      const live = [p, s].filter((x) => x && x.ready);
      cameras[c.id] = {
        state: !c.enabled ? 'disabled' : !states ? 'unknown' : live.length ? 'online' : db.settings.onDemand ? 'standby' : 'offline',
        tracks: live.length ? live[0].tracks || [] : [],
        viewers: [p, s].reduce((n, x) => n + (x && x.readers ? x.readers.length : 0), 0),
      };
    }
  }
  send(res, 200, { gateway: !!states, cameras });
});

// Watching is logged once per user and site every 15 minutes, not once per
// camera tile, so a 7x7 wall does not flood the log.
const watched = new Map();
function logWatching(req, user, cam) {
  const key = user.id + ':' + cam.groupId;
  const now = Date.now();
  if (watched.get(key) > now - 15 * 60 * 1000) return;
  watched.set(key, now);
  for (const [k, t] of watched) if (t < now - 15 * 60 * 1000) watched.delete(k);
  logActivity(req, user, 'Watched live video', groupName(cam.groupId));
}

// --- WebRTC signalling (WHEP), proxied so MediaMTX needs no public HTTP port ---
route('POST', '/api/whep/:id/:stream', 'user', async (req, res, { user, params }) => {
  needLive(user);
  const cam = cameraFor(user, params.id);
  if (!cam.enabled) throw new HttpError(409, 'Camera is disabled');
  const stream = params.stream === 'sub' && cam.subUrl ? 'sub' : 'main';
  const sdp = (await readBody(req, 64 * 1024)).toString('utf8');
  let r;
  try { r = await mtx.whepOffer(cam.id, stream, sdp); } catch { throw new HttpError(502, 'Streaming gateway is not reachable'); }
  if (r.status !== 201) throw new HttpError(r.status === 404 ? 404 : 502, r.status === 404 ? 'Camera is not sending video' : 'Streaming gateway refused the request');
  logWatching(req, user, cam);
  res.writeHead(201, { 'content-type': 'application/sdp', 'cache-control': 'no-store', 'x-whep-session': r.session, 'x-whep-stream': stream });
  res.end(r.body);
});
route('DELETE', '/api/whep/:id/:stream/:session', 'user', async (req, res, { user, params }) => {
  const cam = cameraFor(user, params.id);
  if (!/^[0-9a-f-]{36}$/.test(params.session)) throw new HttpError(400, 'Bad session');
  await mtx.whepClose(cam.id, params.stream === 'sub' ? 'sub' : 'main', params.session);
  send(res, 200, { ok: true });
});

// --- users ---
function parseUsername(value, self) {
  const username = text(value, 'Username', { max: 40 }).toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new HttpError(400, 'Username: 3-40 characters, letters, digits, . _ -');
  if (db.users.some((u) => u !== self && u.username === username)) throw new HttpError(409, 'That username is taken');
  return username;
}
route('GET', '/api/users', 'admin', async (req, res) => send(res, 200, db.users.map(publicUser)));
route('POST', '/api/users', 'admin', async (req, res, { user }) => {
  const body = await readJson(req);
  const username = parseUsername(body.username);
  if (!ROLES.includes(body.role)) throw new HttpError(400, 'Invalid role');
  const u = { id: newId(), username, role: body.role, pass: hashPassword(password(body.password, username)), groupIds: parseGroupIds(body.groupIds), ...accessFields(body, body.role, null) };
  db.users.push(u);
  store.save();
  logActivity(req, user, 'Added user', `${u.username} (${u.role}, ${u.role === 'admin' ? 'all sites' : siteList(u.groupIds)}${u.role === 'admin' ? '' : `, ${ACCESS_LABEL[accessOf(u)]}`})`);
  send(res, 201, publicUser(u));
});
route('PUT', '/api/users/:id', 'admin', async (req, res, { user, params }) => {
  const u = db.users.find((x) => x.id === params.id);
  if (!u) throw new HttpError(404, 'User not found');
  const body = await readJson(req);
  if (!ROLES.includes(body.role)) throw new HttpError(400, 'Invalid role');
  if (u.role === 'admin' && body.role !== 'admin') {
    if (u.id === user.id) throw new HttpError(400, 'You cannot remove your own admin role');
    if (adminCount() <= 1) throw new HttpError(400, 'At least one admin is required');
  }
  // Admins can rename other users; your own username stays as it is.
  const username = body.username !== undefined && u.id !== user.id ? parseUsername(body.username, u) : u.username;
  const changed = u.role !== body.role || !!body.password;
  const groupIds = parseGroupIds(body.groupIds);
  const what = [
    username !== u.username && `renamed to ${username}`,
    body.role !== u.role && `role ${u.role} → ${body.role}`,
    !!body.password && 'password reset',
    groupIds.slice().sort().join() !== (u.groupIds || []).slice().sort().join() && `sites: ${siteList(groupIds)}`,
  ].filter(Boolean);
  const acc = accessFields(body, body.role, u);
  const oldAccess = accessOf(u);
  const newAccess = accessOf({ ...u, role: body.role, ...acc });
  if (body.role !== 'admin' && newAccess !== oldAccess) what.push(`access: ${ACCESS_LABEL[newAccess]}`);
  const oldName = u.username;
  u.username = username;
  u.role = body.role;
  u.groupIds = groupIds;
  u.canRecordings = acc.canRecordings;
  u.canLive = acc.canLive;
  if (body.password) u.pass = hashPassword(password(body.password, username));
  if (changed && u.id !== user.id) dropSessions(u.id);
  store.save();
  forgetInitialPassword();
  logActivity(req, user, 'Edited user', `${oldName}${what.length ? ': ' + what.join(', ') : ' (no changes)'}`);
  send(res, 200, publicUser(u));
});
// For a lost phone: removes every passkey of the account.
route('DELETE', '/api/users/:id/passkeys', 'admin', async (req, res, { user, params }) => {
  const u = db.users.find((x) => x.id === params.id);
  if (!u) throw new HttpError(404, 'User not found');
  const n = (u.passkeys || []).length;
  u.passkeys = [];
  store.save();
  logActivity(req, user, 'Removed fingerprint sign-in', `${u.username}: all ${n}`);
  send(res, 200, publicUser(u));
});
// For a lost or sold device: forgets every remembered device of the account.
route('DELETE', '/api/users/:id/devices', 'admin', async (req, res, { user, params }) => {
  const u = db.users.find((x) => x.id === params.id);
  if (!u) throw new HttpError(404, 'User not found');
  const n = (u.devices || []).length;
  const phones = (u.alarmPhones || []).length;
  u.devices = [];
  u.alarmPhones = []; // a lost phone gets no more alarms
  store.save();
  logActivity(req, user, 'Forgot remembered devices', `${u.username}: all ${n}${phones ? `, ${phones} alarm phone(s)` : ''}`);
  send(res, 200, publicUser(u));
});
route('DELETE', '/api/users/:id', 'admin', async (req, res, { user, params }) => {
  const u = db.users.find((x) => x.id === params.id);
  if (!u) throw new HttpError(404, 'User not found');
  if (u.id === user.id) throw new HttpError(400, 'You cannot delete your own account');
  db.users = db.users.filter((x) => x.id !== u.id);
  dropSessions(u.id);
  store.save();
  forgetInitialPassword();
  logActivity(req, user, 'Deleted user', `${u.username} (${u.role})`);
  send(res, 200, { ok: true });
});

// --- settings ---
route('PUT', '/api/settings', 'admin', async (req, res, { user }) => {
  const body = await readJson(req);
  const rotate = Number(body.rotateSeconds);
  const hours = Number(body.sessionHours);
  const idle = Number(body.idleMinutes);
  const remember = body.rememberDays === undefined ? rememberDays() : Number(body.rememberDays);
  if (!LAYOUTS.includes(body.defaultLayout)) throw new HttpError(400, 'Invalid layout');
  if (!TRANSPORTS.includes(body.rtspTransport)) throw new HttpError(400, 'Invalid RTSP transport');
  if (!Number.isInteger(rotate) || rotate < 0 || rotate > 3600) throw new HttpError(400, 'Auto-rotate must be 0-3600 seconds');
  if (!(hours >= 1 && hours <= 720)) throw new HttpError(400, 'Session length must be 1-720 hours');
  if (!Number.isInteger(idle) || (idle !== 0 && (idle < 5 || idle > 1440))) throw new HttpError(400, 'Idle sign-out must be 0 (off) or 5-1440 minutes');
  if (!Number.isInteger(remember) || remember < 0 || remember > 365) throw new HttpError(400, 'Remember devices must be 0 (off) or 1-365 days');
  const old = { ...db.settings };
  Object.assign(db.settings, {
    appName: text(body.appName, 'Name', { max: 40 }),
    defaultLayout: body.defaultLayout,
    rotateSeconds: rotate,
    rtspTransport: body.rtspTransport,
    onDemand: !!body.onDemand,
    sessionHours: hours,
    idleMinutes: idle,
    rememberDays: remember,
    autoUpdateRecorders: body.autoUpdateRecorders === undefined ? db.settings.autoUpdateRecorders !== false : !!body.autoUpdateRecorders,
  });
  store.save();
  if (db.settings.autoUpdateRecorders && !old.autoUpdateRecorders) recorderUpdates.tick().catch(() => {});
  const labels = { appName: 'name', defaultLayout: 'default layout', rotateSeconds: 'auto-rotate seconds', rtspTransport: 'RTSP transport', onDemand: 'connect on demand', sessionHours: 'session hours', idleMinutes: 'idle sign-out minutes', rememberDays: 'remember devices days', autoUpdateRecorders: 'update recorders automatically' };
  const diff = Object.keys(labels).filter((k) => old[k] !== db.settings[k]).map((k) => `${labels[k]}: ${old[k]} → ${db.settings[k]}`);
  logActivity(req, user, 'Changed settings', diff.join(', ') || '(no changes)');
  mtx.sync();
  if (old.rtspTransport !== db.settings.rtspTransport) camSync.schedule(null, user.username);
  send(res, 200, db.settings);
});

// --- remote recorders (Gundil Recorder at each site) ---
const publicRecorder = (r, user) => ({
  id: r.id, name: r.name, groupId: hasSite(r) ? r.groupId : '', siteName: hasSite(r) ? groupName(r.groupId) : '',
  ...(user.role === 'admin' ? { url: r.url, insecureTls: !!r.insecureTls, keyHint: r.key ? r.key.slice(-4) : '', cameraSync: camSync.state(r.id) } : {}),
});
// Every recorder belongs to a site. One without (from an older portal, or
// whose site was deleted) is visible to admins only until it gets one.
const hasSite = (r) => !!r.groupId && db.groups.some((g) => g.id === r.groupId);
const visibleRecorders = (user) => (canRecordings(user)
  ? db.recorders.filter((r) => (hasSite(r) ? canAccessGroup(user, r.groupId) : user.role === 'admin')) : []);
// Recorders take their cameras from the portal (see recorder-sync.js).
const camSync = makeRecorderSync({
  db, store, recorders, hasSite,
  onChange: (r, res, who) => {
    const parts = [res.added && `${res.added} added`, res.updated && `${res.updated} updated`, res.removed && `${res.removed} removed`].filter(Boolean);
    activity.add({ user: who || 'portal', role: '', action: res.error ? 'Recorder camera sync failed' : 'Synced recorder cameras',
      detail: `${r.name}: ${parts.join(', ') || 'no changes'}${res.error ? ` (${res.error.slice(0, 300)})` : ''}` });
  },
});
function recorderFor(user, id) {
  if (!canRecordings(user)) throw new HttpError(403, 'Recordings are not enabled for your account');
  const r = visibleRecorders(user).find((x) => x.id === id);
  if (!r) throw new HttpError(404, 'Recorder not found');
  return r;
}
// Recorder errors carry their own HTTP status.
const viaRecorder = (fn) => async (...args) => {
  try { return await fn(...args); } catch (e) {
    if (e instanceof recorders.RecorderError) throw new HttpError(e.status, e.message);
    throw e;
  }
};
// Recorders have no name of their own: the portal shows the site they
// belong to, or their address without a site. Several recorders in one site
// are told apart by their address.
const siteOf = (r) => (r.groupId && db.groups.some((g) => g.id === r.groupId) ? groupName(r.groupId) : '');
function recorderHost(url) {
  try { const u = new URL(url); return u.port && u.port !== String(recorders.DEFAULT_PORT) ? u.host : u.hostname; } catch { return String(url || ''); }
}
function recorderLabel(r) {
  const site = siteOf(r);
  if (!site) return recorderHost(r.url);
  const shared = db.recorders.some((x) => x !== r && x.id !== r.id && x.groupId === r.groupId);
  return shared ? `${site} (${recorderHost(r.url)})` : site;
}
// Recompute every recorder's label (after a recorder or site changes).
function relabelRecorders() {
  let changed = false;
  for (const r of db.recorders) { const n = recorderLabel(r); if (r.name !== n) { r.name = n; changed = true; } }
  return changed;
}
async function recorderFields(body, old) {
  const url = recorders.normalizeUrl(body.url);
  // The access key is never typed: Install recorder creates it (and a
  // reinstall replaces it), so Edit keeps the recorder's current key.
  const key = (old && old.key) || '';
  if (!/^sprk_[A-Za-z0-9_-]{20,}$/.test(key)) throw new HttpError(400, 'Paste the access key created on the recorder (Portal access page); it starts with sprk_');
  const groupId = body.groupId ? String(body.groupId) : '';
  if (!groupId) throw new HttpError(400, db.groups.length ? 'Choose the site this recorder belongs to' : 'Create a site first (Sites page): every recorder belongs to a site');
  if (!db.groups.some((g) => g.id === groupId)) throw new HttpError(400, 'Unknown site');
  const fields = { url, key, groupId, insecureTls: body.insecureTls === true };
  fields.name = recorderLabel({ ...fields, id: old && old.id });
  if (!body.skipCheck) await recorders.getJson({ ...fields }, '/api/info');
  return fields;
}

route('GET', '/api/recorders', 'user', async (req, res, { user }) => {
  if (!canRecordings(user)) throw new HttpError(403, 'Recordings are not enabled for your account');
  // Same order as the sites everywhere else (Live View, Sites page); then
  // by address. Recorders without a site (older portals) come last.
  const pos = new Map(db.groups.map((g, i) => [g.id, i]));
  const at = (r) => (pos.has(r.groupId) ? pos.get(r.groupId) : Infinity);
  const list = [...visibleRecorders(user)].sort((a, b) => at(a) - at(b) || String(a.url).localeCompare(String(b.url), undefined, { numeric: true }));
  send(res, 200, list.map((r) => publicRecorder(r, user)));
});
// The recorder's own site name (its sign-in and Storage pages) follows the
// portal site it belongs to; without a site it keeps its own.
const ctrlChars = /[\x00-\x1f\x7f]/g;
const recorderSiteName = (groupId) => (groupId && db.groups.some((g) => g.id === groupId) ? groupName(groupId) : '').replace(ctrlChars, ' ').trim().slice(0, 60);
// Best effort: returns '' or a warning to show. Needs a recorder key with
// "Allow managing recordings" (and a recorder version that has it).
async function syncSiteName(req, user, r) {
  const want = recorderSiteName(r.groupId);
  if (!want) return '';   // no portal site: the recorder keeps its own site name
  try {
    const info = await recorders.getJson(r, '/api/info');
    if (info.site_name === want) return '';
    if (!(info.can_manage || info.can_delete)) return `The recorder's site name stays "${info.site_name}": its access key may not manage recordings (on the recorder: Portal access, tick "Can manage recordings").`;
    await recorders.setSiteName(r, want);
    logActivity(req, user, 'Changed recorder site name', `${r.name}: ${info.site_name} → ${want}`);
    return '';
  } catch (e) {
    return `The recorder's site name could not be set to "${want}": ${e.message}`;
  }
}
// Recorders are added by Install recorder (/api/recorder-installs) only.
route('PUT', '/api/recorders/:id', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = db.recorders.find((x) => x.id === params.id);
  if (!r) throw new HttpError(404, 'Recorder not found');
  Object.assign(r, await recorderFields(await readJson(req), r));
  relabelRecorders();
  store.save();
  logActivity(req, user, 'Edited recorder', `${r.name} (${r.url})`);
  const warning = await syncSiteName(req, user, r);
  camSync.schedule([r.groupId], user.username);
  send(res, 200, { ...publicRecorder(r, user), warning });
}));
route('DELETE', '/api/recorders/:id', 'admin', async (req, res, { user, params }) => {
  const r = db.recorders.find((x) => x.id === params.id);
  if (!r) throw new HttpError(404, 'Recorder not found');
  db.recorders = db.recorders.filter((x) => x !== r);
  store.save();
  logActivity(req, user, 'Removed recorder', r.name);
  send(res, 200, { ok: true });
});
route('GET', '/api/recorders/:id/status', 'user', viaRecorder(async (req, res, { user, params }) => {
  send(res, 200, await recorders.getJson(recorderFor(user, params.id), '/api/status'));
}));
route('GET', '/api/recorders/:id/info', 'user', viaRecorder(async (req, res, { user, params }) => {
  send(res, 200, await recorders.getJson(recorderFor(user, params.id), '/api/info'));
}));
route('GET', '/api/recorders/:id/days/:cam', 'user', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  if (!recorders.CAM_RE.test(params.cam)) throw new HttpError(404, 'Camera not found');
  send(res, 200, await recorders.getJson(r, `/api/recordings/${encodeURIComponent(params.cam)}/days`));
}));
route('GET', '/api/recorders/:id/files/:cam', 'user', viaRecorder(async (req, res, { user, params, query }) => {
  const r = recorderFor(user, params.id);
  const date = query.get('date') || '';
  if (!recorders.CAM_RE.test(params.cam)) throw new HttpError(404, 'Camera not found');
  if (!recorders.DATE_RE.test(date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
  send(res, 200, await recorders.getJson(r, `/api/recordings/${encodeURIComponent(params.cam)}?date=${date}`));
}));
// Admins only: the recorder's maximum number of files per camera.
route('PUT', '/api/recorders/:id/limits', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  const body = await readJson(req);
  const n = body.maxFilesPerCamera;
  if (!Number.isInteger(n) || n < 0 || n > 10000000) throw new HttpError(400, 'Maximum files per camera must be a whole number, 0 (no limit) or more');
  const out = await recorders.setFileLimit(r, n);
  logActivity(req, user, 'Changed recorder file limit', `${r.name}: ${n ? `${n} files per camera` : 'no limit'}`);
  send(res, 200, out);
}));

// Admins only: install Gundil Recorder at a new site over SSH. The SSH
// password is used for this one installation and never stored.
const portNumber = (v, label, dflt) => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new HttpError(400, `${label} must be a number from 1 to 65535`);
  return n;
};
route('POST', '/api/recorder-installs', 'admin', async (req, res, { user }) => {
  const problem = recorderInstall.available();
  if (problem) throw new HttpError(500, problem);
  const body = await readJson(req);
  const target = text(body.target, 'SSH sign-in', { max: 200 });
  if (!recorderInstall.TARGET_RE.test(target)) throw new HttpError(400, 'SSH sign-in must look like user@192.168.10.20 or user@host.example.com');
  const password = typeof body.password === 'string' ? body.password : '';
  if (!password) throw new HttpError(400, 'SSH password is required');
  if (password.length > 256 || /[\r\n\0]/.test(password)) throw new HttpError(400, 'SSH password is not valid');
  const sshPort = portNumber(body.sshPort, 'SSH port', 22);
  const port = portNumber(body.port, 'Recorder port', 8090);
  const recordingsDir = text(body.recordingsDir, 'Recordings folder', { max: 200, required: false });
  if (/[\0\r\n'"`$]/.test(recordingsDir)) throw new HttpError(400, 'Recordings folder contains characters that are not allowed');
  const groupId = body.groupId ? String(body.groupId) : '';
  if (!groupId) throw new HttpError(400, db.groups.length ? 'Choose the site this recorder belongs to' : 'Create a site first (Sites page): every recorder belongs to a site');
  if (!db.groups.some((g) => g.id === groupId)) throw new HttpError(400, 'Unknown site');
  const host = target.split('@')[1];
  // The portal reaches the recorder at the SSH address, on the recorder port.
  const url = recorders.normalizeUrl(`${host}:${port}`);
  if (recorderInstall.running(target)) throw new HttpError(409, `An installation on ${host} is already running`);
  // The recorder's own site name (its sign-in and Storage pages): the
  // portal site chosen; without one the recorder keeps its default.
  const siteName = recorderSiteName(groupId);
  const name = recorderLabel({ url, groupId });
  const job = recorderInstall.start({
    target, password, sshPort: sshPort === 22 ? null : sshPort, port: port === 8090 ? null : port, recordingsDir, siteName,
    knownHosts: path.join(store.DATA_DIR, 'ssh_known_hosts'),
    ffmpegCache: path.join(store.DATA_DIR, 'ffmpeg-static'),
    onDone: async (j, key) => {
      // Installing again on a recorder the portal already has (same
      // address): keep its entry (camera links, preferences), use the new
      // key, and revoke the old key on the recorder.
      const existing = db.recorders.find((x) => x.url === url);
      const oldKey = existing ? existing.key : '';
      const r = existing || { id: newId(), name, url, key, groupId, insecureTls: false };
      Object.assign(r, { key, groupId, insecureTls: false });
      r.name = recorderLabel(r);
      // The service has just started: give it a moment to answer.
      let warning = '';
      for (let i = 0; ; i++) {
        try { await recorders.getJson(r, '/api/info'); break; } catch (e) {
          if (i >= 5) { warning = `Installed, but the portal cannot reach the recorder at ${url} yet (${e.message}). Check the address (Settings → Recorders → Edit) and the firewall.`; break; }
          await new Promise((ok) => setTimeout(ok, 2000));
        }
      }
      if (!existing) db.recorders.push(r);
      relabelRecorders();
      store.save();
      let revoked = false;
      if (existing && oldKey && oldKey !== key) {
        try {
          await recorders.callJson(r, 'POST', '/api/keys/revoke', { key: oldKey });
          revoked = true;
        } catch (e) {
          // 404: the old key is already gone (e.g. the recorder was reset).
          if (e.status !== 404) warning = [warning, `The old access key could not be revoked (${e.message}); revoke it on the recorder (Portal access).`].filter(Boolean).join(' ');
        }
      }
      logActivity(req, user, existing ? 'Reinstalled recorder' : 'Installed recorder',
        `${r.name} on ${target} (${url})${existing ? (revoked ? '; old access key revoked' : '; new access key') : ''}`);
      camSync.schedule([r.groupId], user.username);
      return { recorder: publicRecorder(r, user), warning, reinstalled: !!existing, oldKeyRevoked: revoked };
    },
  });
  logActivity(req, user, 'Started recorder installation', `${name} on ${target}`);
  send(res, 202, recorderInstall.view(job));
});
// --- Windows recorders: Gundil-Recorder-Setup.exe, then pairing by address ---
const WINDOWS_SETUP = process.env.RECORDER_WINDOWS_SETUP || path.join(__dirname, '..', 'recorder-dist', 'Gundil-Recorder-Setup.exe');
route('GET', '/api/recorder-windows-setup', 'admin', async (req, res, { user }) => {
  let st;
  try { st = fs.statSync(WINDOWS_SETUP); } catch {
    throw new HttpError(404, 'The Windows setup is not built on this portal. Deploy the portal with scripts/deploy.sh (Docker builds it), or run scripts/build-windows-setup.sh.');
  }
  logActivity(req, user, 'Downloaded Windows recorder setup');
  res.writeHead(200, {
    'content-type': 'application/vnd.microsoft.portable-executable', 'content-length': st.size,
    'content-disposition': 'attachment; filename="Gundil-Recorder-Setup.exe"', 'cache-control': 'no-store',
  });
  fs.createReadStream(WINDOWS_SETUP).pipe(res);
});
// Add a Windows recorder by its address: it must answer, and its pairing
// must be open (for 24 hours after the setup ran, once). The recorder then
// gives this portal an access key with every permission and revokes all
// others. Adding an address the portal already has replaces its key.
route('POST', '/api/recorders/windows', 'admin', viaRecorder(async (req, res, { user }) => {
  const body = await readJson(req);
  const groupId = body.groupId ? String(body.groupId) : '';
  if (!groupId) throw new HttpError(400, db.groups.length ? 'Choose the site this recorder belongs to' : 'Create a site first (Sites page): every recorder belongs to a site');
  if (!db.groups.some((g) => g.id === groupId)) throw new HttpError(400, 'Unknown site');
  const address = text(body.address, 'IP address', { max: 200 });
  const url = recorders.normalizeUrl(address);
  const probe = { url, key: '', name: recorderHost(url) };
  let site;
  try { site = await recorders.getJson(probe, '/api/site'); } catch {
    throw new HttpError(502, `No Gundil Recorder answers at ${url}. Is the setup finished on that PC, and can the portal reach it (network, VPN, firewall)?`);
  }
  if (site.recorder !== 'Gundil Recorder') {
    throw new HttpError(409, `${url} answers, but it runs an older Gundil Recorder or something else. Run the latest Windows setup on that PC (Download Windows installer).`);
  }
  if (!site.pairing_open) {
    throw new HttpError(409, `${url} is a Gundil Recorder, but its pairing is closed: a recorder pairs once, within 24 hours after its setup ran. Run the setup on that PC again, then add it here.`);
  }
  const paired = await recorders.callJson(probe, 'POST', '/api/pairing', { portal: String(req.headers.host || 'Gundil portal').slice(0, 80) });
  if (!/^sprk_[A-Za-z0-9_-]{20,}$/.test(paired.key || '')) throw new HttpError(502, 'The recorder gave an invalid access key');
  const existing = db.recorders.find((x) => x.url === url);
  const r = existing || { id: newId(), url };
  Object.assign(r, { key: paired.key, groupId, insecureTls: false });
  if (!existing) db.recorders.push(r);
  relabelRecorders();
  store.save();
  logActivity(req, user, existing ? 'Re-paired Windows recorder' : 'Added Windows recorder', `${r.name} (${url})`);
  const warning = await syncSiteName(req, user, r);
  camSync.schedule([r.groupId], user.username);
  send(res, existing ? 200 : 201, { ...publicRecorder(r, user), warning, repaired: !!existing });
}));

route('GET', '/api/recorder-installs/:id', 'admin', async (req, res, { params }) => {
  const job = recorderInstall.get(params.id);
  if (!job) throw new HttpError(404, 'Installation not found');
  send(res, 200, recorderInstall.view(job));
});

// Admins only: the recorder program this portal ships, and installing it on
// a recorder (the recorder restarts into it).
route('GET', '/api/recorder-software', 'admin', async (req, res) => {
  const p = recorderPackage.get();
  send(res, 200, p.error ? { error: p.error } : { version: p.version, build: p.build });
});
route('POST', '/api/recorders/:id/update', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  const p = recorderPackage.get();
  if (p.error) throw new HttpError(500, p.error);
  const out = await recorders.pushUpdate(r, p);
  if (out.restarting) logActivity(req, user, 'Updated recorder software', `${r.name}: version ${p.version} (build ${p.build})`);
  send(res, 200, { ...out, version: p.version, build: p.build });
}));

// Admins only: the cameras a recorder records come from its portal site
// (recorder-sync.js). This shows the portal's cameras next to the
// recorder's, syncs on request, and removes cameras added on the recorder
// itself. Needs a recorder key with "Allow managing cameras"; RTSP
// addresses are never sent to the browser here or logged.
const REC_CAM_ID = /^[A-Za-z0-9_-]{1,40}$/;
async function cameraSyncView(r) {
  const out = { site: hasSite(r) ? groupName(r.groupId) : '', portal: [], others: [], sync: camSync.state(r.id), error: '' };
  let recCams = [];
  try { recCams = await recorders.callJson(r, 'GET', '/api/cameras'); } catch (e) { out.error = e.message; }
  const map = r.cameraMap || {};
  const mapped = new Set(Object.values(map));
  const byId = new Map(recCams.map((c) => [c.id, c]));
  out.portal = (hasSite(r) ? sortedCameras(r.groupId) : []).map((c) => {
    const rc = map[c.id] ? byId.get(map[c.id]) : null;
    return { id: c.id, name: c.name, enabled: c.enabled !== false, record: c.record !== false,
      recorder: rc ? { id: rc.id, name: rc.name, enabled: rc.enabled, status: rc.status } : null };
  });
  out.others = recCams.filter((c) => !mapped.has(c.id)).map((c) => ({ id: c.id, name: c.name, enabled: c.enabled, status: c.status }));
  return out;
}
route('GET', '/api/recorders/:id/camera-sync', 'admin', viaRecorder(async (req, res, { user, params }) => {
  send(res, 200, await cameraSyncView(recorderFor(user, params.id)));
}));
route('POST', '/api/recorders/:id/camera-sync', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  const result = await camSync.syncNow(r);
  const parts = [result.added && `${result.added} added`, result.updated && `${result.updated} updated`, result.removed && `${result.removed} removed`].filter(Boolean);
  logActivity(req, user, result.error ? 'Recorder camera sync failed' : 'Synced recorder cameras', `${r.name}: ${parts.join(', ') || 'no changes'}${result.error ? ` (${result.error.slice(0, 300)})` : ''}`);
  send(res, 200, await cameraSyncView(r));
}));
route('DELETE', '/api/recorders/:id/cameras/:cam', 'admin', viaRecorder(async (req, res, { user, params, query }) => {
  const r = recorderFor(user, params.id);
  if (!REC_CAM_ID.test(params.cam)) throw new HttpError(404, 'Camera not found');
  const wipe = query.get('deleteRecordings') === '1';
  const name = query.get('name') || params.cam;
  await recorders.callJson(r, 'DELETE', `/api/cameras/${params.cam}${wipe ? '?delete_recordings=1' : ''}`);
  logActivity(req, user, 'Removed recorder camera', `${r.name}: ${name.slice(0, 60)}${wipe ? ' (and its recordings)' : ''}`);
  for (const [pid, rid] of Object.entries(r.cameraMap || {})) if (rid === params.cam) { delete r.cameraMap[pid]; store.save(); }
  send(res, 200, { ok: true });
}));

// Admins only: after an update, the recorder keeps only the portal's own
// access key; every other key on it is revoked. Needs "Allow portal sign-in".
// Admins only: uninstall the recorder from its machine (all platforms; the
// recorder removes itself with its own uninstaller), then forget it here.
// deleteData: also its recordings, settings and accounts.
route('POST', '/api/recorders/:id/uninstall', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  const deleteData = (await readJson(req)).deleteData === true;
  try {
    await recorders.callJson(r, 'POST', '/api/uninstall', { delete_data: deleteData });
  } catch (e) {
    if (e.status === 404) throw new HttpError(409, 'This recorder\'s version cannot uninstall itself yet: update it first (Update on its row), then uninstall.');
    if (e.status === 403) throw new HttpError(409, 'The portal\'s access key on this recorder lacks full control ("Can sign in from the portal"). Install the recorder again from the portal (keeps its data), then uninstall.');
    throw e;
  }
  db.recorders = db.recorders.filter((x) => x !== r);
  relabelRecorders();
  store.save();
  logActivity(req, user, deleteData ? 'Uninstalled recorder and deleted its data' : 'Uninstalled recorder', r.name);
  send(res, 200, { ok: true });
}));

route('POST', '/api/recorders/:id/revoke-other-keys', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  let out;
  try { out = await recorders.callJson(r, 'POST', '/api/keys/revoke-others'); } catch (e) { throw signinHint(e); }
  if (out.revoked) logActivity(req, user, 'Revoked old recorder access keys', `${r.name}: ${out.revoked} key(s)`);
  send(res, 200, { revoked: out.revoked || 0 });
}));

// Admins only: open a recorder's web interface already signed in. The
// recorder gives a one-time link (valid for a minute) for this admin; the
// portal key needs "Allow portal sign-in".
const signinHint = (e) => (e.status === 403 && /may not sign in/.test(e.message)) || (e.status === 404)
  ? new HttpError(409, 'This recorder cannot be opened from the portal yet: update it (Update on its row), then on the recorder open Portal access and tick "Can sign in from the portal" for the portal\'s key. Recorders installed or reinstalled from the portal have it.')
  : e;
route('POST', '/api/recorders/:id/sso', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  let out;
  try { out = await recorders.callJson(r, 'POST', '/api/sso', { user: user.username }); } catch (e) { throw signinHint(e); }
  if (!/^\/sso\?t=[A-Za-z0-9_-]+$/.test(out.path || '')) throw new HttpError(502, 'The recorder gave an invalid sign-in link');
  logActivity(req, user, 'Opened recorder', r.name);
  send(res, 200, { url: r.url + out.path });
}));
// Admins only: the recorder's own "admin" account password (for signing in
// on the recorder directly). Set from the portal: no forced change.
route('PUT', '/api/recorders/:id/admin-password', 'admin', viaRecorder(async (req, res, { user, params }) => {
  const r = recorderFor(user, params.id);
  const pw = (await readJson(req)).password;
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) throw new HttpError(400, 'Password must be at least 8 characters');
  if (pw.trim().toLowerCase() === 'admin') throw new HttpError(400, 'Password cannot be the same as the username');
  try { await recorders.callJson(r, 'PUT', '/api/users/admin/password', { password: pw }); } catch (e) { throw signinHint(e); }
  logActivity(req, user, 'Set recorder admin password', r.name);
  send(res, 200, { ok: true });
}));

// Admins only: delete a site's recordings (all cameras, or ?camera=<folder>).
route('DELETE', '/api/recorders/:id/recordings', 'admin', viaRecorder(async (req, res, { user, params, query }) => {
  const r = recorderFor(user, params.id);
  const cam = query.get('camera') || '';
  if (cam && !recorders.CAM_RE.test(cam)) throw new HttpError(404, 'Camera not found');
  const out = await recorders.deleteRecordings(r, cam);
  logActivity(req, user, 'Deleted recordings', `${r.name} / ${cam || 'all cameras'}: ${out.deleted} file(s)`);
  send(res, 200, out);
}));
route('GET', '/api/recorders/:id/video/:cam/:file', 'user', viaRecorder(async (req, res, { user, params, query }) => {
  const r = recorderFor(user, params.id);
  if (!recorders.CAM_RE.test(params.cam) || !recorders.FILE_RE.test(params.file)) throw new HttpError(404, 'Recording not found');
  const download = query.get('download') === '1';
  // The player asks for many byte ranges per file; log only the first.
  if (download || !req.headers.range || /^bytes=0-/.test(req.headers.range)) {
    logActivity(req, user, download ? 'Downloaded recording' : 'Played recording', `${r.name} / ${params.file}`);
  }
  await recorders.pipeVideo(r, params.cam, params.file, req, res, download);
}));

// --- backup and restore (admins) ---
const KNOWN_HOSTS = path.join(store.DATA_DIR, 'ssh_known_hosts');
const APP_VERSION = (() => { try { return require('../package.json').version; } catch { return ''; } })();
const backupPassword = (pw) => {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) throw new HttpError(400, 'The backup password must be at least 8 characters');
  return pw;
};
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

route('POST', '/api/backup', 'admin', async (req, res, { user }) => {
  const body = await readJson(req);
  const password = backupPassword(body.password);
  const { sessions, ...data } = db;
  // Each recorder's own configuration, a few at a time; one that is offline
  // or too old is listed as missing instead of stopping the backup.
  const recorderConfigs = [];
  const queue = [...db.recorders];
  await Promise.all([0, 1, 2, 3].map(async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        const out = await recorders.getJson(r, '/api/config-backup');
        recorderConfigs.push({ id: r.id, name: r.name, url: r.url, config: out });
      } catch (e) {
        recorderConfigs.push({ id: r.id, name: r.name, url: r.url, error: e.status === 404 ? 'its version cannot be backed up yet (update it)' : e.message });
      }
    }
  }));
  const obj = {
    format: backup.FORMAT, created: new Date().toISOString(), app: APP_VERSION,
    portal: { db: JSON.parse(JSON.stringify(data)), activity: activity.all(), knownHosts: readText(KNOWN_HOSTS) },
    recorders: recorderConfigs,
  };
  const file = backup.encrypt(obj, password);
  const missing = recorderConfigs.filter((r) => !r.config).length;
  logActivity(req, user, 'Downloaded backup', `${db.users.length} users, ${db.groups.length} sites, ${db.cameras.length} cameras, ${db.recorders.length} recorders${missing ? ` (${missing} recorder(s) without their settings)` : ''}`);
  const stamp = obj.created.slice(0, 16).replace(/[:T]/g, '-');
  res.writeHead(200, {
    'content-type': 'application/octet-stream', 'cache-control': 'no-store',
    'content-disposition': `attachment; filename="gundil-backup-${stamp}.spbak"`,
    'x-backup-missing': encodeURIComponent(JSON.stringify(recorderConfigs.filter((r) => !r.config).map((r) => `${r.name}: ${r.error}`))),
  });
  res.end(file);
});

// { password, file: base64 } -> the backup's contents, without changing anything.
async function openUpload(req) {
  const body = JSON.parse((await readBody(req, 60 * 1024 * 1024)).toString('utf8') || '{}');
  if (!body || typeof body.file !== 'string') throw new HttpError(400, 'Choose a backup file');
  try {
    return { body, obj: backup.decrypt(Buffer.from(body.file, 'base64'), body.password || '') };
  } catch (e) { throw new HttpError(400, e.message); }
}
route('POST', '/api/backup/inspect', 'admin', async (req, res) => {
  const { obj } = await openUpload(req);
  send(res, 200, backup.summary(obj));
});
route('POST', '/api/backup/restore', 'admin', async (req, res, { user }) => {
  const { body, obj } = await openUpload(req);
  const d = obj.portal.db;
  // 1. Recorders first, with the keys the portal uses NOW (a reinstalled
  //    recorder has a new key); the restored data then holds the backup's key,
  //    which the restored recorder configuration accepts again.
  const recorderResults = [];
  if (body.restoreRecorders === true) {
    for (const rc of obj.recorders || []) {
      if (!rc.config) { recorderResults.push({ name: rc.name, ok: false, error: 'not in the backup' }); continue; }
      const now = db.recorders.find((x) => x.url === rc.url) || d.recorders.find((x) => x.url === rc.url);
      if (!now) { recorderResults.push({ name: rc.name, ok: false, error: 'not found' }); continue; }
      try {
        await recorders.callJson(now, 'PUT', '/api/config-backup', rc.config);
        recorderResults.push({ name: rc.name, ok: true });
      } catch (e) {
        recorderResults.push({ name: rc.name, ok: false, error: e.status === 404 ? 'its version cannot restore yet (update it)' : e.message });
      }
    }
  }
  // 2. The portal: keep the current data on the server, then replace it.
  const { sessions, ...current } = db;
  const safety = backup.safetyCopy(store.DATA_DIR, { portal: { db: current, activity: activity.all(), knownHosts: readText(KNOWN_HOSTS) } });
  db.users = d.users; db.groups = d.groups; db.cameras = d.cameras; db.recorders = d.recorders;
  db.settings = { ...store.DEFAULT_SETTINGS, ...(d.settings || {}) };
  const devicesOn = db.meta.devicesOn; // devices switched on now must still go off
  db.meta = d.meta && typeof d.meta === 'object' ? d.meta : {};
  if (devicesOn) db.meta.devicesOn = devicesOn; else delete db.meta.devicesOn;
  Object.assign(db, store.withDefaults(d));
  tuyaClient = null; deviceCache = null; sceneCache = null;
  db.sessions = [];
  store.save();
  activity.replace(obj.portal.activity || []);
  if (typeof obj.portal.knownHosts === 'string') fs.writeFileSync(KNOWN_HOSTS, obj.portal.knownHosts, { mode: 0o600 });
  relabelRecorders();
  store.save();
  forgetInitialPassword();
  mtx.sync();
  camSync.schedule(null, user.username);
  const okRecs = recorderResults.filter((r) => r.ok).length;
  logActivity(req, user, 'Restored backup', `made ${obj.created}; ${d.users.length} users, ${d.groups.length} sites, ${d.cameras.length} cameras, ${d.recorders.length} recorders${body.restoreRecorders === true ? `; recorder settings restored on ${okRecs} of ${recorderResults.length}` : ''}; previous data kept in ${safety}`);
  send(res, 200, { ok: true, safety, recorders: recorderResults }, { 'set-cookie': sessionCookie('', 0) });
});

// --- activity log ---
route('GET', '/api/activity', 'admin', async (req, res, { query }) => {
  const limit = Math.min(500, Math.max(1, Number(query.get('limit')) || 100));
  const offset = Math.max(0, Number(query.get('offset')) || 0);
  // accounts: the current usernames, so the filter can tell them from failed sign-ins and deleted users.
  send(res, 200, { ...activity.list({ user: query.get('user') || '', limit, offset }), users: activity.users(), accounts: db.users.map((u) => u.username) });
});
route('DELETE', '/api/activity', 'admin', async (req, res, { user }) => {
  const { total } = activity.list({ limit: 1 });
  activity.clear();
  // Leave a trace of who emptied the log.
  logActivity(req, user, 'Cleared activity log', `${total} ${total === 1 ? 'entry' : 'entries'} removed`);
  send(res, 200, { ok: true });
});

// ---------- person detection and smart devices (Tuya) ----------
const tuya = require('./tuya');
const detections = require('./detections');
const makeAutomations = require('./automations');
const alarmsLib = require('./alarms');
const alarms = alarmsLib.create();

let tuyaClient = null;
function tuyaApi() {
  const t = db.integrations.tuya;
  if (!t.accessId || !t.accessSecret) throw new tuya.TuyaError('Smart devices are not set up: enter the Tuya project in Settings');
  if (!tuyaClient) tuyaClient = tuya.createClient(t);
  return tuyaClient;
}
// Is the detector watching this camera now (online, stream running)? "When empty" waits otherwise.
const detectorWatching = (cameraId) => { const st = detectorPublic(); return st.online && !!st.cameras[cameraId] && st.cameras[cameraId].state === 'running'; };
const automations = makeAutomations.create({ db, store, activity, detections, tuya: tuyaApi, watching: (id) => detectorWatching(id), alarm: (x) => alarms.add(x) });
let deviceCache = null; // { at, list }
let sceneCache = null; // { at, list }
async function tuyaDevices(fresh) {
  if (!fresh && deviceCache && Date.now() - deviceCache.at < 60000) return deviceCache.list;
  const list = await tuyaApi().devices();
  deviceCache = { at: Date.now(), list };
  return list;
}
// Tuya errors are about the user's setup, not ours: report them as 400.
async function tuyaCall(fn) {
  try { return await fn(); } catch (e) {
    if (e instanceof tuya.TuyaError) throw new HttpError(400, e.message);
    throw e;
  }
}
const tuyaPublic = () => {
  const t = db.integrations.tuya;
  return { region: t.region || 'eu', accessId: t.accessId || '', secretHint: t.accessSecret ? t.accessSecret.slice(-4) : '', uid: t.uid || '', configured: !!(t.accessId && t.accessSecret), regions: Object.entries(tuya.REGIONS).map(([id, r]) => ({ id, label: r.label })) };
};

route('GET', '/api/tuya', 'admin', async (req, res) => send(res, 200, tuyaPublic()));
route('PUT', '/api/tuya', 'admin', async (req, res, { user }) => {
  const body = await readJson(req);
  const region = String(body.region || '');
  if (!tuya.REGIONS[region]) throw new HttpError(400, 'Choose the data centre of your Tuya project');
  const accessId = text(body.accessId, 'Access ID', { max: 64 });
  if (!/^[A-Za-z0-9]+$/.test(accessId)) throw new HttpError(400, 'The Access ID has letters and digits only');
  const old = db.integrations.tuya;
  const accessSecret = text(body.accessSecret, 'Access Secret', { max: 64, required: !old.accessSecret }) || old.accessSecret;
  if (!/^[A-Za-z0-9]+$/.test(accessSecret)) throw new HttpError(400, 'The Access Secret has letters and digits only');
  const uid = text(body.uid, 'App account UID', { max: 64, required: false });
  if (uid && !/^[A-Za-z0-9]+$/.test(uid)) throw new HttpError(400, 'The app account UID has letters and digits only');
  db.integrations.tuya = { region, accessId, accessSecret, uid };
  tuyaClient = null; deviceCache = null; sceneCache = null;
  store.save();
  logActivity(req, user, 'Changed smart device settings', `Tuya project ${accessId} (${tuya.REGIONS[region].label})`);
  send(res, 200, tuyaPublic());
});
route('POST', '/api/tuya/test', 'admin', async (req, res) => {
  const list = await tuyaCall(() => tuyaDevices(true));
  send(res, 200, { ok: true, devices: list.length });
});
route('GET', '/api/tuya/devices', 'admin', async (req, res, { query }) => {
  send(res, 200, await tuyaCall(() => tuyaDevices(query.get('fresh') === '1')));
});
route('GET', '/api/tuya/scenes', 'admin', async (req, res, { query }) => {
  if (query.get('fresh') === '1' || !sceneCache || Date.now() - sceneCache.at > 60000) {
    sceneCache = { at: Date.now(), list: await tuyaCall(() => tuyaApi().scenes()) };
  }
  send(res, 200, sceneCache.list);
});
route('POST', '/api/tuya/scenes/:id/run', 'admin', async (req, res, { user, params }) => {
  const body = await readJson(req);
  if (!['v1', 'v2'].includes(body.api) || !/^[A-Za-z0-9_-]{1,64}$/.test(String(body.homeId || '')) || !/^[A-Za-z0-9_-]{1,64}$/.test(params.id)) throw new HttpError(400, 'Choose the scene');
  await tuyaCall(() => tuyaApi().runScene({ api: body.api, homeId: String(body.homeId), sceneId: params.id }));
  logActivity(req, user, 'Ran scene', text(body.name, 'Name', { max: 120, required: false }) || params.id);
  send(res, 200, { ok: true });
});
route('POST', '/api/tuya/devices/:id/test', 'admin', async (req, res, { user, params }) => {
  const body = await readJson(req);
  const code = String(body.code || '');
  if (!/^[a-z0-9_]{1,40}$/.test(code)) throw new HttpError(400, 'Choose the switch to test');
  await tuyaCall(() => tuyaApi().setSwitch(params.id, code, true));
  setTimeout(() => tuyaApi().setSwitch(params.id, code, false).catch(() => {}), 5000).unref();
  logActivity(req, user, 'Tested device', `${text(body.name, 'Name', { max: 120, required: false }) || params.id}`);
  send(res, 200, { ok: true });
});

// --- person detection settings (admins) ---
let detectorStatus = null; // what the detector last reported
const detectorPublic = () => {
  const s = detectorStatus;
  const online = !!s && Date.now() - s.at < 90000;
  return { online, lastSeen: s ? new Date(s.at).toISOString() : null, device: online ? s.device : '', processor: online ? s.processor || '' : '', model: online ? s.model || '' : '', gpuAvailable: online && !!s.gpuAvailable, gpuName: online ? s.gpuName || '' : '', gpuError: online ? s.gpuError || '' : '', cameras: online ? s.cameras || {} : {}, usage: online ? s.usage || {} : {} };
};
// Detector CPU cores (Automations page): the portal leaves a request file for the
// server's cron job (scripts/host-requests.sh), which applies it and writes the result.
const CPUS_REQUEST = path.join(path.dirname(UPDATE_REQUEST), 'detector-cpus');
const CPUS_RESULT = path.join(path.dirname(UPDATE_STATUS), 'detector-cpus.json');
function detectorCpus() {
  let requested = null;
  try { requested = { value: Number(fs.readFileSync(CPUS_REQUEST, 'utf8').trim()), at: fs.statSync(CPUS_REQUEST).mtime.toISOString() }; } catch { /* none waiting */ }
  let last = null;
  try { last = JSON.parse(fs.readFileSync(CPUS_RESULT, 'utf8')); } catch { /* never set here */ }
  const u = detectorPublic().usage;
  return { limit: u.cpuLimit ?? null, count: u.cpuCount ?? null, requested, last, canSet: fs.existsSync(path.dirname(CPUS_REQUEST)) };
}
route('POST', '/api/detection/cpus', 'admin', async (req, res, { user }) => {
  const cpus = Number((await readJson(req)).cpus);
  const max = detectorPublic().usage.cpuCount || 256;
  if (!Number.isFinite(cpus) || cpus < 0.1 || cpus > max || Math.round(cpus * 10) !== cpus * 10) throw new HttpError(400, `CPU cores must be 0.1-${max}, in steps of 0.1`);
  try {
    fs.writeFileSync(CPUS_REQUEST, `${cpus}\n`);
  } catch {
    throw new HttpError(409, 'This server cannot change the CPU cores from here yet: deploy once with scripts/deploy.sh.');
  }
  logActivity(req, user, 'Changed detector CPU cores', `${cpus} cores (applied by the server within a minute)`);
  send(res, 200, detectorCpus());
});
route('GET', '/api/detection', 'admin', async (req, res) => {
  send(res, 200, { ...db.detection, status: detectorPublic(), cpus: detectorCpus(), resting: detectorCameras(Date.now()).resting, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, areas: automations.areasNow().map((c) => {
    const a = db.automations.find((x) => x.id === c.automationId) || {};
    return { ...c, since: new Date(c.since).toISOString(), name: a.name || '', activity: a.activity || '', object: a.object || 'person' };
  }), devicesOn: automations.devicesOn().map((l) => ({ name: l.name, offAt: Number.isFinite(l.offAt) ? new Date(l.offAt).toISOString() : new Date().toISOString() })) });
});
route('PUT', '/api/detection', 'admin', async (req, res, { user }) => {
  const body = await readJson(req);
  if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Person detection must be on or off');
  if (!['cpu', 'gpu'].includes(body.processor)) throw new HttpError(400, 'AI processing must be CPU or GPU');
  const fps = Number(body.fps);
  if (!Number.isInteger(fps) || fps < 1 || fps > 10) throw new HttpError(400, 'Frames per second must be 1-10');
  const stream = body.stream === undefined ? db.detection.stream : body.stream;
  if (!['sub', 'main'].includes(stream)) throw new HttpError(400, 'Video for AI must be the sub-stream or the main stream');
  const model = body.model === undefined ? db.detection.model : body.model;
  if (!['standard', 'large'].includes(model)) throw new HttpError(400, 'AI model must be Standard or Large');
  if (body.processor === 'gpu' && db.detection.processor !== 'gpu' && !detectorPublic().gpuAvailable) {
    throw new HttpError(400, 'The detector reports no GPU. Deploy with DETECTOR_GPU=1 on a server with an NVIDIA GPU first.');
  }
  const old = { ...db.detection };
  db.detection = { enabled: body.enabled, processor: body.processor, fps, stream, model };
  store.save();
  const what = [];
  if (old.enabled !== body.enabled) what.push(body.enabled ? 'on' : 'off');
  if (old.processor !== body.processor) what.push(`AI on ${body.processor.toUpperCase()}`);
  if (old.fps !== fps) what.push(`${fps} frames per second`);
  if (old.stream !== stream) what.push(stream === 'main' ? 'main stream' : 'sub-stream');
  if (old.model !== model) what.push(`${model} model`);
  logActivity(req, user, 'Changed person detection', what.join(', ') || 'no changes');
  if (old.enabled && !body.enabled) automations.allOff('person detection turned off').catch(() => {});
  send(res, 200, { ...db.detection, status: detectorPublic() });
});

// --- automations (admins) ---
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function automationFields(body) {
  const cam = db.cameras.find((c) => c.id === body.cameraId);
  if (!cam) throw new HttpError(400, 'Choose a camera');
  const trigger = body.trigger === 'area' ? 'area' : 'person';
  // No device: the automation only records its detections.
  if (body.actions === undefined) body.actions = [];
  if (!Array.isArray(body.actions)) throw new HttpError(400, 'Choose the devices');
  if (body.actions.length > 10) throw new HttpError(400, 'At most 10 devices and scenes per automation');
  const seen = new Set();
  const actions = body.actions.map((x) => {
    // A Tap-to-Run scene of the app: runs once per detection.
    if (x && x.type === 'scene') {
      const sceneId = String(x.sceneId || ''); const homeId = String(x.homeId || '');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(sceneId) || !/^[A-Za-z0-9_-]{1,64}$/.test(homeId) || !['v1', 'v2'].includes(x.api)) throw new HttpError(400, 'Choose the scene');
      if (seen.has(`scene|${sceneId}`)) throw new HttpError(400, 'A scene is in the list twice');
      seen.add(`scene|${sceneId}`);
      return { type: 'scene', sceneId, homeId, api: x.api, sceneName: text(x.sceneName, 'Scene name', { max: 120, required: false }) || sceneId, ...(x.when === 'empty' ? { when: 'empty' } : {}) };
    }
    const deviceId = text(x && x.deviceId, 'Device', { max: 64 });
    if (!/^[A-Za-z0-9_-]+$/.test(deviceId)) throw new HttpError(400, 'Choose a device');
    const switchCode = String(x.switchCode || '');
    if (!/^[a-z0-9_]{1,40}$/.test(switchCode)) throw new HttpError(400, 'Choose the device\'s switch');
    if (!['on', 'off', 'offEmpty'].includes(x.action)) throw new HttpError(400, 'Each device must be set to On, Off or Off when empty');
    if (seen.has(`${deviceId}|${switchCode}`)) throw new HttpError(400, 'A device is in the list twice');
    seen.add(`${deviceId}|${switchCode}`);
    return { deviceId, deviceName: text(x.deviceName, 'Device name', { max: 120, required: false }) || deviceId, switchCode, action: x.action };
  });
  if (!HHMM.test(body.from || '') || !HHMM.test(body.to || '')) throw new HttpError(400, 'Hours must be like 19:00');
  // Days: 0 = Sunday ... 6 = Saturday; left out = every day.
  const days = body.days === undefined ? makeAutomations.ALL_DAYS : body.days;
  if (!Array.isArray(days) || !days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new HttpError(400, 'Choose at least one day');
  const offAfterSec = Number(body.offAfterSec);
  if (!Number.isInteger(offAfterSec) || (offAfterSec !== 0 && (offAfterSec < 10 || offAfterSec > 14400))) throw new HttpError(400, 'Switch off after must be 0 (never) or 10-14400 seconds');
  const minConfidence = Number(body.minConfidence);
  if (!(minConfidence >= 0.3 && minConfidence <= 0.95)) throw new HttpError(400, 'Minimum confidence must be 30-95%');
  const out = { cameraId: cam.id, trigger, actions, days: [...new Set(days)].sort(), from: body.from, to: body.to, offAfterSec, minConfidence: Math.round(minConfidence * 100) / 100, enabled: body.enabled !== false };
  if (trigger !== 'area' && actions.some((x) => x.action === 'offEmpty' || x.when === 'empty')) {
    throw new HttpError(400, '"When empty" needs an area rule: choose When: Something stays in an area');
  }
  if (trigger === 'area') {
    // The area: 3-20 points (0-1) of any shape.
    const n = (v) => Math.round(Number(v) * 10000) / 10000;
    const raw = body.zone && Array.isArray(body.zone.points) ? body.zone.points : [];
    const points = raw.map((p) => (Array.isArray(p) ? [n(p[0]), n(p[1])] : [NaN, NaN]));
    if (points.length < 3 || points.length > 20 || !points.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1) || makeAutomations.polyArea(points) < 0.0004) {
      throw new HttpError(400, 'Mark the area on the camera picture: at least 3 points');
    }
    if (!Object.keys(makeAutomations.OBJECTS).includes(body.object)) throw new HttpError(400, 'Choose a person, a vehicle, a car, a motorcycle or a cat');
    const motion = body.motion === 'move' ? 'move' : 'stay';
    const activity = text(body.activity, 'Activity name', { max: 30 });
    const stayAfterSec = motion === 'move' ? 0 : Number(body.stayAfterSec);
    if (motion === 'stay' && (!Number.isInteger(stayAfterSec) || stayAfterSec < 1 || stayAfterSec > 3600)) throw new HttpError(400, 'Stays for must be 1-3600 seconds');
    const endAfterSec = body.endAfterSec === undefined ? 120 : Number(body.endAfterSec);
    if (!Number.isInteger(endAfterSec) || endAfterSec < 1 || endAfterSec > 3600) throw new HttpError(400, 'Ends after must be 1-3600 seconds');
    // Alarm notification to the phones: person rules only.
    Object.assign(out, { object: body.object, motion, activity, zone: { points }, stayAfterSec, endAfterSec, alarm: body.object === 'person' && body.alarm === true });
  }
  // Rules have no name field: the name in logs and detections is made from the rule.
  out.name = `${trigger === 'area' ? out.activity : 'Person'} (${cam.name})`.slice(0, 80);
  return out;
}
const automationPublic = (a) => {
  const check = a.trigger === 'area' ? automations.areaCheck(a.id) : null;
  return { ...a, camera: (db.cameras.find((c) => c.id === a.cameraId) || {}).name || '(deleted camera)', ...(check ? { check: { ...check, at: new Date(check.at).toISOString(), ...(check.emptySince ? { emptySince: new Date(check.emptySince).toISOString() } : {}) } } : {}) };
};
const actionsText = (a) => (Array.isArray(a.actions) ? a.actions : []).map((x) => (x.type === 'scene' ? `scene ${x.sceneName}${x.when === 'empty' ? ' when empty' : ''}` : `${x.deviceName} ${x.action === 'offEmpty' ? 'off when empty' : x.action}`)).join(', ') || 'no device';
const automationText = (a) => `${a.name}: ${automationPublic(a).camera}${a.trigger === 'area' ? `, ${a.activity}: a ${a.object} ${a.motion === 'move' ? 'moving in the area' : `in the area for ${makeAutomations.duration(a.stayAfterSec)}`}, ends after ${makeAutomations.duration(a.endAfterSec || 120)}${a.alarm ? ', alarm notification' : ''}` : ''} -> ${actionsText(a)}, ${makeAutomations.scheduleText(a)}, ${a.offAfterSec === 0 ? 'never off' : `off after ${makeAutomations.duration(a.offAfterSec)}`}${a.enabled ? '' : ' (off)'}`;
route('GET', '/api/automations', 'admin', async (req, res) => send(res, 200, db.automations.map(automationPublic)));
route('POST', '/api/automations', 'admin', async (req, res, { user }) => {
  if (db.automations.length >= 100) throw new HttpError(409, 'At most 100 automations');
  const body = await readJson(req);
  const a = { id: newId(), ...automationFields(body) };
  // A copy goes right below the rule it was copied from; a new rule at the end.
  const after = body.afterId ? db.automations.findIndex((x) => x.id === body.afterId) : -1;
  if (after >= 0) db.automations.splice(after + 1, 0, a); else db.automations.push(a);
  store.save();
  logActivity(req, user, 'Added automation', automationText(a));
  send(res, 201, automationPublic(a));
});
// The order of the rules: they run top to bottom for each detection.
route('POST', '/api/automations/order', 'admin', async (req, res, { user }) => {
  const ids = (await readJson(req)).ids;
  if (!Array.isArray(ids) || ids.length !== db.automations.length || new Set(ids).size !== ids.length) throw new HttpError(409, 'The rules changed: reload the page');
  const byId = new Map(db.automations.map((a) => [a.id, a]));
  if (!ids.every((id) => byId.has(id))) throw new HttpError(409, 'The rules changed: reload the page');
  db.automations = ids.map((id) => byId.get(id));
  store.save();
  logActivity(req, user, 'Reordered automations', db.automations.map((a) => a.name).join(', '));
  send(res, 200, db.automations.map(automationPublic));
});
// The Enabled tick in the rules table.
route('POST', '/api/automations/:id/enabled', 'admin', async (req, res, { user, params }) => {
  const a = db.automations.find((x) => x.id === params.id);
  if (!a) throw new HttpError(404, 'Automation not found');
  a.enabled = (await readJson(req)).enabled === true;
  store.save();
  logActivity(req, user, a.enabled ? 'Enabled automation' : 'Disabled automation', a.name);
  send(res, 200, automationPublic(a));
});
route('PUT', '/api/automations/:id', 'admin', async (req, res, { user, params }) => {
  const i = db.automations.findIndex((x) => x.id === params.id);
  if (i < 0) throw new HttpError(404, 'Automation not found');
  const a = { id: params.id, ...automationFields(await readJson(req)) }; // replaces every field
  db.automations[i] = a;
  store.save();
  logActivity(req, user, 'Edited automation', automationText(a));
  send(res, 200, automationPublic(a));
});
route('DELETE', '/api/automations/:id', 'admin', async (req, res, { user, params }) => {
  const a = db.automations.find((x) => x.id === params.id);
  if (!a) throw new HttpError(404, 'Automation not found');
  db.automations = db.automations.filter((x) => x !== a);
  store.save();
  logActivity(req, user, 'Deleted automation', a.name);
  send(res, 200, { ok: true });
});

// --- detections (admins) ---
route('GET', '/api/detections', 'admin', async (req, res, { query }) => {
  send(res, 200, detections.recent(Math.min(500, Math.max(1, Number(query.get('limit')) || 100))));
});
route('GET', '/api/detections/:id/snapshot', 'admin', async (req, res, { params }) => {
  const jpg = detections.snapshot(params.id);
  if (!jpg) throw new HttpError(404, 'No snapshot');
  res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
  res.end(jpg);
});
route('DELETE', '/api/detections', 'admin', async (req, res, { user }) => {
  const n = detections.recent(500).length;
  detections.clear();
  logActivity(req, user, 'Cleared detections', `${n} removed`);
  send(res, 200, { ok: true });
});

// --- the detector container (internal; DETECTOR_TOKEN only) ---
function detectorAuth(req) {
  const want = process.env.DETECTOR_TOKEN || '';
  // The detector calls the app directly; a request through the reverse proxy
  // (it adds X-Forwarded-*) comes from outside and is refused.
  const viaProxy = req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto'] || req.headers['x-real-ip'] || req.headers.forwarded;
  if (want.length < 16 || viaProxy) throw new HttpError(404, 'Not found');
  const got = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const a = crypto.createHash('sha256').update(got).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  if (!crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'Wrong detector token');
}
// CPU and GPU use the detector reports: numbers only, else left out.
function detectorUsage(body) {
  const num = (v, max) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 10) / 10 : undefined);
  const u = { cpuPercent: num(body.cpuPercent, 100000), cpuLimit: num(body.cpuLimit, 1024), cpuCount: num(body.cpuCount, 1024), gpuPercent: num(body.gpuPercent, 100), gpuMemUsed: num(body.gpuMemUsed, 1e7), gpuMemTotal: num(body.gpuMemTotal, 1e7), aiGpuPercent: num(body.aiGpuPercent, 100), aiGpuMem: num(body.aiGpuMem, 1e7), gpuDecPercent: num(body.gpuDecPercent, 100) };
  return Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined));
}
// The cameras the detector watches: those with an enabled rule inside its days and
// hours (from 1 minute before, so the stream is up when the hours start). resting:
// cameras whose enabled rules are all outside their days and hours now.
function detectorCameras(now) {
  const cams = new Map();
  const resting = new Set();
  if (db.detection.enabled) {
    for (const a of db.automations) {
      const c = db.cameras.find((x) => x.id === a.cameraId);
      if (!a.enabled || !c || !c.enabled) continue;
      if (!makeAutomations.inSchedule(a, new Date(now)) && !makeAutomations.inSchedule(a, new Date(now + 60_000))) { resting.add(c.id); continue; }
      let cur = cams.get(c.id);
      if (cur) cur.minConfidence = Math.min(cur.minConfidence, a.minConfidence);
      else cams.set(c.id, (cur = { cameraId: c.id, name: c.name, path: mtx.pathName(c.id, c.subUrl && db.detection.stream !== 'main' ? 'sub' : 'main'), minConfidence: a.minConfidence, zones: [], areas: false, vehicles: false, rotation: c.rotation || 0, mirror: !!c.mirror }));
      if (a.trigger === 'area' && a.zone) {
        cur.zones.push(makeAutomations.zonePoints(a.zone)); // drawn on the pictures
        cur.areas = true; // report often, still persons too
        if (a.object && a.object !== 'person') cur.vehicles = true; // look for vehicles and cats, still ones too
      }
    }
  }
  for (const id of cams.keys()) resting.delete(id);
  return { cams, resting: [...resting].map((id) => db.cameras.find((c) => c.id === id).name) };
}
// The detector polls this every few seconds and reports what it uses.
route('POST', '/api/internal/detector/config', 'public', async (req, res) => {
  detectorAuth(req);
  const body = await readJson(req);
  // Shortened, never refused: a refused report would hide the newest status
  // (e.g. a long CUDA error message).
  const clip = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  detectorStatus = {
    at: Date.now(),
    device: clip(body.device, 120),
    processor: ['cpu', 'gpu'].includes(body.processor) ? body.processor : '',
    model: ['standard', 'large'].includes(body.model) ? body.model : '',
    gpuAvailable: body.gpuAvailable === true,
    gpuName: clip(body.gpuName, 120),
    gpuError: clip(body.gpuError, 600),
    cameras: body.cameras && typeof body.cameras === 'object' ? body.cameras : {},
    usage: detectorUsage(body),
  };
  const { cams } = detectorCameras(Date.now());
  send(res, 200, { enabled: db.detection.enabled, processor: db.detection.processor, model: db.detection.model, fps: db.detection.fps, cameras: [...cams.values()] });
});
route('POST', '/api/internal/detector/events', 'public', async (req, res) => {
  detectorAuth(req);
  let body;
  try { body = JSON.parse((await readBody(req, 3 * 1024 * 1024)).toString('utf8')); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'Invalid JSON body'); }
  const confidence = Number(body && body.confidence);
  // confidence: the best moving person; 0 when the event has only vehicles.
  if (!body || typeof body.cameraId !== 'string' || !(confidence >= 0 && confidence <= 1)) throw new HttpError(400, 'cameraId and confidence are required');
  const jpeg = typeof body.jpeg === 'string' ? Buffer.from(body.jpeg, 'base64') : null;
  if (jpeg && (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)) throw new HttpError(400, 'The snapshot must be a JPEG');
  // Every person and vehicle in the picture: [x1, y1, x2, y2, score, n], 0-1
  // (n: 1/0 moving for persons, the COCO class for vehicles).
  const boxes = (list) => (Array.isArray(list) ? list.slice(0, 50) : [])
    .filter((p) => Array.isArray(p) && p.length >= 6 && p.slice(0, 6).every((v) => typeof v === 'number' && Number.isFinite(v)));
  const persons = boxes(body.persons).map((p) => [...p.slice(0, 5), p[5] ? 1 : 0]);
  // Vehicles: [x1, y1, x2, y2, score, class, moving] (moving: 0 from a detector before 1.4).
  const vehicles = boxes(body.vehicles).map((p) => [...p.slice(0, 6), p[6] ? 1 : 0]);
  send(res, 200, await automations.handleEvent({ cameraId: body.cameraId, confidence, jpeg, persons, vehicles }));
});
detections.load();
setInterval(() => automations.tick().catch((e) => console.error('[automations]', e.message)), 2000).unref();

// ---------- static files ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.apk': 'application/vnd.android.package-archive' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !MIME[path.extname(file)]) return send(res, 404, 'Not found');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)],
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'",
    });
    res.end(data);
  });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      if (HTTPS_DOMAIN && !(TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https')) {
        res.writeHead(308, { location: `https://${HTTPS_DOMAIN}${url.pathname}${url.search}`, 'cache-control': 'no-store' });
        return res.end();
      }
      return serveStatic(req, res, url.pathname);
    }
    // A custom header cannot be sent cross-site without a CORS preflight, which
    // this server never approves - that is the CSRF guard for cookie auth.
    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'camwall') throw new HttpError(403, 'Forbidden');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      let user = null;
      if (r.access !== 'public') {
        user = currentUser(req);
        if (!user) throw new HttpError(401, 'Please sign in');
        // An account that must choose a new password can do only that.
        if (user.mustChangePassword && !PENDING_OK.has(`${r.method} ${r.pattern}`)) throw new HttpError(403, 'Password change required');
        if (r.access === 'admin' && user.role !== 'admin') throw new HttpError(403, 'Admins only');
        if (r.access === 'operator' && user.role === 'viewer') throw new HttpError(403, 'Viewers cannot change cameras');
      }
      return await r.handler(req, res, { user, params, query: url.searchParams });
    }
    throw new HttpError(404, 'Not found');
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) send(res, e instanceof HttpError ? e.status : 500, { error: e instanceof HttpError ? e.message : 'Internal error' });
    else res.end();
  }
});

store.load();
if (relabelRecorders()) store.save();
// Recorders take their cameras from the portal: at start, then every 15
// minutes (catches recorders that were offline during a change).
setTimeout(() => camSync.schedule(null, 'portal'), 5000);
setInterval(() => camSync.schedule(null, 'portal'), 15 * 60 * 1000).unref();
activity.load();
// The first admin's random password is also kept in DATA_DIR/initial-admin-password
// (mode 600), so scripts/remote-deploy.sh can show it on every deploy until it is
// changed. The file goes as soon as that account has another password.
const INITIAL_PW_FILE = path.join(store.DATA_DIR, 'initial-admin-password');
function forgetInitialPassword() {
  let text;
  try { text = fs.readFileSync(INITIAL_PW_FILE, 'utf8'); } catch { return; }
  const name = (/^username: (.*)$/m.exec(text) || [])[1];
  const pw = (/^password: (.*)$/m.exec(text) || [])[1];
  const u = db.users.find((x) => x.username === name);
  if (u && pw && verifyPassword(pw, u.pass)) return;
  try { fs.unlinkSync(INITIAL_PW_FILE); } catch { /* already gone */ }
}
// Upgrade, once: an account whose password is still its username must choose
// a new one at its next sign-in. Accounts with a real password are left alone.
if (!db.meta.flaggedUsernamePasswords) {
  for (const u of db.users) if (verifyPassword(u.username, u.pass)) u.mustChangePassword = true;
  db.meta.flaggedUsernamePasswords = true;
  store.save();
}
if (db.users.length === 0) {
  const username = (process.env.ADMIN_USER || 'admin').toLowerCase();
  const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  // The first admin's password is in .env or the log, so it must be replaced at first sign-in.
  db.users.push({ id: newId(), username, role: 'admin', pass: hashPassword(pw), groupIds: [], mustChangePassword: true });
  store.save();
  if (!process.env.ADMIN_PASSWORD) fs.writeFileSync(INITIAL_PW_FILE, `username: ${username}\npassword: ${pw}\n`, { mode: 0o600 });
  console.log(`\n  First run: created admin account\n    username: ${username}\n    password: ${process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : pw}\n`);
}
forgetInitialPassword();
mtx.sync();
setInterval(() => mtx.sync(), 15000).unref();
server.listen(PORT, () => console.log(`Gundil NVR listening on http://localhost:${PORT}`));

// Recorders take the portal's recorder program by themselves (Settings).
const recorderUpdates = makeAutoUpdate({
  recordersList: () => db.recorders,
  enabled: () => db.settings.autoUpdateRecorders !== false,
  pkg: () => recorderPackage.get(),
  info: (r) => recorders.getJson(r, '/api/info'),
  push: (r, p) => recorders.pushUpdate(r, p),
  log: (r, detail, ok) => logActivity(null, 'automatic', ok ? 'Updated recorder software' : 'Recorder update failed', detail),
});
recorderUpdates.start();
