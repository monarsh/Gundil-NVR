'use strict';
// Keeps MediaMTX's path list in step with the camera list, through its control API.
// MediaMTX does the media work: it pulls RTSP and repackages the same encoded
// video/audio into WebRTC (RTP passthrough) - nothing is decoded or re-encoded.
const { db } = require('./store');

const API = (process.env.MTX_API || 'http://127.0.0.1:9997').replace(/\/$/, '');
const WHEP = (process.env.MTX_WHEP || 'http://127.0.0.1:8889').replace(/\/$/, '');
const OURS = /^c[0-9a-f]{12}s?$/; // path names this app owns

const pathName = (camId, stream) => 'c' + camId + (stream === 'sub' ? 's' : '');

async function api(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`mediamtx ${method} ${p} -> ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function listAll(p) {
  const items = [];
  for (let page = 0; ; page++) {
    const r = await api('GET', `${p}?itemsPerPage=100&page=${page}`);
    items.push(...(r.items || []));
    if (page + 1 >= (r.pageCount || 1)) return items;
  }
}

function desiredPaths() {
  const s = db.settings;
  const want = new Map();
  for (const c of db.cameras) {
    if (!c.enabled) continue;
    const conf = (source) => ({ source, sourceOnDemand: !!s.onDemand, rtspTransport: s.rtspTransport });
    want.set(pathName(c.id, 'main'), conf(c.url));
    if (c.subUrl) want.set(pathName(c.id, 'sub'), conf(c.subUrl));
  }
  return want;
}

let healthy = false;
let lastError = '';

async function syncOnce() {
  const want = desiredPaths();
  const have = new Map((await listAll('/v3/config/paths/list')).map((p) => [p.name, p]));
  for (const [name, conf] of want) {
    const cur = have.get(name);
    if (!cur) await api('POST', '/v3/config/paths/add/' + name, conf);
    else if (Object.keys(conf).some((k) => cur[k] !== conf[k])) await api('PATCH', '/v3/config/paths/patch/' + name, conf);
  }
  for (const name of have.keys()) {
    if (OURS.test(name) && !want.has(name)) await api('DELETE', '/v3/config/paths/delete/' + name);
  }
}

// Serialised so overlapping edits can't interleave. Also runs on a timer because
// paths added through the API are lost when MediaMTX restarts.
let chain = Promise.resolve();
function sync() {
  chain = chain.then(async () => {
    try {
      await syncOnce();
      if (!healthy) console.log('[mediamtx] in sync');
      healthy = true;
      lastError = '';
    } catch (e) {
      if (healthy || lastError !== e.message) console.error('[mediamtx] sync failed:', e.message);
      healthy = false;
      lastError = e.message;
    }
  });
  return chain;
}

async function pathStates() {
  return new Map((await listAll('/v3/paths/list')).map((p) => [p.name, p]));
}

// Forward a WHEP offer. Only signalling passes through this app; media flows
// directly between the browser and MediaMTX.
async function whepOffer(camId, stream, sdp) {
  const r = await fetch(`${WHEP}/${pathName(camId, stream)}/whep`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: sdp,
    signal: AbortSignal.timeout(20000),
  });
  const session = (r.headers.get('location') || '').split('/').pop() || '';
  return { status: r.status, body: await r.text(), session };
}

async function whepClose(camId, stream, session) {
  await fetch(`${WHEP}/${pathName(camId, stream)}/whep/${session}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

module.exports = { sync, pathStates, pathName, whepOffer, whepClose, isHealthy: () => healthy };
