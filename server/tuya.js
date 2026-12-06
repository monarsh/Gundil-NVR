'use strict';
// Tuya Cloud API client (Tuya IoT Platform, the cloud behind the Smart Life
// and Tuya Smart apps). No npm dependencies: Node's crypto and fetch.
//
// The admin makes a cloud project on iot.tuya.com, links the Smart Life app
// account to it, and enters the project's Access ID and Access Secret, its
// data centre, and (optional) the app account's UID in Settings.
//
// Signing (Tuya's "new signature" scheme, HMAC-SHA256, upper-case hex):
//   token call:    sign = HMAC(secret, clientId + t + nonce + stringToSign)
//   other calls:   sign = HMAC(secret, clientId + accessToken + t + nonce + stringToSign)
//   stringToSign = METHOD + "\n" + SHA256(body) + "\n" + "" + "\n" + pathWithSortedQuery
const crypto = require('crypto');

const REGIONS = {
  eu: { label: 'Central Europe', host: 'https://openapi.tuyaeu.com' },
  'eu-w': { label: 'Western Europe', host: 'https://openapi-weaz.tuyaeu.com' },
  us: { label: 'Western America', host: 'https://openapi.tuyaus.com' },
  'us-e': { label: 'Eastern America', host: 'https://openapi-ueaz.tuyaus.com' },
  cn: { label: 'China', host: 'https://openapi.tuyacn.com' },
  in: { label: 'India', host: 'https://openapi.tuyain.com' },
  sg: { label: 'Singapore', host: 'https://openapi-sg.iotbing.com' },
};
const TIMEOUT_MS = 8000;

class TuyaError extends Error {}

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

// "/v1.0/x?b=2&a=1" -> "/v1.0/x?a=1&b=2" (Tuya signs the query sorted by key).
function canonicalUrl(pathWithQuery) {
  const [p, q] = pathWithQuery.split('?');
  if (!q) return p;
  const pairs = q.split('&').filter(Boolean).map((kv) => kv.split('='));
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return p + '?' + pairs.map((kv) => kv.join('=')).join('&');
}

// signedHeaders: [[key, value], ...] listed in the Signature-Headers header
// (this client sends none; Tuya's documented examples use two).
function stringToSign(method, pathWithQuery, body, signedHeaders = []) {
  const headerBlock = signedHeaders.map(([k, v]) => `${k}:${v}\n`).join('');
  return method.toUpperCase() + '\n' + sha256hex(body || '') + '\n' + headerBlock + '\n' + canonicalUrl(pathWithQuery);
}

function sign({ clientId, secret, accessToken = '', t, nonce = '', method, pathWithQuery, body = '', signedHeaders = [] }) {
  const str = clientId + accessToken + t + nonce + stringToSign(method, pathWithQuery, body, signedHeaders);
  return crypto.createHmac('sha256', secret).update(str).digest('hex').toUpperCase();
}

function baseUrl(region) {
  if (process.env.TUYA_BASE) return process.env.TUYA_BASE.replace(/\/$/, ''); // tests only
  const r = REGIONS[region];
  if (!r) throw new TuyaError('Choose the data centre of your Tuya project');
  return r.host;
}

