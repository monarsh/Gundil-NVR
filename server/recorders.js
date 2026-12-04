'use strict';
// Talking to Gundil Recorders at remote sites. The portal server calls them
// with each recorder's read-only access key; browsers never see the key and
// never talk to a recorder directly, so the portal's own sign-in and
// permissions decide who may list or play recordings.
const http = require('http');
const https = require('https');

const DEFAULT_PORT = 8090;
// A recorder's camera folder (its camera name, made safe) and a recording
// file in it: "<camera name>_YYYYMMDD-HHMMSS.mp4" (older: "YYYYMMDD-HHMMSS.mp4").
const CAM_RE = /^(?!\.)[^/\\\x00]{1,80}$/;
const FILE_RE = /^(?:[^/\\\x00]+_)?\d{8}-\d{6}\.mp4$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class RecorderError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// "192.168.1.20", "10.0.0.5:8091", "recorder.example.com" or a full
// http(s):// URL -> "http://192.168.1.20:8090" etc.
function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new RecorderError(400, 'Address is required');
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  let u;
  try { u = new URL(s); } catch { throw new RecorderError(400, 'Address is not valid'); }
  if (u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash) {
    throw new RecorderError(400, 'Give only the address and port, for example 192.168.1.20:8090');
  }
  if (!u.port) u.port = String(DEFAULT_PORT);
  return `${u.protocol}//${u.host}`;
}

function request(rec, path, { method = 'GET', headers = {}, timeout = 8000, body } = {}) {
  const u = new URL(path, rec.url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method,
      headers: { Authorization: `Bearer ${rec.key}`, ...headers },
      rejectUnauthorized: !rec.insecureTls,
      timeout,
    }, resolve);
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (e) => reject(new RecorderError(502, `Recorder "${rec.name}" is not reachable (${e.code || e.message})`)));
    req.end(body);
  });
}

function readAll(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => { size += c.length; if (size > 5 * 1024 * 1024) res.destroy(new Error('too large')); else chunks.push(c); });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

function upstreamError(rec, res, data) {
  if (res.statusCode === 401) return new RecorderError(502, `Recorder "${rec.name}" rejected the access key. Create a new key on the recorder and update it here.`);
  if (res.statusCode === 404) return new RecorderError(404, data.error || 'Not found on the recorder');
  return new RecorderError(502, `Recorder "${rec.name}": ${data.error || 'error ' + res.statusCode}`);
}

async function getJson(rec, path) {
  const res = await request(rec, path);
  const text = await readAll(res);
  let data = {};
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.statusCode !== 200) throw upstreamError(rec, res, data);
  return data;
}

// Delete all recordings of a recorder, or of one camera folder. Needs a key
// with "Allow managing recordings".
async function deleteRecordings(rec, cam) {
  const res = await request(rec, `/api/recordings${cam ? `?camera=${encodeURIComponent(cam)}` : ''}`, { method: 'DELETE', timeout: 120000 });
  const text = await readAll(res);
  let data = {};
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.statusCode === 403) throw new RecorderError(403, data.error || 'This recorder\'s access key may not delete recordings');
  if (res.statusCode !== 200) throw upstreamError(rec, res, data);
  return data;
}

// Change the recorder's maximum number of files per camera (0 = no limit).
async function setFileLimit(rec, maxFilesPerCamera) {
  const body = JSON.stringify({ max_files_per_camera: maxFilesPerCamera });
  const res = await request(rec, '/api/storage/limits', {
    method: 'PUT', body, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
  const text = await readAll(res);
  let data = {};
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.statusCode === 403 || res.statusCode === 400) throw new RecorderError(res.statusCode, data.error || 'Not allowed');
  if (res.statusCode !== 200) throw upstreamError(rec, res, data);
  return data;
}

// A JSON call that changes something on the recorder; its refusals (400,
// 403, 404, 409) are passed on with the recorder's own message.
async function callJson(rec, method, path, payload) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const headers = body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
  const res = await request(rec, path, { method, body, headers, timeout: 30000 });
  const text = await readAll(res);
  let data = {};
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.statusCode === 403 && data.error === 'Not allowed with this kind of access') {
    throw new RecorderError(409, `Recorder "${rec.name}" runs a version that cannot do this from the portal. Update it first (Update on its row).`);
  }
  if ([400, 403, 404, 409].includes(res.statusCode) && data.error) throw new RecorderError(res.statusCode, data.error);
  if (res.statusCode < 200 || res.statusCode > 299) throw upstreamError(rec, res, data);
  return data;
}

// Change the recorder's own site name (its sign-in and Storage pages).
async function setSiteName(rec, siteName) {
  const body = JSON.stringify({ site_name: siteName });
  const res = await request(rec, '/api/site-name', {
    method: 'PUT', body, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
  const text = await readAll(res);
  let data = {};
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.statusCode === 404) throw new RecorderError(409, `Recorder "${rec.name}" runs a version that cannot change its site name from the portal. Update it first (Update on its row).`);
  if (res.statusCode === 403 || res.statusCode === 400) throw new RecorderError(res.statusCode, data.error || 'Not allowed');
  if (res.statusCode !== 200) throw upstreamError(rec, res, data);
  return data;
}

// Install a new recorder program (portal-pushed software update). The
// recorder checks the package, answers, then restarts into it. Needs a key
// with "Allow software updates".
async function pushUpdate(rec, pkg) {
  const res = await request(rec, '/api/update', {
    method: 'PUT', body: pkg.tgz, timeout: 180000,
    headers: { 'Content-Type': 'application/gzip', 'Content-Length': pkg.tgz.length, 'X-Sprec-Build': pkg.build },
  });
  const text = await readAll(res);
  let data = {};
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.statusCode === 404) throw new RecorderError(409, `Recorder "${rec.name}" runs a version that cannot be updated from the portal. Update it once with recorder/deploy.sh; later updates can come from here.`);
  if ([400, 403, 409, 413].includes(res.statusCode)) throw new RecorderError(res.statusCode === 413 ? 400 : res.statusCode, data.error || 'The recorder refused the update');
  if (res.statusCode !== 200 && res.statusCode !== 202) throw upstreamError(rec, res, data);
  return data;
}

// Stream a recording to the browser, passing Range through so the player can
// seek. The upstream request is dropped if the browser goes away.
async function pipeVideo(rec, cam, file, req, res, download) {
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  const up = await request(rec, `/api/recordings/${encodeURIComponent(cam)}/${encodeURIComponent(file)}${download ? '?download=1' : ''}`, { headers, timeout: 20000 });
  if (up.statusCode !== 200 && up.statusCode !== 206) {
    const text = await readAll(up);
    let data = {};
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    throw upstreamError(rec, up, data);
  }
  const out = { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'accept-ranges': 'bytes' };
  for (const k of ['content-length', 'content-range', 'content-disposition']) if (up.headers[k]) out[k] = up.headers[k];
  res.writeHead(up.statusCode, out);
  up.pipe(res);
  res.on('close', () => up.destroy());
}

module.exports = { normalizeUrl, getJson, callJson, pipeVideo, deleteRecordings, setFileLimit, setSiteName, pushUpdate, RecorderError, CAM_RE, FILE_RE, DATE_RE, DEFAULT_PORT };
