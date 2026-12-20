'use strict';
// ONVIF, the standard camera control protocol: find a camera's streams and
// move it (pan & tilt). TP-Link Tapo cameras answer on port 2020 with their
// "camera account" (the same login as their RTSP streams).
// No dependencies: SOAP over plain HTTP with a WS-Security password digest.
const http = require('node:http');
const crypto = require('node:crypto');

class OnvifError extends Error {}

const TIMEOUT_MS = 8000;
const MAX_ANSWER = 1024 * 1024;
const STEP = 0.1; // one press: pan/tilt step in the camera's -1..1 range
const SPEED = 0.5; // ContinuousMove speed when the camera refuses RelativeMove
const MOVE_MS = 300; // ContinuousMove time before Stop
const ZOOM_STEP = 0.1; // one press: optical zoom step in the camera's 0..1 range

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const between = (s, a, b) => {
  const i = s.indexOf(a);
  if (i < 0) return null;
  const j = s.indexOf(b, i + a.length);
  return j < 0 ? null : s.slice(i + a.length, j);
};
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// One POST with a fixed Content-Length and Connection: close. Small camera web
// servers hang up on chunked requests.
function post(url, body) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new OnvifError('The camera gave a bad service address')); }
    if (u.protocol !== 'http:') return reject(new OnvifError('The camera gave a service address that is not http://'));
    const data = Buffer.from(body, 'utf8');
    const req = http.request({
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port || 80,
      path: (u.pathname || '/') + u.search,
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8', 'Content-Length': data.length, Connection: 'close' },
    }, (res) => {
      const parts = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_ANSWER) { req.destroy(new OnvifError('The camera sent too much data')); return; }
        parts.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new OnvifError('The camera did not answer')));
    req.on('error', (e) => reject(e instanceof OnvifError ? e : new OnvifError(e.code === 'ECONNREFUSED' ? 'The camera refused the connection (check the ONVIF port)' : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? 'The camera is not reachable from the portal' : e.message)));
    req.end(data);
  });
}

// A connection to one camera. Keeps what it learned (service addresses,
// profile, clock offset) between calls.
class Camera {
  constructor({ host, port = 2020, username = '', password = '', reversePan = false }) {
    Object.assign(this, { host, port: Number(port) || 2020, username, password, reversePan });
    this.clockOffset = 0;
    this.continuous = false; // the camera refused RelativeMove
    this.ready = null;
    this.queue = Promise.resolve();
  }

  get deviceUrl() { return `http://${this.host.includes(':') ? `[${this.host}]` : this.host}:${this.port}/onvif/device_service`; }

  envelope(body, secure = true) {
    return '<?xml version="1.0" encoding="UTF-8"?>'
      + '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" '
      + 'xmlns:tds="http://www.onvif.org/ver10/device/wsdl" '
      + 'xmlns:trt="http://www.onvif.org/ver10/media/wsdl" '
      + 'xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" '
      + 'xmlns:tt="http://www.onvif.org/ver10/schema">'
      + `<s:Header>${secure ? this.security() : ''}</s:Header>`
      + `<s:Body>${body}</s:Body></s:Envelope>`;
  }