// One client per set of credentials; the access token is cached and renewed.
function createClient(conf) {
  let token = null; // { value, exp }

  async function raw(method, pathWithQuery, bodyObj, withToken) {
    const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
    const t = String(Date.now());
    const nonce = crypto.randomBytes(8).toString('hex');
    const accessToken = withToken ? token.value : '';
    const headers = {
      client_id: conf.accessId,
      t,
      nonce,
      sign_method: 'HMAC-SHA256',
      sign: sign({ clientId: conf.accessId, secret: conf.accessSecret, accessToken, t, nonce, method, pathWithQuery, body }),
    };
    if (withToken) headers.access_token = accessToken;
    if (body) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(baseUrl(conf.region) + pathWithQuery, { method, headers, body: body || undefined, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new TuyaError(`Cannot reach the Tuya cloud (${e.name === 'TimeoutError' ? 'no answer in 8 seconds' : e.message})`);
    }
    let data;
    try { data = await res.json(); } catch { throw new TuyaError(`The Tuya cloud sent an unreadable answer (HTTP ${res.status})`); }
    if (!data || data.success !== true) {
      const code = data && data.code;
      const msg = (data && data.msg) || `HTTP ${res.status}`;
      const err = new TuyaError(`Tuya refused the request: ${msg}${code ? ` (code ${code})` : ''}`);
      err.code = code;
      throw err;
    }
    return data.result;
  }

  async function ensureToken() {
    if (token && token.exp > Date.now() + 60000) return;
    if (!conf.accessId || !conf.accessSecret) throw new TuyaError('Enter the Access ID and Access Secret of your Tuya project');
    const r = await raw('GET', '/v1.0/token?grant_type=1', undefined, false);
    token = { value: r.access_token, exp: Date.now() + (Number(r.expire_time) || 3600) * 1000 };
  }

  async function call(method, pathWithQuery, bodyObj) {
    await ensureToken();
    try {
      return await raw(method, pathWithQuery, bodyObj, true);
    } catch (e) {
      // 1010 = token invalid, 1011 = token expired: get a new one and try once more.
      if (e.code === 1010 || e.code === 1011) {
        token = null;
        await ensureToken();
        return raw(method, pathWithQuery, bodyObj, true);
      }
      throw e;
    }
  }

  // Boolean data points whose code starts with "switch": the on/off switches.
  const switchCodes = (status) => (Array.isArray(status) ? status : [])
    .filter((s) => s && typeof s.code === 'string' && /^switch/.test(s.code) && typeof s.value === 'boolean')
    .map((s) => s.code);

  const deviceHomes = new Set(); // home ids seen in the device list (owner_id / home_id)

  async function devices() {
    let list;
    if (conf.uid) {
      list = await call('GET', `/v1.0/users/${encodeURIComponent(conf.uid)}/devices`);
    } else {
      list = [];
      let lastId = '';
      for (let page = 0; page < 10; page++) {
        const r = await call('GET', `/v2.0/cloud/thing/device?page_size=20${lastId ? `&last_id=${encodeURIComponent(lastId)}` : ''}`);
        const items = Array.isArray(r) ? r : (r && (r.list || r.devices)) || [];
        list.push(...items);
        if (items.length < 20) break;
        lastId = items[items.length - 1].id;
      }
    }
    const out = [];
    for (const d of (list || []).slice(0, 200)) {
      const home = d.owner_id || d.home_id || d.ownerId || d.homeId;
      if (home) deviceHomes.add(String(home));
      let status = d.status;
      if (!Array.isArray(status)) {
        try { status = await call('GET', `/v1.0/iot-03/devices/${encodeURIComponent(d.id)}/status`); } catch { status = []; }
      }
      const codes = switchCodes(status);
      out.push({
        id: String(d.id),
        // The name set in the app (customName / name), not the product name.
        name: String(d.customName || d.custom_name || d.name || d.id),
        online: d.online !== false && d.isOnline !== false,
        category: String(d.category || ''),
        switchCodes: codes,
        switches: codes.length > 1 ? await switchNames(d.id, codes) : codes.map((code) => ({ code, name: '' })),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // Names of the switches of a multi-switch device: the names set in the app
  // (multiple-names), else the product model's names ("Switch 1"), else the code.
  async function switchNames(id, codes) {
    const names = {};
    try {
      const r = await call('GET', `/v1.0/devices/${encodeURIComponent(id)}/multiple-names`);
      for (const x of Array.isArray(r) ? r : []) {
        const ident = String((x && x.identifier) || ''); const name = String((x && x.name) || '').trim();
        if (!ident || !name) continue;
        const code = codes.find((c) => c === ident || c === `switch_${ident}` || c.endsWith(`_${ident}`));
        if (code) names[code] = name;
      }
    } catch { /* not a multi-outlet device for Tuya, or no permission */ }
    if (codes.some((c) => !names[c])) {
      try {
        const r = await call('GET', `/v1.0/iot-03/devices/${encodeURIComponent(id)}/functions`);
        for (const f of (r && r.functions) || []) {
          if (f && codes.includes(f.code) && !names[f.code] && typeof f.name === 'string' && f.name.trim()) names[f.code] = f.name.trim();
        }
      } catch { /* the code is shown */ }
    }
    return codes.map((code) => ({ code, name: (names[code] || code).slice(0, 60) }));
  }

  async function setSwitch(deviceId, code, value) {
    await call('POST', `/v1.0/iot-03/devices/${encodeURIComponent(deviceId)}/commands`, { commands: [{ code, value: !!value }] });
  }

  // ---------- Tap-to-Run scenes ----------
  // The homes of the project: by the app account (uid), else the project's
  // spaces (a home is a space), else the homes named in the device list.
  async function homes() {
    const found = new Map(); // id -> name
    const errors = [];
    const ids = (r) => (Array.isArray(r) ? r : (r && (r.data || r.list)) || []);
    if (conf.uid) {
      try {
        for (const x of ids(await call('GET', `/v1.0/users/${encodeURIComponent(conf.uid)}/homes`))) {
          if (x && (x.home_id || x.id)) found.set(String(x.home_id || x.id), String(x.name || ''));
        }
      } catch (e) { errors.push(e); }
    }
    if (!found.size) {
      try {
        for (const x of ids(await call('GET', '/v2.0/cloud/space/child'))) {
          const id = x && typeof x === 'object' ? x.id || x.space_id : x;
          if (id) found.set(String(id), String((x && x.name) || ''));
        }
      } catch (e) { errors.push(e); }
    }
    if (!found.size) {
      if (!deviceHomes.size) { try { await devices(); } catch (e) { errors.push(e); } }
      for (const id of deviceHomes) found.set(id, '');
    }
    return { homes: [...found].map(([id, name]) => ({ id, name })), errors };
  }

  // [{ id, name, homeId, homeName, api: 'v2' | 'v1', enabled }]
  async function scenes() {
    const { homes: list, errors } = await homes();
    const out = [];
    for (const home of list.slice(0, 10)) {
      try { // current API: scene rules of a space
        const r = await call('GET', `/v2.0/cloud/scene/rule?page_size=100&space_id=${encodeURIComponent(home.id)}&type=scene`);
        for (const x of (r && r.list) || (Array.isArray(r) ? r : [])) {
          if (x && x.id && (!x.type || x.type === 'scene')) out.push({ id: String(x.id), name: String(x.name || x.id), homeId: home.id, homeName: home.name, api: 'v2', enabled: x.status !== 'disable' });
        }
        continue;
      } catch (e) { errors.push(e); }
      try { // older API: scenes of a home
        const r = await call('GET', `/v1.1/homes/${encodeURIComponent(home.id)}/scenes`);
        for (const x of Array.isArray(r) ? r : []) {
          if (x && x.scene_id) out.push({ id: String(x.scene_id), name: String(x.name || x.scene_id), homeId: home.id, homeName: home.name, api: 'v1', enabled: x.enabled !== false });
        }
      } catch (e) { errors.push(e); }
    }
    if (!out.length && errors.length) {
      throw new TuyaError(`${errors[0].message}. In the Tuya project, open Service API and check that "Smart Home Scene Linkage" (and the space or home services) are added.`);
    }
    if (!list.length) throw new TuyaError('No home found in the Tuya project. Link the app account (Devices → Link App Account), or enter its UID.');
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function runScene({ api, homeId, sceneId }) {
    if (api === 'v1') {
      await call('POST', `/v1.0/homes/${encodeURIComponent(homeId)}/scenes/${encodeURIComponent(sceneId)}/trigger`);
      return;
    }
    const r = await call('POST', `/v2.0/cloud/scene/rule/${encodeURIComponent(sceneId)}/actions/trigger`);
    if (r === false) throw new TuyaError('Tuya did not run the scene (is it turned off in the app?)');
  }

  return { devices, setSwitch, scenes, runScene, test: ensureToken };
}

module.exports = { REGIONS, TuyaError, createClient, sign, stringToSign, canonicalUrl };