  // WS-Security UsernameToken with a password digest. The digest holds the
  // time, so it uses the camera's clock.
  security() {
    const nonce = crypto.randomBytes(16);
    const created = new Date(Date.now() + this.clockOffset).toISOString().replace(/\.\d+Z$/, 'Z');
    const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(this.password, 'utf8')])).digest('base64');
    return '<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">'
      + `<UsernameToken><Username>${xml(this.username)}</Username>`
      + `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>`
      + `<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>`
      + `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>`
      + '</UsernameToken></Security>';
  }

  async call(url, body, secure = true) {
    const { status, text } = await post(url, this.envelope(body, secure));
    if (status === 200) return text;
    if (status === 401 || /NotAuthorized|FailedAuthentication/.test(text)) throw new OnvifError('The camera refused the username or password');
    const reason = (text.match(/<(?:\w+:)?Text[^>]*>([^<]*)</) || [])[1];
    throw new OnvifError(`The camera refused: ${reason ? unxml(reason).trim() : `HTTP ${status}`}`);
  }

  async syncClock() {
    try {
      const r = await this.call(this.deviceUrl, '<tds:GetSystemDateAndTime/>', false);
      const utc = between(r, 'UTCDateTime>', 'UTCDateTime>') || '';
      const n = (tag) => { const m = utc.match(new RegExp(`<(?:\\w+:)?${tag}>(\\d+)<`)); return m ? Number(m[1]) : null; };
      const [y, mo, d, hh, mi, ss] = ['Year', 'Month', 'Day', 'Hour', 'Minute', 'Second'].map(n);
      if (y && mo && d && hh != null && mi != null) this.clockOffset = Date.UTC(y, mo - 1, d, hh, mi, ss || 0) - Date.now();
    } catch { /* keep the portal's clock */ }
  }

  // A service address the camera gave. The camera names its own LAN address;
  // reached another way (a port forward), that address does not work from the
  // portal: then the same path on host:port.
  xaddr(text, service) {
    const m = text.match(new RegExp(`<(?:\\w+:)?${service}>\\s*<(?:\\w+:)?XAddr>\\s*([^<\\s]+)`));
    if (!m) return null;
    let u;
    try { u = new URL(unxml(m[1])); } catch { return null; }
    if (u.hostname.replace(/^\[|\]$/g, '') === this.host && String(u.port || 80) === String(this.port)) return u.toString();
    u.protocol = 'http:';
    u.hostname = this.host.includes(':') ? `[${this.host}]` : this.host;
    u.port = String(this.port);
    return u.toString();
  }

  connect() {
    if (!this.ready) {
      this.ready = (async () => {
        await this.syncClock();
        const caps = await this.call(this.deviceUrl, '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>');
        this.mediaUrl = this.xaddr(caps, 'Media') || this.deviceUrl;
        this.ptzUrl = this.xaddr(caps, 'PTZ');
        const profiles = await this.call(this.mediaUrl, '<trt:GetProfiles/>');
        this.profiles = [...profiles.matchAll(/<(?:\w+:)?Profiles\b[^>]*\btoken="([^"]+)"[^>]*>([\s\S]*?)<\/(?:\w+:)?Profiles>/g)].map((m) => {
          const res = m[2].match(/<(?:\w+:)?Resolution>\s*<(?:\w+:)?Width>(\d+)<\/(?:\w+:)?Width>\s*<(?:\w+:)?Height>(\d+)</);
          const name = (m[2].match(/<(?:\w+:)?Name>([^<]*)</) || [])[1];
          return {
            token: unxml(m[1]),
            name: name ? unxml(name) : unxml(m[1]),
            width: res ? Number(res[1]) : 0,
            height: res ? Number(res[2]) : 0,
            audio: /AudioEncoderConfiguration\b/.test(m[2]),
            ptz: /PTZConfiguration\b/.test(m[2]),
          };
        });
        if (!this.profiles.length) throw new OnvifError('The camera has no media profile');
      })().catch((e) => { this.ready = null; throw e; });
    }
    return this.ready;
  }

  // The camera's streams, biggest first: [{ name, width, height, audio, uri }].
  // The URI has no login; the caller adds it.
  async streams() {
    await this.connect();
    const out = [];
    for (const p of this.profiles) {
      const r = await this.call(this.mediaUrl,
        '<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>'
        + `<trt:ProfileToken>${xml(p.token)}</trt:ProfileToken></trt:GetStreamUri>`);
      const m = r.match(/<(?:\w+:)?Uri>\s*([^<\s]+)\s*</);
      if (m) out.push({ name: p.name, width: p.width, height: p.height, audio: p.audio, uri: unxml(m[1]) });
    }
    return out.sort((a, b) => b.width * b.height - a.width * a.height);
  }

  // Maker and model, e.g. { manufacturer: 'tp-link', model: 'C200' }.
  async info() {
    await this.connect();
    try {
      const r = await this.call(this.deviceUrl, '<tds:GetDeviceInformation/>');
      const get = (tag) => { const m = r.match(new RegExp(`<(?:\\w+:)?${tag}>([^<]*)<`)); return m ? unxml(m[1]).trim() : ''; };
      return { manufacturer: get('Manufacturer'), model: get('Model') };
    } catch { return { manufacturer: '', model: '' }; }
  }

  async hasPtz() {
    await this.connect();
    return !!this.ptzUrl;
  }

  // One step: x right (+1) / left (-1), y up (+1) / down (-1). Moves of one
  // camera run one after another.
  move(x, y) {
    const run = this.queue.then(() => this.moveNow(x, y));
    this.queue = run.catch(() => {});
    return run;
  }

  async moveNow(x, y) {
    if (this.reversePan) x = -x;
    await this.connect();
    if (!this.ptzUrl) throw new OnvifError('This camera has no pan & tilt');
    const profile = (this.profiles.find((p) => p.ptz) || this.profiles[0]).token;
    const tok = `<tptz:ProfileToken>${xml(profile)}</tptz:ProfileToken>`;
    if (!this.continuous) {
      try {
        await this.call(this.ptzUrl, `<tptz:RelativeMove>${tok}<tptz:Translation><tt:PanTilt x="${x * STEP}" y="${y * STEP}"/></tptz:Translation></tptz:RelativeMove>`);
        return;
      } catch (e) {
        if (!(e instanceof OnvifError) || /username or password|did not answer|not reachable|refused the connection/.test(e.message)) throw e;
        this.continuous = true;
      }
    }
    await this.call(this.ptzUrl, `<tptz:ContinuousMove>${tok}<tptz:Velocity><tt:PanTilt x="${x * SPEED}" y="${y * SPEED}"/></tptz:Velocity></tptz:ContinuousMove>`);
    await new Promise((r) => setTimeout(r, MOVE_MS));
    await this.call(this.ptzUrl, `<tptz:Stop>${tok}<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>false</tptz:Zoom></tptz:Stop>`);
  }

  // Optical zoom, one step: z +1 in, -1 out. Cameras without a zoom lens
  // (most Tapo models) refuse it: then "This camera has no optical zoom".
  zoom(z) {
    const run = this.queue.then(() => this.zoomNow(z));
    this.queue = run.catch(() => {});
    return run;
  }

  async zoomNow(z) {
    await this.connect();
    if (!this.ptzUrl || this.noZoom) throw new OnvifError('This camera has no optical zoom');
    const profile = (this.profiles.find((p) => p.ptz) || this.profiles[0]).token;
    const tok = `<tptz:ProfileToken>${xml(profile)}</tptz:ProfileToken>`;
    const login = (e) => !(e instanceof OnvifError) || /username or password|did not answer|not reachable|refused the connection/.test(e.message);
    if (!this.continuousZoom) {
      try {
        await this.call(this.ptzUrl, `<tptz:RelativeMove>${tok}<tptz:Translation><tt:Zoom x="${z * ZOOM_STEP}"/></tptz:Translation></tptz:RelativeMove>`);
        return;
      } catch (e) {
        if (login(e)) throw e;
        this.continuousZoom = true;
      }
    }
    try {
      await this.call(this.ptzUrl, `<tptz:ContinuousMove>${tok}<tptz:Velocity><tt:Zoom x="${z * SPEED}"/></tptz:Velocity></tptz:ContinuousMove>`);
      await new Promise((r) => setTimeout(r, MOVE_MS));
      await this.call(this.ptzUrl, `<tptz:Stop>${tok}<tptz:PanTilt>false</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>`);
    } catch (e) {
      if (login(e)) throw e;
      this.noZoom = true;
      throw new OnvifError('This camera has no optical zoom');
    }
  }
}

// The ONVIF login and host of a camera: from its main RTSP URL (Tapo: the
// camera account).
function fromRtsp(url) {
  const u = new URL(url);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

// An RTSP URI from the camera with the login put in. When the camera names its
// LAN address and the portal reaches it at another host, the host is changed.
function withLogin(uri, { host, username, password }) {
  const u = new URL(uri);
  if (host) u.hostname = host.includes(':') ? `[${host}]` : host;
  u.username = encodeURIComponent(username || '');
  u.password = encodeURIComponent(password || '');
  return u.toString();
}

// Connections kept per camera id; a changed login or address makes a new one.
const cache = new Map();
function forCamera(cam) {
  const login = fromRtsp(cam.url);
  const opts = { ...login, port: cam.onvifPort || 2020, reversePan: !!cam.reversePan };
  const key = JSON.stringify(opts);
  const old = cache.get(cam.id);
  if (old && old.key === key) return old.camera;
  const camera = new Camera(opts);
  cache.set(cam.id, { key, camera });
  return camera;
}
function forget(id) { cache.delete(id); }

// A pan & tilt direction on the picture as shown (x right, y up), for the
// camera's own motors when the picture is turned (clockwise) and mirrored:
// "up" on the screen moves the view up, whatever the turn.
function cameraDirection(x, y, { rotation = 0, mirror = false } = {}) {
  let cx = x; let cy = y;
  if (rotation === 90) { cx = -y; cy = x; }
  if (rotation === 180) { cx = -x; cy = -y; }
  if (rotation === 270) { cx = y; cy = -x; }
  if (mirror) cx = -cx;
  return [cx + 0, cy + 0]; // no -0
}

module.exports = { cameraDirection, Camera, OnvifError, forCamera, forget, fromRtsp, withLogin };
