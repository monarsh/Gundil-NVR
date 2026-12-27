'use strict';
/* Gundil NVR front end: plain JS, no build step. */

// ---------- tiny DOM + API helpers ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'X-Requested-With': 'camwall', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  // The session ended (its time is up): a remembered device signs in again by itself.
  if (res.status === 401 && state.user) { state.user = null; boot(); }
  // The account must choose a new password before anything else works.
  if (res.status === 403 && data.error === 'Password change required' && state.user && !state.user.mustChangePassword) {
    state.user.mustChangePassword = true;
    render();
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, type = 'info', ms = 3500) {
  const icon = { ok: '✓', err: '✕', warn: '!', info: 'i' }[type] || 'i';
  const el = h('div', { class: 'toast ' + type, role: type === 'err' ? 'alert' : 'status' }, h('span', {}, icon), h('span', {}, msg));
  document.getElementById('toasts').append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 280); }, ms);
  return el;
}

// The logo: the Gundil mark with "Gundil" and the dashboard name, or the
// custom logo (with the dashboard name when the admin chose so).
const brand = (cls) => {
  const b = state.branding;
  const logo = h('img', { class: 'brand-logo' + (b.custom ? ' custom' : ''), src: `/api/branding/logo?v=${b.v}`, alt: b.custom ? (state.settings.appName || 'Logo') : 'Gundil' });
  if (!b.custom) return h('div', { class: cls }, logo, h('div', { class: 'brand-text' }, h('strong', {}, 'Gundil'), h('span', {}, state.settings.appName || 'NVR')));
  return h('div', { class: cls }, logo, b.showName && state.settings.appName && h('div', { class: 'brand-text' }, h('strong', {}, state.settings.appName)));
};
// Browser tab icon and phone home-screen icon follow the custom icon.
function applyIcons() {
  const v = state.branding.v;
  document.getElementById('favicon').href = `/api/branding/icon?v=${v}`;
  document.getElementById('touchicon').href = `/api/branding/touch-icon?v=${v}`;
}
const pageHead = (title, sub, ...actions) => h('div', { class: 'page-head' },
  h('div', {}, h('h1', {}, title), h('p', { class: 'sub' }, sub)),
  h('div', { class: 'actions' }, actions));
const STATE_CHIP = { online: ['ok', 'Online'], standby: ['warn', 'Standby'], offline: ['err', 'Offline'], disabled: ['dim', 'Disabled'], unknown: ['dim', 'Unknown'] };
const roleChip = (role) => h('span', { class: 'chip ' + (role === 'admin' ? 'warn' : role === 'operator' ? 'info' : 'viewer') }, role);

const prefs = {
  get(k, d) { try { const v = localStorage.getItem('camwall.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('camwall.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// Live quality on this device: auto | saver | best. Auto uses the sub-stream
// in grids and on a metered or data-saver connection, and the main stream in
// single view. Data saver always uses the sub-stream. Best always uses the main stream.
const liveQuality = () => prefs.get('liveQuality', 'auto');
function liveStream(cam, single) {
  if (!cam.hasSub) return 'main';
  const q = liveQuality();
  if (q === 'best') return 'main';
  if (q === 'saver') return 'sub';
  const c = navigator.connection;
  if (c && (c.saveData || c.type === 'cellular')) return 'sub';
  return single ? 'main' : 'sub';
}

const state = { user: null, settings: {}, layouts: [], maxCams: 64, branding: { custom: false, customIcon: false, showName: true, v: 0 } };
const root = document.getElementById('app');
let cleanup = null; // teardown for the current page (stop players, timers)
const isAdmin = () => state.user && state.user.role === 'admin';
const isViewer = () => state.user && state.user.role === 'viewer';
const liveOk = () => !!state.user && state.user.canLive !== false;

// ---------- WebRTC player (WHEP) ----------
// One RTCPeerConnection per tile. The browser only decodes; the server never
// transcodes. Reconnects by itself with backoff. Power: while the page is
// hidden (another tab, the app in the background, the screen off) for
// SLEEP_AFTER_MS, every player closes its stream; it starts again when the
// page shows. Not while someone talks through a camera.
const players = new Set();
const SLEEP_AFTER_MS = 15000;
let sleepTimer = null;
document.addEventListener('visibilitychange', () => {
  clearTimeout(sleepTimer);
  if (!document.hidden) { players.forEach((p) => p.wake()); return; }
  sleepTimer = setTimeout(() => { if (document.hidden && !activeTalk) players.forEach((p) => p.sleep()); }, SLEEP_AFTER_MS);
});
class Player {
  constructor(cam, stream, onState) {
    this.cam = cam;
    this.stream = stream;
    this.onState = onState;
    this.video = h('video', { autoplay: true, muted: true, playsInline: true });
    this.video.addEventListener('playing', () => this.set('live'));
    this.stopped = false;
    this.asleep = false;
    this.retry = 0;
    players.add(this);
    this.start();
  }
  // The page is hidden: no stream, no decoding.
  sleep() {
    if (this.stopped || this.asleep) return;
    this.asleep = true;
    clearTimeout(this.timer);
    this.close();
    this.set('connecting', 'Paused in the background');
  }
  wake() {
    if (this.stopped || !this.asleep) return;
    this.asleep = false;
    this.retry = 0;
    this.start();
  }
  set(s, msg) { if (!this.stopped) this.onState(s, msg || '', this); }
  // Change to the other stream of the camera (sub <-> main).
  setStream(stream) {
    if (stream === this.stream) return;
    this.stream = stream;
    if (this.stopped || this.asleep) return;
    clearTimeout(this.timer);
    this.close();
    this.retry = 0;
    this.start();
  }
  async start() {
    if (this.stopped || this.asleep) return;
    this.set('connecting', 'Connecting…');
    const pc = (this.pc = new RTCPeerConnection());
    const media = new MediaStream();
    this.video.srcObject = media;
    this.hasAudio = false;
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.ontrack = (e) => {
      media.addTrack(e.track);
      if (e.track.kind === 'audio') { this.hasAudio = true; this.set(this.video.paused ? 'connecting' : 'live', this.video.paused ? 'Connecting…' : ''); }
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === 'connected') this.retry = 0;
      if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) this.fail('Connection lost');
    };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      // Non-trickle: wait briefly for local candidates so one POST is enough.
      await new Promise((done) => {
        if (pc.iceGatheringState === 'complete') return done();
        const t = setTimeout(done, 1500);
        pc.addEventListener('icegatheringstatechange', () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); done(); }
        });
      });
      const res = await fetch(`/api/whep/${this.cam.id}/${this.stream}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp', 'X-Requested-With': 'camwall' },
        body: pc.localDescription.sdp,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'No signal');
      }
      this.session = `${res.headers.get('x-whep-stream')}/${res.headers.get('x-whep-session')}`;
      const answer = await res.text();
      if (this.stopped || pc !== this.pc) return this.release();
      await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    } catch (e) {
      if (pc === this.pc) this.fail(e.message);
    }
  }
  fail(msg) {
    if (this.stopped || this.asleep) return;
    this.close();
    this.retry++;
    this.set('error', `${msg} — retrying`);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), Math.min(15000, 2000 * this.retry));
  }
  release() {
    if (!this.session) return;
    fetch(`/api/whep/${this.cam.id}/${this.session}`, { method: 'DELETE', headers: { 'X-Requested-With': 'camwall' }, keepalive: true }).catch(() => {});
    this.session = null;
  }
  close() {
    this.release();
    if (this.pc) { const pc = this.pc; this.pc = null; pc.close(); }
    this.video.srcObject = null;
  }
  stop() {
    this.stopped = true;
    players.delete(this);
    clearTimeout(this.timer);
    this.close();
  }
}

// ---------- two-way audio ----------
// The microphone goes to the camera's speaker: the audio thread makes it
// A-law 8 kHz (talk-worklet.js), and the page posts it to the portal every
// 100 ms. One talk at a time in the page.
let activeTalk = null;
class Talk {
  constructor(cam, onEnd) {
    this.cam = cam;
    this.onEnd = onEnd; // (message or '') when the talk ends
    this.queue = [];
    this.queued = 0;
    this.busy = false;
    this.ended = false;
  }
  async start() {
    if (!window.isSecureContext || !navigator.mediaDevices) throw new Error('Talking needs the portal on HTTPS: browsers give the microphone only to secure pages.');
    if (activeTalk) activeTalk.stop();
    activeTalk = this;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      this.stop(true);
      throw new Error(e.name === 'NotAllowedError' ? 'The browser did not allow the microphone.' : `No microphone: ${e.message}`);
    }
    if (this.ended) return;
    try {
      this.id = (await api('POST', `/api/cameras/${this.cam.id}/talk`)).talkId;
    } catch (e) { this.stop(true); throw e; }
    if (this.ended) { this.release(); return; }
    this.ctx = new AudioContext();
    await this.ctx.audioWorklet.addModule('/talk-worklet.js');
    if (this.ended) return;
    const node = new AudioWorkletNode(this.ctx, 'talk-encoder');
    node.port.onmessage = (e) => {
      this.queue.push(e.data);
      this.queued += e.data.length;
      // Keep the delay short: drop what is older than 1 s.
      while (this.queued > 8000) this.queued -= this.queue.shift().length;
    };
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.ctx.createMediaStreamSource(this.stream).connect(node);
    node.connect(mute).connect(this.ctx.destination);
    this.timer = setInterval(() => this.flush(), 100);
  }
  async flush() {
    if (this.busy || !this.queued || !this.id) return;
    const body = new Uint8Array(this.queued);
    let off = 0;
    for (const c of this.queue) { body.set(c, off); off += c.length; }
    this.queue = [];
    this.queued = 0;
    this.busy = true;
    try {
      const res = await fetch(`/api/talk/${this.id}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Requested-With': 'camwall' }, body });
      if (!res.ok && !this.ended) {
        const err = await res.json().catch(() => ({}));
        this.id = null; // the portal closed it
        this.stop(true);
        this.onEnd(err.error || 'The talk line is closed');
      }
    } catch { /* a lost chunk; the next one follows */ } finally { this.busy = false; }
  }
  release() {
    if (!this.id) return;
    fetch(`/api/talk/${this.id}`, { method: 'DELETE', headers: { 'X-Requested-With': 'camwall' }, keepalive: true }).catch(() => {});
    this.id = null;
  }
  stop(quiet) {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.timer);
    this.release();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.ctx) this.ctx.close().catch(() => {});
    if (activeTalk === this) activeTalk = null;
    if (!quiet) this.onEnd('');
  }
}

// Digital zoom of a tile's picture, for every camera: mouse wheel, two-finger
// pinch, or the zoom buttons; drag to move a zoomed picture. 1x-8x, in the
// browser only (the camera and its stream do not change).
const MAX_ZOOM = 8;
// How the camera is mounted: the picture turned clockwise and mirrored, shown
// upright in its box. The video keeps its shape (object-fit: contain).
function orientVideo(box, video, cam) {
  const r = [90, 180, 270].includes(cam.rotation) ? cam.rotation : 0;
  if (!r && !cam.mirror) return;
  const side = r === 90 || r === 270;
  const fit = () => {
    const w = box.clientWidth; const hh = box.clientHeight;
    Object.assign(video.style, {
      position: 'absolute', width: `${side ? hh : w}px`, height: `${side ? w : hh}px`,
      left: `${side ? (w - hh) / 2 : 0}px`, top: `${side ? (hh - w) / 2 : 0}px`,
      transform: `rotate(${r}deg)${cam.mirror ? ' scaleX(-1)' : ''}`, transformOrigin: 'center',
    });
  };
  fit();
  if (window.ResizeObserver) new ResizeObserver(fit).observe(box);
}
// The shape of the picture as shown: width / height, turned when 90 or 270.
const shownRatio = (cam, video) => (cam.rotation === 90 || cam.rotation === 270 ? video.videoHeight / video.videoWidth : video.videoWidth / video.videoHeight);

function digitalZoom(box, video, onChange) {
  let s = 1; let tx = 0; let ty = 0;
  const pts = new Map();
  let pinch = 0; let start = null; let moved = false;
  const apply = () => {
    const w = box.clientWidth; const hh = box.clientHeight;
    s = Math.min(MAX_ZOOM, Math.max(1, s));
    if (s === 1) { tx = 0; ty = 0; }
    tx = Math.min(0, Math.max(w * (1 - s), tx));
    ty = Math.min(0, Math.max(hh * (1 - s), ty));
    video.style.transform = s === 1 ? '' : `translate(${tx}px, ${ty}px) scale(${s})`;
    box.classList.toggle('zoomed', s > 1);
    onChange(s);
  };
  // Zoom by f around the point (px, py) of the tile: that point stays put.
  const zoomAt = (f, px, py) => {
    const s2 = Math.min(MAX_ZOOM, Math.max(1, s * f));
    tx = px - ((px - tx) * s2) / s;
    ty = py - ((py - ty) * s2) / s;
    s = s2;
    apply();
  };
  const at = (e) => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const onControl = (e) => !!e.target.closest('button, .ptz-pad, .zoom-pad, .tools');
  box.addEventListener('wheel', (e) => {
    if (onControl(e)) return;
    e.preventDefault();
    const [x, y] = at(e);
    zoomAt(Math.exp(-e.deltaY * 0.0015), x, y);
  }, { passive: false });
  // Two fingers pinch the tile, not the page: no scroll while two fingers touch it.
  box.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  box.addEventListener('pointerdown', (e) => {
    if (onControl(e)) return;
    pts.set(e.pointerId, at(e));
    if (pts.size === 1) { start = at(e); moved = false; }
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); }
  });
  box.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId); const cur = at(e);
    pts.set(e.pointerId, cur);
    if (pts.size >= 2) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch > 0 && d > 0) zoomAt(d / pinch, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      pinch = d;
      moved = true;
      return;
    }
    if (s > 1) {
      tx += cur[0] - prev[0]; ty += cur[1] - prev[1];
      if (start && Math.hypot(cur[0] - start[0], cur[1] - start[1]) > 6) moved = true;
      apply();
    }
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = 0;
    if (!pts.size) setTimeout(() => { moved = false; }, 0); // after this gesture's click
  };
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) box.addEventListener(ev, up);
  // A drag or a pinch is not a click or a double-click (the wall's focus).
  const swallow = (e) => { if (moved && !onControl(e)) { e.stopPropagation(); e.preventDefault(); } };
  box.addEventListener('click', swallow, true);
  box.addEventListener('dblclick', swallow, true);
  if (window.ResizeObserver) new ResizeObserver(() => { if (s > 1) apply(); }).observe(box);
  return {
    by: (f) => zoomAt(f, box.clientWidth / 2, box.clientHeight / 2),
    reset: () => { s = 1; apply(); },
  };
}

// The zoom buttons of a tile: digital zoom, and the camera's optical zoom
// (pan & tilt cameras with a zoom lens).
function zoomPad(zoom) {
  const level = h('span', { class: 'zoom-level' }, '1×');
  const b = (label, title, fn) => {
    const x = h('button', { class: 'ptz-btn', type: 'button', title, 'aria-label': title }, label);
    x.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    x.addEventListener('dblclick', (e) => e.stopPropagation());
    return x;
  };
  const pad = h('div', { class: 'zoom-pad', hidden: true },
    b('−', 'Zoom out', () => zoom().by(1 / 1.5)), level, b('+', 'Zoom in', () => zoom().by(1.5)), b('1×', 'No zoom', () => zoom().reset()));
  pad.addEventListener('dblclick', (e) => e.stopPropagation());
  return { pad, show: (s) => { level.textContent = `${s < 10 ? s.toFixed(1) : Math.round(s)}×`; } };
}

// A tile = video + name + status + mute button. Returns {el, player}.
function makeTile(cam, stream, extraTools) {
  const dot = h('span', { class: 'dot connecting' });
  const note = h('div', { class: 'note' }, 'Connecting…');
  const mute = h('button', { class: 'btn small', type: 'button', hidden: true, title: 'Toggle sound', 'aria-label': 'Toggle sound' }, '🔇');
  const pad = cam.ptz ? panTiltPad(cam) : null;
  const ptzBtn = pad && h('button', { class: 'btn small', type: 'button', title: 'Pan & tilt', 'aria-label': 'Pan & tilt', 'aria-pressed': 'false' });
  if (ptzBtn) {
    ptzBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2v20M2 12h20M12 2l-3 3M12 2l3 3M12 22l-3-3M12 22l3-3M2 12l3-3M2 12l3 3M22 12l-3-3M22 12l-3 3"/></svg>';
    ptzBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = pad.hidden;
      pad.hidden = !open;
      ptzBtn.classList.toggle('mute-on', open);
      ptzBtn.setAttribute('aria-pressed', String(open));
      tools.classList.toggle('keep', open || mute.classList.contains('mute-on'));
    });
    ptzBtn.addEventListener('dblclick', (e) => e.stopPropagation());
  }
  // Two-way audio: click to talk through the camera's speaker, click again to stop.
  let talk = null;
  const talkBtn = cam.talk && h('button', { class: 'btn small', type: 'button', title: 'Talk through the camera', 'aria-label': 'Talk through the camera', 'aria-pressed': 'false' }, '🎤');
  const talkState = (on, busy) => {
    talkBtn.classList.toggle('talk-on', on);
    talkBtn.disabled = !!busy;
    talkBtn.setAttribute('aria-pressed', String(on));
    talkBtn.title = on ? 'Stop talking' : 'Talk through the camera';
    talkBtn.setAttribute('aria-label', talkBtn.title);
    tools.classList.toggle('keep', on || mute.classList.contains('mute-on'));
  };
  if (talkBtn) {
    talkBtn.addEventListener('dblclick', (e) => e.stopPropagation());
    talkBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (talk) { talk.stop(); return; }
      const t = (talk = new Talk(cam, (m) => { if (talk === t) talk = null; talkState(false); if (m) toast(m, 'err', 8000); }));
      talkState(true, true);
      try {
        await t.start();
        if (t.ended) return;
        talkState(true);
        // A talk is a conversation: hear the camera too.
        if (player.video.muted && !mute.hidden) mute.click();
        toast(`Talking through ${cam.name}. Click 🎤 again to stop.`, 'ok');
      } catch (err) {
        if (talk === t) talk = null;
        talkState(false);
        toast(err.message, 'err', 8000);
      }
    });
  }
  // Zoom: the magnifier opens the zoom buttons; the wheel and a pinch work at any time.
  let zoom = null;
  const zp = zoomPad(() => zoom);
  const zoomBtn = h('button', { class: 'btn small', type: 'button', title: 'Zoom', 'aria-label': 'Zoom', 'aria-pressed': 'false' });
  zoomBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21M10.5 7.5v6M7.5 10.5h6"/></svg>';
  let padOpen = false;
  const syncZoom = (s) => {
    zp.show(s);
    // Auto quality: a sub-stream tile changes to the sharper main stream at
    // zoom 2x and more, and back to the sub-stream at 1x.
    if (stream === 'sub' && liveQuality() === 'auto' && player) {
      if (s >= 2) player.setStream('main');
      else if (s <= 1) player.setStream('sub');
    }
    zp.pad.hidden = !padOpen && s <= 1;
    zoomBtn.classList.toggle('mute-on', padOpen);
    zoomBtn.setAttribute('aria-pressed', String(padOpen));
  };
  zoomBtn.addEventListener('click', (e) => { e.stopPropagation(); padOpen = !padOpen; syncZoom(Number((zp.pad.querySelector('.zoom-level').textContent || '1').replace('×', '')) || 1); });
  zoomBtn.addEventListener('dblclick', (e) => e.stopPropagation());
  const tools = h('div', { class: 'tools' }, mute, talkBtn, zoomBtn, ptzBtn, extraTools || []);
  const player = new Player(cam, stream, (s, msg, p) => {
    dot.className = 'dot ' + s;
    note.textContent = msg;
    mute.hidden = !p.hasAudio;
  });
  mute.addEventListener('click', (e) => {
    e.stopPropagation();
    const unmute = player.video.muted;
    // Only one camera audible at a time.
    document.querySelectorAll('.tile video').forEach((v) => { v.muted = true; });
    document.querySelectorAll('.tile .tools .mute-on').forEach((b) => { b.textContent = '🔇'; b.classList.remove('mute-on'); b.parentNode.classList.remove('keep'); });
    if (unmute) { player.video.muted = false; mute.textContent = '🔊'; mute.classList.add('mute-on'); tools.classList.add('keep'); }
  });
  // The view holds the video: the digital zoom moves the view, the camera's turn turns the video.
  const view = h('div', { class: 'view' }, player.video);
  const el = h('div', { class: 'tile' }, view, h('div', { class: 'label' }, dot, h('b', {}, cam.name)), tools, note, zp.pad, pad);
  orientVideo(view, player.video, cam);
  zoom = digitalZoom(el, view, syncZoom);
  // Leaving the page or the tile ends the talk.
  const stopPlayer = player.stop.bind(player);
  player.stop = () => { if (talk) talk.stop(true); stopPlayer(); };
  return { el, player };
}

// Pan & tilt buttons over a tile. One press moves the camera one step;
// holding a button keeps it moving.
function panTiltPad(cam) {
  const msg = h('div', { class: 'ptz-msg', role: 'status' });
  let busy = false;
  let hold = null;
  async function step(x, y, z) {
    if (busy) return;
    busy = true;
    try {
      await api('POST', `/api/cameras/${cam.id}/ptz`, z ? { zoom: z } : { x, y });
      msg.textContent = '';
    } catch (e) {
      msg.textContent = e.message;
      stop();
      // No zoom lens: hide the camera zoom buttons; the digital zoom stays.
      if (z && /no optical zoom/.test(e.message)) { lens.hidden = true; msg.textContent = 'This camera has no optical zoom. Use the magnifier for digital zoom.'; }
    } finally { busy = false; }
  }
  function stop() { clearInterval(hold); hold = null; }
  const dirBtn = (cls, label, x, y, arrow, z = 0) => {
    const b = h('button', { class: `ptz-btn ${cls}`, type: 'button', title: label, 'aria-label': label }, arrow);
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      stop();
      step(x, y, z);
      hold = setInterval(() => step(x, y, z), 600);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
    // Keyboard: Enter or Space gives one step.
    b.addEventListener('click', (e) => { e.stopPropagation(); if (e.detail === 0) step(x, y, z); });
    return b;
  };
  // The camera's own (optical) zoom.
  const lens = h('div', { class: 'ptz-zoom' },
    dirBtn('', 'Camera zoom out', 0, 0, '−', -1), h('span', { class: 'zoom-level' }, 'Lens'), dirBtn('', 'Camera zoom in', 0, 0, '+', 1));
  const pad = h('div', { class: 'ptz-pad', hidden: true },
    h('div', { class: 'ptz-cross' },
      dirBtn('up', 'Tilt up', 0, 1, '▲'),
      dirBtn('left', 'Pan left', -1, 0, '◀'),
      dirBtn('right', 'Pan right', 1, 0, '▶'),
      dirBtn('down', 'Tilt down', 0, -1, '▼')),
    lens,
    msg);
  pad.addEventListener('dblclick', (e) => e.stopPropagation());
  return pad;
}

// ---------- dialogs ----------
function formDialog(title, fields, values, onSubmit, submitLabel = 'Save') {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const inputs = {};
  const rows = fields.map((f) => {
    const v = values[f.name];
    let input;
    if (f.type === 'select') {
      input = h('select', { name: f.name }, f.options.map((o) => h('option', { value: o.value, selected: o.value === v }, o.label)));
    } else if (f.type === 'checkbox') {
      input = h('input', { type: 'checkbox', name: f.name, checked: !!v });
      inputs[f.name] = input;
      const box = h('label', { class: 'check' }, input, h('span', {}, f.label));
      return f.hint ? h('div', { class: 'field' }, box, h('small', {}, f.hint)) : box;
    } else if (f.type === 'custom') { // f.render(value) -> { el, get() }
      const c = f.render(v);
      inputs[f.name] = c;
      return h('div', { class: 'field' }, h('span', {}, f.label), c.el, f.hint && h('small', {}, f.hint));
    } else if (f.type === 'checks') {
      const boxes = f.options.map((o) => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: o.value, checked: (v || []).includes(o.value) }), o.label));
      input = h('div', { class: 'checks' }, boxes.length ? boxes : h('span', { class: 'muted' }, 'No sites yet'));
    } else {
      input = h('input', { type: f.type || 'text', name: f.name, value: v == null ? '' : v, required: !!f.required, placeholder: f.placeholder || '', autocomplete: f.type === 'password' ? 'new-password' : 'off', spellcheck: false });
    }
    inputs[f.name] = input;
    return h('label', { class: 'field' }, h('span', {}, f.label), input, f.hint && h('small', {}, f.hint));
  });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, submitLabel);
  const dlg = h('dialog', {},
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const out = {};
        for (const f of fields) {
          const el = inputs[f.name];
          if (f.type === 'custom' && f.skip) continue;
          out[f.name] = f.type === 'custom' ? el.get()
            : f.type === 'checkbox' ? el.checked
            : f.type === 'checks' ? [...el.querySelectorAll('input:checked')].map((i) => i.value)
            : el.value;
        }
        submit.disabled = true;
        error.textContent = '';
        try { await onSubmit(out); dlg.close(); } catch (err) { error.textContent = err.message; } finally { submit.disabled = false; }
      },
    },
    h('h2', {}, title), rows, error,
    h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'), submit)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return inputs;
}

function confirmDialog(title, message, actionLabel, onConfirm) {
  const inputs = formDialog(title, [], {}, onConfirm, actionLabel);
  const dlg = [...document.querySelectorAll('dialog')].pop();
  dlg.querySelector('h2').after(h('div', { class: 'muted' }, message));
  return inputs;
}

const PASSWORD_HINT = 'At least 8 characters, not your username';
function checkNewPassword(pw, repeat) {
  if (pw.length < 8) throw new Error('Password must be at least 8 characters');
  if (pw.trim().toLowerCase() === state.user.username.toLowerCase()) throw new Error('Password cannot be the same as the username');
  if (pw !== repeat) throw new Error('The two new passwords do not match');
}

function changePassword() {
  formDialog('Change password', [
    { name: 'current', label: 'Current password', type: 'password', required: true },
    { name: 'password', label: 'New password', type: 'password', required: true, hint: PASSWORD_HINT },
    { name: 'repeat', label: 'Repeat new password', type: 'password', required: true },
  ], {}, async (v) => {
    checkNewPassword(v.password, v.repeat);
    const r = await api('PUT', '/api/me/password', { current: v.current, password: v.password });
    state.user = r.user;
    toast('Password changed. Your other sessions were signed out.', 'ok');
  });
}

// Shown instead of the app while the account must choose a new password
// (first admin, or a password that is still the username). The server refuses
// everything else until this is done.
function forcedPasswordView() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const pass = h('input', { type: 'password', required: true, autocomplete: 'new-password' });
  const repeat = h('input', { type: 'password', required: true, autocomplete: 'new-password' });
  const submit = h('button', { class: 'btn primary wide', type: 'submit' }, 'Save password');
  root.replaceChildren(h('main', { class: 'content' }, h('div', { class: 'login-wrap' },
    h('div', { class: 'login-card' },
      brand('login-brand'),
      h('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = '';
          submit.disabled = true;
          try {
            checkNewPassword(pass.value, repeat.value);
            const r = await api('PUT', '/api/me/password', { password: pass.value });
            state.user = r.user;
            render();
            toast('Password changed.', 'ok');
          } catch (err) { error.textContent = err.message; } finally { submit.disabled = false; }
        },
      },
      h('div', {}, h('h2', { class: 'forced-title' }, 'Choose a new password'),
        h('p', { class: 'muted' }, 'Signed in as ', h('strong', {}, state.user.username),
          '. This account still uses its initial password. Choose a new one to continue.')),
      h('label', { class: 'field' }, h('span', {}, 'New password'), pass, h('small', {}, PASSWORD_HINT)),
      h('label', { class: 'field' }, h('span', {}, 'Repeat new password'), repeat),
      error,
      submit,
      h('button', { class: 'btn wide', type: 'button', onclick: () => signOut() }, 'Logout'))))));
  pass.focus();
}

// ---------- shell ----------
const PAGES = [
  { hash: '#/dashboard', label: 'Dashboard', view: dashboardView },
  { hash: '#/live', label: 'Live View', view: liveView, live: true },
  { hash: '#/recordings', label: 'Recordings', view: recordingsView, rec: true },
  { hash: '#/sites', label: 'Sites', view: sitesView, staff: true },
  { hash: '#/cameras', label: 'Cameras', view: camerasView, staff: true },
  { hash: '#/automations', label: 'Automations', view: automationsView, admin: true },
  { hash: '#/automations/detections', label: 'Detections', view: detectionsView, admin: true, sub: true },
  { hash: '#/automations/devices', label: 'Smart Devices', view: devicesView, admin: true, sub: true },
  { hash: '#/settings', label: 'Settings', view: settingsView, admin: true },
  { hash: '#/users', label: 'Users', view: usersView, admin: true },
  { hash: '#/activity', label: 'Activity Log', view: activityView, admin: true },
];

function render() {
  if (cleanup) { cleanup(); cleanup = null; }
  document.querySelectorAll('dialog').forEach((d) => d.close());
  document.title = `Gundil ${state.settings.appName || 'NVR'}`;
  document.body.classList.toggle('auth-none', !state.user || !!state.user.mustChangePassword);
  if (!state.user) return loginView();
  if (state.user.mustChangePassword) return forcedPasswordView();
  const pages = PAGES.filter((p) => (!p.admin || isAdmin()) && (!p.staff || !isViewer()) && (!p.rec || state.user.canRecordings)
    && (!p.live || state.user.canLive !== false));
  const page = pages.find((p) => p.hash === location.hash) || pages[0];
  const main = h('main', { class: 'content' + (page.view === liveView ? ' flush' : '') });
  root.replaceChildren(
    h('aside', { class: 'sidebar' },
      brand('brand'),
      // Sub pages (sub: true) are reached by the tabs of their page; their page stays active.
      h('nav', { class: 'nav' }, pages.filter((p) => !p.sub).map((p) => h('a', { href: p.hash, class: p === page || (page.sub && page.hash.startsWith(p.hash + '/')) ? 'active' : '' }, p.label))),
      h('div', { class: 'sidebar-foot' },
        h('div', { class: 'user-chip' },
          h('span', { class: 'user-name', title: state.user.username }, state.user.username), roleChip(state.user.role)),
        h('div', { class: 'user-chip' },
          h('button', { class: 'btn small', onclick: changePassword }, 'Change password'),
          h('button', { class: 'btn small danger', onclick: () => signOut() }, 'Logout')),
        h('div', { class: 'user-chip' },
          h('button', { class: 'btn small wide', onclick: passkeysDialog }, 'Fingerprint & devices')),
        h('div', { class: 'user-chip' },
          h('button', { class: 'btn small wide', onclick: alarmsDialog }, 'Alarm notifications')),
        inApp() && h('div', { class: 'user-chip' },
          h('button', { class: 'btn small', onclick: () => window.GundilApp.changeServer() }, 'Change portal address'),
          window.GundilApp.checkUpdate && h('button', { class: 'btn small', onclick: checkAppUpdate }, 'App update')),
        h('div', { class: 'conn pending', id: 'conn', title: 'Streaming gateway status' }, h('span', { class: 'conn-dot' }), h('span', {}, 'checking…')))),
    main);
  if (lastGateway == null) getStatus().catch(() => setConn(false));
  else setConn(lastGateway);
  page.view(main).catch((e) => main.replaceChildren(h('div', {}, h('div', { class: 'banner' }, e.message))));
}

// Sidebar indicator: is the streaming gateway (MediaMTX) reachable?
let lastGateway = null;
function setConn(ok) {
  lastGateway = ok;
  const el = document.getElementById('conn');
  if (!el || ok == null) return;
  el.className = 'conn ' + (ok ? 'online' : 'offline');
  el.lastChild.textContent = ok ? 'gateway online' : 'gateway offline';
}
async function getStatus() {
  const st = await api('GET', '/api/status');
  setConn(st.gateway);
  return st;
}
setInterval(() => { if (state.user && !document.hidden) getStatus().catch(() => setConn(false)); }, 10000);

// Logout forgets this device; the idle sign-out keeps it, but this tab then
// waits for "Continue as ..." instead of signing in again by itself.
async function signOut(idle = false) {
  await api('POST', '/api/logout' + (idle ? '?idle=1' : '')).catch(() => {});
  try {
    if (idle) sessionStorage.setItem('idleOut', '1');
    else localStorage.removeItem('rememberedUser');
  } catch { /* private mode */ }
  state.user = null;
  render();
}

// ---------- remembered device ----------
const store = {
  get: (k, s = localStorage) => { try { return s.getItem(k); } catch { return null; } },
  set: (k, v, s = localStorage) => { try { if (v == null) s.removeItem(k); else s.setItem(k, v); } catch { /* private mode */ } },
};
// Signs in with this device's key (HttpOnly cookie). True when signed in.
async function rememberedSignIn() {
  try {
    const r = await fetch('/api/login/remembered', { method: 'POST', headers: { 'X-Requested-With': 'camwall' } });
    if (!r.ok) { if (r.status === 401) store.set('rememberedUser', null); return false; }
    store.set('rememberedUser', (await r.json()).user.username);
    return true;
  } catch { return false; }
}

// ---------- idle sign-out ----------
// Mouse, keyboard and touch count as activity; video playing and background
// polling do not. The last input time is shared between tabs so one busy tab
// keeps the others signed in, and reported to the server (which enforces the
// same limit for closed tabs) at most once a minute.
const idle = { last: Date.now(), touched: 0, warning: null };
function sharedLastInput() {
  try { return Math.max(idle.last, Number(localStorage.getItem('lastInput')) || 0); } catch { return idle.last; }
}
function noteInput() {
  idle.last = Date.now();
  if (idle.warning) { idle.warning.remove(); idle.warning = null; }
}
let storeTimer = null;
for (const ev of ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel']) {
  window.addEventListener(ev, () => {
    noteInput();
    if (!storeTimer) storeTimer = setTimeout(() => { storeTimer = null; try { localStorage.setItem('lastInput', String(idle.last)); } catch { /* private mode */ } }, 1000);
  }, { passive: true, capture: true });
}
window.addEventListener('storage', (e) => { if (e.key === 'lastInput' && idle.warning) { idle.warning.remove(); idle.warning = null; } });
function idleTick() {
  const mins = Number(state.settings.idleMinutes) || 0;
  if (!state.user || !mins) return;
  const last = sharedLastInput();
  const quiet = Date.now() - last;
  if (quiet >= mins * 60000) {
    if (idle.warning) { idle.warning.remove(); idle.warning = null; }
    signOut(true).then(() => toast(`Signed out after ${mins} minutes without activity.`, 'warn', 10000));
  } else if (quiet >= mins * 60000 - 60000) {
    if (!idle.warning) idle.warning = toast('No activity detected. You will be signed out in 1 minute. Move the mouse or press a key to stay signed in.', 'warn', 70000);
  } else if (last > idle.touched + 60000 || !idle.touched) {
    idle.touched = Date.now();
    api('POST', '/api/session/touch').catch(() => {});
  }
}
setInterval(idleTick, 5000);

const EYE_OPEN = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_SHUT = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7c2 0 3.7.6 5.1 1.5M22 12s-3.5 7-10 7c-2 0-3.7-.6-5.1-1.5"/><path d="M3 3l18 18"/></svg>';
// A password input with an eye button that shows or hides the password.
function passwordWithEye(input) {
  const btn = h('button', { type: 'button', class: 'pw-eye', title: 'Show password', 'aria-label': 'Show password', 'aria-pressed': 'false' });
  btn.innerHTML = EYE_OPEN;
  btn.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.innerHTML = show ? EYE_SHUT : EYE_OPEN;
    const label = show ? 'Hide password' : 'Show password';
    btn.title = label; btn.setAttribute('aria-label', label); btn.setAttribute('aria-pressed', String(show));
    input.focus();
  });
  return h('div', { class: 'pw-wrap' }, input, btn);
}

// ---------- fingerprint sign-in (passkeys) ----------
// The device checks the fingerprint, face or PIN; the portal checks the
// signature. Browsers allow passkeys only on https:// names, not IP addresses.
const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// In the Android app (android/), window.GundilApp makes the passkey answers
// with the phone's Keystore: this also works on an IP address.
const inApp = () => !!window.GundilApp;
const appCalls = new Map();
let appCallId = 0;
window.__gundilAppDone = (id, err, result) => {
  const c = appCalls.get(id);
  if (!c) return;
  appCalls.delete(id);
  if (err) { const e = new Error(err.message); e.name = err.name; c.reject(e); } else c.resolve(result);
};
function appPasskey(kind, options) {
  return new Promise((resolve, reject) => {
    const id = ++appCallId;
    appCalls.set(id, { resolve, reject });
    window.GundilApp.passkey(kind, JSON.stringify(options), id);
  });
}
// The app has fingerprint sign-in on Android 11+ with a fingerprint or face set up
// (passkeysAvailable: app 1.4+ checks both; app 1.3 checks Android 11; older apps neither).
// In a browser it is hidden: fingerprint sign-in is for the Android app only.
const passkeysSupported = () => inApp() && (!window.GundilApp.passkeysAvailable || window.GundilApp.passkeysAvailable());
const PASSKEY_NAME_HINT = 'In a browser, fingerprint sign-in needs a name for this portal, not an IP address, for example https://nvr.lan. The Android app works on an IP address too.';
const onIpAddress = () => !inApp() && (/^[\d.]+$/.test(location.hostname) || location.hostname.includes(':') || location.hostname.startsWith('['));
const ANDROID_APK = '/download/gundil-nvr.apk';
function passkeyError(err) {
  if (inApp()) return err;
  if (err && err.name === 'NotAllowedError') return new Error('Cancelled, or the device did not confirm.');
  if (err && err.name === 'InvalidStateError') return new Error('This device already has a passkey for this account.');
  if (err && err.name === 'SecurityError') return new Error('The browser refused: open the portal by its name over https://, with a trusted certificate.');
  return err;
}
function deviceName() {
  if (inApp()) return 'Android app';
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'This device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${os}, ${browser}` : os;
}
async function passkeySignIn(extra = {}) {
  if (onIpAddress()) throw new Error(PASSKEY_NAME_HINT);
  const o = await api('POST', '/api/login/passkey/options');
  if (inApp()) {
    let r;
    try { r = await appPasskey('get', o); } catch (err) { throw passkeyError(err); }
    try {
      return await api('POST', '/api/login/passkey', { ...r, ...extra });
    } catch (err) {
      // A key the portal does not know (removed there, or an old one): drop it from the phone.
      if (/not known here/.test(err.message) && window.GundilApp.forgetPasskey) {
        window.GundilApp.forgetPasskey(r.id);
        throw new Error('This phone had an old fingerprint key. It is removed now. Tap Sign in with fingerprint again, or sign in with your password.');
      }
      throw err;
    }
  }
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: { challenge: b64uToBuf(o.challenge), rpId: o.rpId, userVerification: o.userVerification, timeout: o.timeout } });
  } catch (err) { throw passkeyError(err); }
  const r = cred.response;
  return api('POST', '/api/login/passkey', {
    id: cred.id, clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData), signature: bufToB64u(r.signature), ...extra,
  });
}
async function addPasskey(name) {
  const o = await api('POST', '/api/passkeys/options');
  if (inApp()) {
    let r;
    try { r = await appPasskey('create', o); } catch (err) { throw passkeyError(err); }
    const saved = await api('POST', '/api/passkeys', { name, ...r });
    // One key per account on this phone: the app drops the older ones; remove them here too.
    if (window.GundilApp.passkeyAdded) {
      const old = JSON.parse(window.GundilApp.passkeyAdded(r.id) || '[]');
      for (const id of old) await api('DELETE', '/api/passkeys/' + encodeURIComponent(id)).catch(() => {});
    }
    return saved;
  }
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: {
      ...o,
      challenge: b64uToBuf(o.challenge),
      user: { ...o.user, id: b64uToBuf(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((c) => ({ ...c, id: b64uToBuf(c.id) })),
    } });
  } catch (err) { throw passkeyError(err); }
  return api('POST', '/api/passkeys', { name, id: cred.id, clientDataJSON: bufToB64u(cred.response.clientDataJSON), attestationObject: bufToB64u(cred.response.attestationObject) });
}
// In the Android app: is a newer app on this portal? The app asks and installs it.
async function checkAppUpdate() {
  try {
    const info = await api('GET', '/api/app/android');
    if (info.versionName === window.GundilApp.version()) return toast(`The app is up to date (${info.versionName}).`, 'ok');
    window.GundilApp.checkUpdate();
  } catch (err) { toast(err.message, 'err'); }
}
function passkeysDialog() {
  const list = h('div', { class: 'passkey-list' });
  const error = h('div', { class: 'form-error', role: 'alert' });
  const name = h('input', { type: 'text', value: deviceName(), maxlength: 60, spellcheck: false });
  const add = h('button', { class: 'btn primary', type: 'button' }, 'Add this device');
  const fmt = (d) => (d ? new Date(d).toLocaleString() : 'never');
  async function load() {
    const keys = await api('GET', '/api/passkeys');
    list.replaceChildren(keys.length ? h('table', { class: 'data-table' },
      h('thead', {}, h('tr', {}, ['Device', 'Address', 'Last used', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, keys.map((k) => h('tr', {},
        h('td', {}, k.name), h('td', { class: 'muted' }, k.rpId), h('td', { class: 'muted' }, fmt(k.lastUsed)),
        h('td', { class: 'actions' }, h('button', { class: 'btn small danger', type: 'button', onclick: async () => {
          try { await api('DELETE', '/api/passkeys/' + encodeURIComponent(k.id)); toast('Removed. Also delete it in the device settings if you like.', 'ok'); await load(); } catch (err) { error.textContent = err.message; }
        } }, 'Remove'))))))
      : h('p', { class: 'muted' }, 'No fingerprint sign-in yet.'));
  }
  const devList = h('div', { class: 'passkey-list' });
  async function loadDevices() {
    const r = await api('GET', '/api/me/devices');
    devList.replaceChildren(r.devices.length ? h('table', { class: 'data-table' },
      h('thead', {}, h('tr', {}, ['Device', 'Last used', 'Until', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, r.devices.map((d) => h('tr', {},
        h('td', {}, d.name, d.current && h('span', { class: 'chip ok', style: 'margin-left:6px' }, 'this device')),
        h('td', { class: 'muted' }, fmt(d.used)), h('td', { class: 'muted' }, new Date(d.expires).toLocaleDateString()),
        h('td', { class: 'actions' }, h('button', { class: 'btn small danger', type: 'button', onclick: async () => {
          try { await api('DELETE', '/api/me/devices/' + encodeURIComponent(d.id)); if (d.current) store.set('rememberedUser', null); toast('Device forgotten. It needs the password again.', 'ok'); await loadDevices(); } catch (err) { error.textContent = err.message; }
        } }, 'Forget'))))))
      : h('p', { class: 'muted' }, r.rememberDays ? 'No remembered device. Tick "Remember this device" when you sign in.' : 'Remembering devices is off (Settings).'));
  }
  add.addEventListener('click', async () => {
    error.textContent = '';
    add.disabled = true;
    try { await addPasskey(name.value.trim()); toast('Fingerprint sign-in added.', 'ok'); await load(); } catch (err) { error.textContent = err.message; } finally { add.disabled = false; }
  });
  const blocked = !passkeysSupported() ? (inApp() ? 'Fingerprint sign-in in the app needs Android 11 or newer, with a fingerprint or face set up in the phone settings. Sign in with your password.' : 'Fingerprint sign-in works in the Android app only. In a browser, sign in with your password.') : onIpAddress() ? PASSKEY_NAME_HINT : '';
  const dlg = h('dialog', {}, h('form', { onsubmit: (e) => e.preventDefault() },
    h('h2', {}, 'Fingerprint sign-in'),
    h('p', { class: 'muted' }, 'Sign in with the fingerprint or face of your phone, in the Android app. The fingerprint stays on the phone. Your password keeps working.'),
    list,
    blocked ? h('div', { class: 'banner' }, blocked)
      : h('div', { class: 'passkey-add' }, h('label', { class: 'field' }, h('span', {}, 'Device name'), name), add),
    h('h3', {}, 'Remembered devices'),
    h('p', { class: 'muted' }, 'These devices sign in again without the password. Logout on a device also forgets it. A password change forgets the others.'),
    devList,
    error,
    h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close'))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  load().catch((err) => { error.textContent = err.message; });
  loadDevices().catch((err) => { error.textContent = err.message; });
}

// ---------- alarm notifications (the Android app, 1.5 and newer) ----------
// The app keeps a background service that asks the portal for alarms with its
// own key (POST /api/alarm-phones) and shows them as Android notifications.
// Which rules ring: Automations, an area rule for a person with "Alarm notification".
const alarmApp = () => inApp() && typeof window.GundilApp.alarmsState === 'function';
const alarmState = () => { try { return JSON.parse(window.GundilApp.alarmsState()); } catch { return { on: false }; } };
function alarmsDialog() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const status = h('div', {});
  const list = h('div', { class: 'passkey-list' });
  const fmt = (d) => (d ? new Date(d).toLocaleString() : 'not yet');
  let timer = null;
  function showStatus() {
    if (!alarmApp()) {
      status.replaceChildren(h('div', { class: 'banner' }, inApp()
        ? 'Update the app to get alarm notifications: menu → App update.'
        : 'Alarm notifications work in the Gundil NVR Android app. Download it on the sign-in page of a phone.'));
      return;
    }
    const st = alarmState();
    const btn = (label, cls, fn) => h('button', { class: `btn ${cls}`, type: 'button', onclick: async (e) => {
      error.textContent = ''; e.target.disabled = true;
      try { await fn(); } catch (err) { error.textContent = err.message; } finally { e.target.disabled = false; showStatus(); }
    } }, label);
    status.replaceChildren(h('div', {},
      h('p', {}, 'On this phone: ', st.on ? h('span', { class: 'chip ok' }, 'On') : h('span', { class: 'chip' }, 'Off'),
        st.on && h('span', { class: 'muted', style: 'margin-left:8px' }, st.status || '')),
      st.on && st.permission === false && h('div', { class: 'banner' }, 'Android blocks the notifications of this app. Allow them: Phone settings → Apps → Gundil NVR → Notifications.'),
      st.on && st.battery === false && h('div', { class: 'banner' }, 'Battery optimisation can delay alarms. Tap "Battery: no limits" and allow it.'),
      st.on && st.restricted && h('div', { class: 'banner' }, 'Android stops this app in the background ("Restricted" battery use). Tap "App settings" → Battery → Unrestricted.'),
      st.on && /xiaomi|redmi|poco|huawei|honor|oppo|realme|oneplus|vivo|samsung|meizu|asus/i.test(st.maker || '') && h('p', { class: 'muted small' }, `${st.maker.charAt(0).toUpperCase()}${st.maker.slice(1)} phones have their own battery limits. In App settings → Battery, choose "No restrictions" or "Unrestricted", and allow "Autostart" or "Run in background" where offered. On Samsung: Settings → Battery → Background usage limits → Never sleeping apps → add Gundil NVR.`),
      h('div', { class: 'form-actions', style: 'justify-content:flex-start;flex-wrap:wrap' },
        st.on
          ? btn('Turn off', 'danger', async () => {
            const id = window.GundilApp.alarmsOff();
            if (id) await api('DELETE', '/api/alarm-phones/' + encodeURIComponent(id)).catch(() => {});
            toast('Alarm notifications are off on this phone.', 'ok');
            await load();
          })
          : btn('Turn on', 'primary', async () => {
            const p = await api('POST', '/api/alarm-phones', { name: deviceName() });
            window.GundilApp.alarmsOn(p.key, p.id);
            toast('Alarm notifications are on on this phone.', 'ok');
            await load();
          }),
        st.on && btn('Test notification', '', async () => { window.GundilApp.alarmsTest(); }),
        st.on && st.battery === false && btn('Battery: no limits', '', async () => { window.GundilApp.alarmsBattery(); }),
        st.on && window.GundilApp.alarmsAppSettings && btn('App settings', '', async () => { window.GundilApp.alarmsAppSettings(); })),
      st.on && h('p', { class: 'muted small' }, 'Power use: outside the hours of the alarm rules, the phone has no connection to the portal. Inside them it keeps one quiet connection: the radio wakes about every 5 minutes on Wi-Fi, every 2 minutes on mobile data, and for alarms. With no network it waits without retries.')));
  }
  async function load() {
    const phones = await api('GET', '/api/alarm-phones');
    const mine = alarmApp() ? alarmState().phoneId : null;
    list.replaceChildren(phones.length ? h('table', { class: 'data-table' },
      h('thead', {}, h('tr', {}, ['Phone', 'Turned on', 'Last asked', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, phones.map((p) => h('tr', {},
        h('td', {}, p.name, p.id === mine && h('span', { class: 'chip ok', style: 'margin-left:6px' }, 'this phone')),
        h('td', { class: 'muted' }, fmt(p.created)), h('td', { class: 'muted' }, fmt(p.seen)),
        h('td', { class: 'actions' }, h('button', { class: 'btn small danger', type: 'button', onclick: async () => {
          try {
            await api('DELETE', '/api/alarm-phones/' + encodeURIComponent(p.id));
            if (p.id === mine) window.GundilApp.alarmsOff();
            toast('Alarm notifications turned off for that phone.', 'ok');
            await load(); showStatus();
          } catch (err) { error.textContent = err.message; }
        } }, 'Turn off'))))))
      : h('p', { class: 'muted' }, 'No phone gets alarm notifications for this account.'));
  }
  const dlg = h('dialog', {}, h('form', { onsubmit: (e) => e.preventDefault() },
    h('h2', {}, 'Alarm notifications'),
    h('p', { class: 'muted' }, 'The phone shows a notification, with the app\'s own warning sound, when a person moves in a marked area. An admin chooses the rules: Automations → an area rule for a person → Alarm notification. You get the alarms of the sites your account can see.'),
    status,
    h('h3', {}, 'Phones of your account'),
    list,
    error,
    h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close'))));
  dlg.addEventListener('close', () => { clearInterval(timer); dlg.remove(); });
  document.body.append(dlg);
  dlg.showModal();
  showStatus();
  if (alarmApp()) timer = setInterval(showStatus, 3000); // connection status and permission answers
  load().catch((err) => { error.textContent = err.message; });
}

// ---------- local HTTPS certificate ----------
// HTTPS on a local address (LOCAL_HOSTS) uses Caddy's own certificate.
// Installed on a device, the browser stops warning; talking works either way
// once the page is on https://.
function caSteps() {
  const li = (os, text) => h('li', {}, h('b', {}, os + ': '), text);
  return h('div', { class: 'ca-steps' },
    h('ol', {},
      li('Windows', 'Open the file → Install Certificate → Local Machine → Place all certificates in "Trusted Root Certification Authorities" → Finish. Restart the browser.'),
      li('macOS', 'Open the file: it goes into Keychain Access. Double-click "Caddy Local Authority" → Trust → When using this certificate: Always Trust.'),
      li('iPhone / iPad', 'Download it in Safari → Settings → Profile Downloaded → Install. Then Settings → General → About → Certificate Trust Settings → turn it on.'),
      li('Android', 'Settings → Security → More security settings → Encryption & credentials → Install a certificate → CA certificate → choose the file.'),
      li('Linux', 'Chrome: chrome://certificate-manager → Local certificates → Custom → Import. Firefox: Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import.')),
    h('p', { class: 'muted small' }, 'Install it only on your own devices: the server that made it could make certificates for any site those devices visit.'));
}
function caDialog(info) {
  const dlg = h('dialog', {},
    h('h2', {}, 'Stop the browser warning on the local network'),
    h('p', { class: 'muted' }, 'This portal uses its own certificate on local addresses. Install it once on each device; then the browser trusts this address. Talking through a camera works without it too, once you accept the warning.'),
    h('div', { class: 'form-actions', style: 'justify-content: flex-start' }, h('a', { class: 'btn primary', href: '/api/https/local-ca.crt', download: 'gundil-nvr-local.crt' }, 'Download certificate')),
    h('p', { class: 'muted small' }, 'Check after the install: SHA-256 fingerprint ', h('code', {}, info.fingerprint)),
    caSteps(),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}
// On the sign-in page: the link, on a local address only.
async function caHint(box) {
  try {
    const info = await fetch('/api/https/local-ca').then((r) => r.json());
    if (!info.available || location.hostname === info.domain) return;
    box.replaceChildren(h('small', { class: 'muted' }, 'Local network address. ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); caDialog(info); } }, 'Stop the browser warning'), '.'));
  } catch { /* no hint */ }
}

function loginView() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  // "Remember this device": shown when the portal allows it (Settings).
  const remember = h('input', { type: 'checkbox', checked: inApp() });
  const rememberBox = h('div', { hidden: true });
  fetch('/api/login/info').then((r) => r.json()).then((info) => {
    if (!info.rememberDays) return;
    rememberBox.hidden = false;
    rememberBox.replaceChildren(h('label', { class: 'check' }, remember, h('span', {}, `Remember this device (${info.rememberDays} days)`)),
      h('small', { class: 'muted' }, 'Signs in again without the password. Only on your own device: anyone who uses it can open the portal.'));
  }).catch(() => {});
  const wish = () => (remember.checked && !rememberBox.hidden ? { remember: true, deviceName: deviceName() } : {});
  const signedIn = async (username) => {
    if (wish().remember) store.set('rememberedUser', username);
    store.set('idleOut', null, sessionStorage);
    await boot();
    if (state.user) toast(`Welcome, ${state.user.username}.`, 'ok');
  };
  // After the idle sign-out: one click to go on, on a remembered device.
  const again = store.get('idleOut', sessionStorage) && store.get('rememberedUser');
  const user = h('input', { type: 'text', required: true, autocomplete: 'username', autocapitalize: 'none', spellcheck: false });
  const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
  const caBox = h('div', { class: 'login-ca' });
  root.replaceChildren(h('main', { class: 'content' }, h('div', { class: 'login-wrap' },
    h('div', { class: 'login-card' },
      brand('login-brand'),
      h('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = '';
          try {
            const r = await api('POST', '/api/login', { username: user.value, password: pass.value, ...wish() });
            await signedIn(r.user.username);
          } catch (err) { error.textContent = err.message; }
        },
      },
      again && h('button', { class: 'btn primary wide', type: 'button', onclick: async () => {
        error.textContent = '';
        if (await rememberedSignIn()) { store.set('idleOut', null, sessionStorage); await boot(); return; }
        error.textContent = 'This device is no longer remembered. Sign in with your password.';
      } }, `Continue as ${again}`),
      h('label', { class: 'field' }, h('span', {}, 'Username'), user),
      h('label', { class: 'field' }, h('span', {}, 'Password'), passwordWithEye(pass)),
      rememberBox,
      error,
      h('button', { class: 'btn primary wide', type: 'submit' }, 'Sign in'),
      passkeysSupported() && h('button', { class: 'btn wide', type: 'button', onclick: async () => {
        error.textContent = '';
        try {
          const r = await passkeySignIn(wish());
          await signedIn(r.user.username);
        } catch (err) { error.textContent = err.message; }
      } }, 'Sign in with fingerprint'),
      inApp() && h('button', { class: 'btn wide', type: 'button', onclick: () => window.GundilApp.changeServer() }, 'Change portal address')),
    caBox,
    !inApp() && /Android/.test(navigator.userAgent) && h('div', { class: 'login-ca' }, h('small', { class: 'muted' },
      h('a', { href: ANDROID_APK, download: 'gundil-nvr.apk' }, 'Get the Android app'), ': fingerprint sign-in and talking also on an IP address.'))))));
  caHint(caBox);
  user.focus();
}

// ---------- dashboard ----------
async function dashboardView(main) {
  const body = h('div', {});
  main.replaceChildren(body);
  let timer = null;
  cleanup = () => clearInterval(timer);
  async function load() {
    const [groups, cams, status, det] = await Promise.all([api('GET', '/api/groups'), api('GET', '/api/cameras'), getStatus(),
      isAdmin() ? api('GET', '/api/detection').catch(() => null) : null]);
    if (!main.isConnected) return;
    const st = (c) => status.cameras[c.id] || { state: 'unknown', viewers: 0 };
    const count = (list, s) => list.filter((c) => st(c).state === s).length;
    const viewers = (list) => list.reduce((n, c) => n + st(c).viewers, 0);
    const stat = (label, value, cls, sub, title) => h('div', { class: 'stat', title: title || '' }, h('div', { class: 'label' }, label), h('div', { class: 'value ' + cls }, String(value)), sub && h('div', { class: 'sub' }, sub));
    // Detector CPU and GPU (admins, while person detection runs).
    const level = (pct) => (pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : 'ok');
    const u = det && det.enabled && det.status.online ? det.status.usage || {} : null;
    const cores = (n) => `${Math.round(n * 100) / 100} core${n === 1 ? '' : 's'}`;
    const cpuOfLimit = u && Number.isFinite(u.cpuPercent) && u.cpuLimit ? Math.round(u.cpuPercent / u.cpuLimit) : null;
    const detStats = u ? [
      cpuOfLimit !== null && stat('Detector CPU', `${cpuOfLimit}%`, level(cpuOfLimit), `${Math.round(u.cpuPercent) / 100} of ${cores(u.cpuLimit)}`, 'The AI detector\'s CPU use, as a part of the CPU it may use (DETECTOR_CPUS). Near 100%: raise DETECTOR_CPUS or watch fewer cameras.'),
      Number.isFinite(u.aiGpuPercent) ? stat('AI model GPU', `${Math.round(u.aiGpuPercent)}%`, level(u.aiGpuPercent), Number.isFinite(u.aiGpuMem) ? `${Math.round(u.aiGpuMem)} MB memory` : '', 'GPU compute used by the AI model alone, and its GPU memory.')
        : Number.isFinite(u.aiGpuMem) && stat('AI model GPU', `${Math.round(u.aiGpuMem)} MB`, 'info', 'GPU memory', 'GPU memory the AI model uses alone. This GPU does not report the use % per program.'),
      Number.isFinite(u.gpuPercent) && stat('Detector GPU', `${Math.round(u.gpuPercent)}%`, level(u.gpuPercent), [Number.isFinite(u.gpuMemUsed) ? `${Math.round(u.gpuMemUsed)} / ${Math.round(u.gpuMemTotal)} MB memory` : '', Number.isFinite(u.gpuDecPercent) ? `video decoder ${Math.round(u.gpuDecPercent)}%` : ''].filter(Boolean).join(' · '), 'Use of the whole graphics card: other programs on it count too.'),
    ] : [];
    // Per camera the detector watches: video decoding, stream read CPU, AI checks.
    const detCard = () => {
      if (!u) return '';
      const watched = Object.entries(det.status.cameras || {});
      const name = (id) => (cams.find((c) => c.id === id) || {}).name || id;
      const rows = watched.map(([id, c]) => h('tr', {},
        h('td', {}, name(id)),
        h('td', {}, c.state === 'running' ? h('span', { class: 'chip ' + (c.decoder === 'gpu' ? 'ok' : 'dim'), title: c.decodeError || '' }, c.decoder === 'gpu' ? 'GPU' : 'CPU') : h('span', { class: 'chip err', title: c.error || '' }, c.state)),
        h('td', { class: 'mono', title: 'CPU for reading and decoding this camera\'s stream, % of one core' }, c.readCpu == null ? '–' : `${c.readCpu}%`),
        h('td', { class: 'mono', title: !c.readGpu ? 'Not decoded on the GPU, or its GPU process is not known'
          : c.readGpu.dec == null ? 'GPU memory of this camera\'s decoding. This GPU does not report the use % per program: see the video decoder % of the whole card in the Detector GPU tile.'
            : `GPU memory ${c.readGpu.fb ?? 0} MB, GPU video decoder (NVDEC) ${c.readGpu.dec}%, GPU compute (shrinking) ${c.readGpu.sm}%` },
        !c.readGpu ? '–' : [c.readGpu.fb != null ? `${c.readGpu.fb} MB` : '', c.readGpu.dec != null ? `${c.readGpu.dec}% dec · ${c.readGpu.sm}% sm` : ''].filter(Boolean).join(' · ') || '–'),
        h('td', { class: 'mono' }, String(c.fps ?? 0))));
      return h('div', { class: 'card' },
        h('h2', {}, 'Detector cameras'),
        watched.length
          ? h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
            h('thead', {}, h('tr', {}, ['Camera', 'Video decoding', 'Stream read CPU', 'Stream read GPU', 'AI checks per second'].map((t) => h('th', {}, t)))),
            h('tbody', {}, rows)))
          : h('p', { class: 'muted' }, 'No camera is watched now.'),
        watched.some(([, c]) => c.readCpu == null && c.state === 'running') && h('small', { class: 'muted' }, 'Stream read CPU – : measured only with ffmpeg in the detector image (DETECTOR_GPU=1).'),
        (det.resting || []).length > 0 && h('small', { class: 'muted' }, ` Not watched now (rules outside their days and hours): ${det.resting.join(', ')}.`));
    };
    body.replaceChildren(
      pageHead('Dashboard', 'NVR overview'),
      status.gateway ? '' : h('div', { class: 'banner' }, 'The streaming gateway (MediaMTX) is not reachable. Cameras cannot be played until it is running.'),
      h('div', { class: 'stat-grid' },
        stat('Sites', groups.length, 'info'),
        stat('Cameras', cams.length, 'info'),
        stat('Online', count(cams, 'online'), 'ok'),
        stat('Standby', count(cams, 'standby'), 'warn'),
        stat('Offline', count(cams, 'offline'), 'bad'),
        stat('Disabled', count(cams, 'disabled'), ''),
        stat('Live viewers', viewers(cams), 'info'),
        ...detStats),
      detCard(),
      h('div', { class: 'card' },
        h('h2', {}, 'Sites'),
        h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
          h('thead', {}, h('tr', {}, ['Site', 'Cameras', 'Online', 'Standby', 'Offline', 'Viewers', ''].map((t) => h('th', {}, t)))),
          h('tbody', {}, groups.length ? groups.map((g) => {
            const list = cams.filter((c) => c.groupId === g.id);
            return h('tr', {},
              h('td', {}, g.name),
              h('td', { class: 'mono' }, `${list.length} / ${state.maxCams}`),
              h('td', {}, h('span', { class: 'chip ok' }, String(count(list, 'online')))),
              h('td', {}, h('span', { class: 'chip warn' }, String(count(list, 'standby')))),
              h('td', {}, h('span', { class: 'chip ' + (count(list, 'offline') ? 'err' : 'dim') }, String(count(list, 'offline')))),
              h('td', { class: 'mono' }, String(viewers(list))),
              h('td', { class: 'actions' }, liveOk() && h('button', { class: 'btn small', onclick: () => { prefs.set('group', g.id); location.hash = '#/live'; } }, 'Live view')));
          }) : h('tr', {}, h('td', { colSpan: 8, class: 'table-empty' }, 'No sites yet.')))))));
  }
  await load();
  if (!main.isConnected) return;
  timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 5000);
}

// ---------- live wall ----------
async function liveView(main) {
  const groups = await api('GET', '/api/groups');
  if (!main.isConnected) return; // navigated away while loading
  if (!groups.length) {
    main.replaceChildren(h('div', {}, h('div', { class: 'card table-empty' },
      isAdmin() ? ['No sites yet. ', h('a', { href: '#/sites', class: 'btn small' }, 'Create a site')] : 'No sites are assigned to you yet.')));
    return;
  }
  const s = {
    groupId: groups.some((g) => g.id === prefs.get('group')) ? prefs.get('group') : groups[0].id,
    layout: state.layouts.includes(prefs.get('layout')) ? prefs.get('layout') : state.settings.defaultLayout,
    page: 0,
    rotate: prefs.get('rotate', state.settings.rotateSeconds),
    focus: null, // camera id shown alone after a double-click
    cams: [],
  };
  let players = [];
  let rotateTimer = null;

  const grid = h('div', { class: 'grid' });
  const pageLabel = h('span', {});
  const prev = h('button', { class: 'btn', title: 'Previous page (←)', onclick: () => go(-1) }, '‹ Prev');
  const next = h('button', { class: 'btn', title: 'Next page (→)', onclick: () => go(1) }, 'Next ›');
  const layoutBtns = state.layouts.map((l) => h('button', { class: 'btn', onclick: () => { s.layout = l; s.page = 0; s.focus = null; prefs.set('layout', l); draw(); } }, l));
  const siteSel = h('select', { 'aria-label': 'Site', onchange: async () => { s.groupId = siteSel.value; prefs.set('group', s.groupId); s.page = 0; s.focus = null; await loadCams(); draw(); } },
    groups.map((g) => h('option', { value: g.id, selected: g.id === s.groupId }, g.name)));
  const rotateSel = h('select', { 'aria-label': 'Auto-rotate pages', title: 'Auto-rotate pages', onchange: () => { s.rotate = Number(rotateSel.value); prefs.set('rotate', s.rotate); schedule(); } },
    [...new Set([0, 10, 15, 30, 60, s.rotate])].sort((a, b) => a - b).map((n) => h('option', { value: n, selected: n === s.rotate }, n ? `Rotate ${n}s` : 'Rotate off')));
  const qualitySel = h('select', { 'aria-label': 'Live quality', title: 'Live quality on this device. Data saver uses less network and VPN bandwidth.', onchange: () => { prefs.set('liveQuality', qualitySel.value); draw(); } },
    [['auto', 'Quality: auto'], ['saver', 'Data saver'], ['best', 'Best quality']].map(([v, l]) => h('option', { value: v, selected: v === liveQuality() }, l)));
  const wall = h('div', { class: 'live' },
    h('div', { class: 'toolbar' },
      siteSel,
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Layout' }, layoutBtns),
      h('div', { class: 'spacer' }),
      h('div', { class: 'pager' }, prev, pageLabel, next),
      rotateSel,
      qualitySel,
      h('button', { class: 'btn', onclick: () => (document.fullscreenElement ? document.exitFullscreen() : wall.requestFullscreen().catch(() => {})) }, 'Fullscreen')),
    grid);
  main.replaceChildren(wall);

  const dims = () => (s.focus ? [1, 1] : s.layout.split('x').map(Number)); // columns x rows
  const pageCount = () => { const [c, r] = dims(); return Math.max(1, Math.ceil(s.cams.length / (c * r))); };

  async function loadCams() {
    s.cams = (await api('GET', '/api/cameras?groupId=' + s.groupId)).filter((c) => c.enabled);
  }
  function go(d) {
    const n = pageCount();
    s.page = (s.page + d + n) % n;
    draw();
  }
  function schedule() {
    clearInterval(rotateTimer);
    if (s.rotate > 0) rotateTimer = setInterval(() => { if (!s.focus && pageCount() > 1 && !document.hidden && !document.querySelector('dialog[open]')) go(1); }, s.rotate * 1000);
  }
  function draw() {
    players.forEach((p) => p.stop());
    players = [];
    const [cols, rows] = dims();
    const per = cols * rows;
    const n = pageCount();
    s.page = Math.min(s.page, n - 1);
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    layoutBtns.forEach((b) => b.classList.toggle('on', !s.focus && b.textContent === s.layout));
    pageLabel.textContent = s.focus ? 'Single view' : `Page ${s.page + 1} / ${n}`;
    prev.disabled = next.disabled = !!s.focus || n < 2;
    if (!s.cams.length) {
      grid.style.gridTemplateColumns = grid.style.gridTemplateRows = '1fr';
      grid.replaceChildren(h('div', { class: 'tile blank' }, h('div', { class: 'note' }, 'No enabled cameras in this site.')));
      return;
    }
    const shown = s.focus ? s.cams.filter((c) => c.id === s.focus) : s.cams.slice(s.page * per, s.page * per + per);
    const tiles = shown.map((cam) => {
      // Grids use the low-resolution sub-stream when the camera has one (see liveStream).
      const t = makeTile(cam, liveStream(cam, per === 1));
      t.el.title = s.focus ? 'Double-click to return to the grid' : 'Double-click to enlarge';
      t.el.addEventListener('dblclick', () => { s.focus = s.focus ? null : cam.id; draw(); });
      players.push(t.player);
      return t.el;
    });
    while (tiles.length < per) tiles.push(h('div', { class: 'tile blank' }));
    grid.replaceChildren(...tiles);
  }
  const onKey = (e) => {
    if (document.querySelector('dialog[open]') || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (e.key === 'ArrowLeft' && !prev.disabled) go(-1);
    if (e.key === 'ArrowRight' && !next.disabled) go(1);
    if (e.key === 'Escape' && s.focus) { s.focus = null; draw(); }
  };
  document.addEventListener('keydown', onKey);
  cleanup = () => {
    players.forEach((p) => p.stop());
    clearInterval(rotateTimer);
    document.removeEventListener('keydown', onKey);
  };
  await loadCams();
  if (!main.isConnected) return;
  draw();
  schedule();
}

// ---------- cameras ----------
// Camera form helper: asks the camera over ONVIF for its streams and fills in
// the RTSP URLs and the pan & tilt fields. Empty boxes: the address and login
// of the main RTSP URL already in the form.
function onvifFinder() {
  const host = h('input', { type: 'text', placeholder: 'Camera IP address', autocomplete: 'off', spellcheck: false, 'aria-label': 'Camera IP address' });
  const port = h('input', { type: 'number', value: 2020, min: 1, max: 65535, 'aria-label': 'ONVIF port' });
  const user = h('input', { type: 'text', placeholder: 'Username', autocomplete: 'off', spellcheck: false, 'aria-label': 'Username' });
  const pass = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'new-password', 'aria-label': 'Password' });
  const out = h('small', { class: 'onvif-out', role: 'status' });
  const btn = h('button', { class: 'btn', type: 'button' }, 'Find streams');
  async function find() {
    const form = btn.closest('form');
    const field = (n) => form.querySelector(`[name="${n}"]`);
    const body = { host: host.value.trim(), port: Number(port.value) || 2020, username: user.value.trim(), password: pass.value };
    if (!body.host) {
      try {
        const u = new URL(field('url').value.trim());
        body.host = u.hostname.replace(/^\[|\]$/g, '');
        if (!body.username) { body.username = decodeURIComponent(u.username); body.password = decodeURIComponent(u.password); }
      } catch { /* nothing typed */ }
    }
    if (!body.host) { out.textContent = 'Enter the camera IP address.'; out.className = 'onvif-out err'; return; }
    btn.disabled = true;
    out.className = 'onvif-out';
    out.textContent = 'Asking the camera…';
    try {
      const r = await api('POST', '/api/onvif/streams', body);
      if (!r.streams.length) throw new Error('The camera has no RTSP stream');
      field('url').value = r.streams[0].url;
      field('subUrl').value = r.streams.length > 1 ? r.streams[r.streams.length - 1].url : '';
      field('ptz').checked = r.ptz;
      field('onvifPort').value = body.port;
      field('reversePan').checked = r.reversePan;
      const size = (s) => (s.width ? `${s.width}×${s.height}` : s.name) + (s.audio ? ' with sound' : '');
      out.textContent = `Found${r.model ? ` ${[r.manufacturer, r.model].filter(Boolean).join(' ')}` : ''}: main ${size(r.streams[0])}${r.streams.length > 1 ? `, sub ${size(r.streams[r.streams.length - 1])}` : ''}. Pan & tilt: ${r.ptz ? 'yes' : 'no'}. Check the URLs, then save.`;
      out.className = 'onvif-out ok';
    } catch (e) {
      out.textContent = e.message;
      out.className = 'onvif-out err';
    } finally { btn.disabled = false; }
  }
  btn.addEventListener('click', find);
  for (const i of [host, port, user, pass]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); find(); } });
  const el = h('div', { class: 'onvif-find' },
    h('div', { class: 'onvif-row' }, host, port),
    h('div', { class: 'onvif-row' }, user, passwordWithEye(pass)),
    h('div', { class: 'onvif-row' }, btn, out));
  return { el, get: () => undefined };
}

async function camerasView(main) {
  const groups = await api('GET', '/api/groups');
  if (!main.isConnected) return;
  let groupId = groups.some((g) => g.id === prefs.get('group')) ? prefs.get('group') : groups[0] && groups[0].id;
  let cams = [];
  let status = { gateway: true, cameras: {} };
  let timer = null;
  let previewPlayer = null;
  const body = h('div', {});
  const page = h('div', {}, body);
  main.replaceChildren(page);
  cleanup = () => { clearInterval(timer); if (previewPlayer) previewPlayer.stop(); };

  if (!groups.length) {
    body.replaceChildren(h('div', { class: 'card table-empty' }, isAdmin() ? ['Create a site first. ', h('a', { href: '#/sites', class: 'btn small' }, 'Sites')] : 'No sites are assigned to you yet.'));
    return;
  }
  const siteOptions = groups.map((g) => ({ value: g.id, label: g.name }));
  const fields = [
    { name: 'name', label: 'Name', required: true, placeholder: 'Gate A' },
    { name: 'groupId', label: 'Site', type: 'select', options: siteOptions },
    { name: 'onvifFind', label: 'Find with ONVIF (optional)', type: 'custom', skip: true, render: () => onvifFinder(), hint: 'Tapo: the camera account from the Tapo app (Camera settings → Advanced settings → Camera account), port 2020. Fills in the stream URLs and pan & tilt.' },
    { name: 'url', label: 'RTSP URL (main stream)', required: true, placeholder: 'rtsp://user:pass@192.168.1.10:554/stream1', hint: 'Video must be H.264 (or VP8/VP9/AV1). Audio is passed through only if it is G.711 or Opus.' },
    { name: 'subUrl', label: 'RTSP URL (sub-stream, optional)', placeholder: 'rtsp://user:pass@192.168.1.10:554/stream2', hint: 'Low-resolution stream. Live view uses it in grids, and Data saver uses it always. It uses less network bandwidth.' },
    { name: 'ptz', label: 'Pan & tilt with ONVIF (uses the address and login of the main RTSP URL)', type: 'checkbox' },
    { name: 'onvifPort', label: 'ONVIF port', type: 'number', placeholder: '2020', hint: 'Tapo: 2020. Many other cameras: 80. The portal must reach this port, as it reaches the RTSP port.' },
    { name: 'reversePan', label: 'Reverse left and right (Tapo C200 family turns the other way)', type: 'checkbox' },
    { name: 'talk', label: 'Two-way audio (Tapo): talk through the camera\'s speaker', type: 'checkbox' },
    { name: 'tapoPassword', label: 'TP-Link account password (the Tapo app sign-in)', type: 'password', hint: 'For two-way audio only. Kept on the portal and never shown again. When editing, leave it empty to keep the saved one.' },
    { name: 'talkPort', label: 'Talk port', type: 'number', placeholder: '8800', hint: 'Tapo: 8800. The portal must reach this port, as it reaches the RTSP port.' },
    { name: 'rotation', label: 'Picture turn (how the camera is mounted)', type: 'select', options: [{ value: '0', label: 'Not turned' }, { value: '90', label: 'Turn 90° right' }, { value: '180', label: 'Turn 180° (upside down)' }, { value: '270', label: 'Turn 90° left' }], hint: 'Live view and person detection show the picture upright. Areas move with the picture. Recordings keep the camera\'s picture.' },
    { name: 'mirror', label: 'Mirror the picture (left and right)', type: 'checkbox' },
    { name: 'enabled', label: 'Enabled', type: 'checkbox' },
    // Admins only: whether the site's recorder records this camera.
    isAdmin() && { name: 'record', label: 'Record on the site\'s recorder (Gundil Recorder)', type: 'checkbox' },
    isAdmin() && { name: 'recordStream', label: 'Recorded stream', type: 'select', options: [{ value: 'main', label: 'Main stream (sharpest)' }, { value: 'sub', label: 'Sub-stream (less local network bandwidth and disk)' }], hint: 'The sub-stream needs a sub-stream URL. Without one, the recorder records the main stream.' },
  ].filter(Boolean);
  async function reload() {
    [cams, status] = await Promise.all([api('GET', '/api/cameras?groupId=' + groupId), getStatus()]);
    draw();
  }
  const act = (fn) => async () => { try { await fn(); await reload(); } catch (e) { toast(e.message, 'err'); } };

  function preview(cam) {
    const t = makeTile(cam, liveStream(cam, true));
    previewPlayer = t.player;
    const dlg = h('dialog', { class: 'preview' }, t.el,
      h('div', { class: 'bar' }, h('b', {}, cam.name), h('div', { class: 'spacer' }), h('button', { class: 'btn', onclick: () => dlg.close() }, 'Close')));
    dlg.addEventListener('close', () => { t.player.stop(); previewPlayer = null; dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
  }
  function statusCell(cam) {
    const st = status.cameras[cam.id] || { state: 'unknown', tracks: [], viewers: 0 };
    const [cls, label] = STATE_CHIP[st.state];
    const title = st.state === 'standby' ? 'Connects when someone opens it' : '';
    return h('td', {}, h('span', { class: 'chip ' + cls, title }, label), ' ',
      h('span', { class: 'subtext' }, [st.tracks.join(' + '), st.viewers ? `${st.viewers} watching` : ''].filter(Boolean).join(' · ')));
  }
  function draw() {
    const full = cams.length >= state.maxCams;
    body.replaceChildren(
      pageHead('Cameras', `${cams.length} of ${state.maxCams} cameras used in this site`,
        h('select', { 'aria-label': 'Site', onchange: (e) => { groupId = e.target.value; prefs.set('group', groupId); reload(); } },
          groups.map((g) => h('option', { value: g.id, selected: g.id === groupId }, g.name))),
        h('button', {
          class: 'btn primary', disabled: full, title: full ? 'This site is full' : '',
          onclick: () => formDialog('Add camera', fields, { groupId, enabled: true, rotation: '0', mirror: false, record: true, recordStream: 'main', onvifPort: 2020, talkPort: 8800 }, async (v) => { await api('POST', '/api/cameras', v); toast('Camera added.', 'ok'); await reload(); }, 'Add camera'),
        }, '+ Add camera')),
      status.gateway ? '' : h('div', { class: 'banner' }, 'The streaming gateway (MediaMTX) is not reachable. Cameras cannot be played until it is running.'),
      h('div', { class: 'table-wrap' }, cams.length
        ? h('table', { class: 'data-table' },
          h('thead', {}, h('tr', {}, ['#', 'Name', 'Status', 'RTSP URL', ''].map((t) => h('th', {}, t)))),
          h('tbody', {}, cams.map((cam, i) => h('tr', {},
            h('td', { class: 'muted' }, String(i + 1)),
            h('td', {}, cam.name, cam.subUrl ? h('span', { class: 'muted' }, '  + sub') : '', cam.record === false ? h('span', { class: 'muted', title: 'Not recorded by the site\'s recorder' }, '  · not recorded') : cam.recordStream === 'sub' && cam.subUrl ? h('span', { class: 'muted', title: 'The site\'s recorder records the sub-stream' }, '  · records sub') : ''),
            statusCell(cam),
            h('td', { class: 'url', title: maskUrl(cam.url) }, maskUrl(cam.url)),
            h('td', { class: 'actions' },
              h('button', { class: 'btn small', title: 'Move up', 'aria-label': 'Move up', disabled: i === 0, onclick: act(() => api('POST', `/api/cameras/${cam.id}/move`, { dir: -1 })) }, '↑'),
              h('button', { class: 'btn small', title: 'Move down', 'aria-label': 'Move down', disabled: i === cams.length - 1, onclick: act(() => api('POST', `/api/cameras/${cam.id}/move`, { dir: 1 })) }, '↓'),
              h('button', { class: 'btn small', disabled: !cam.enabled, onclick: () => preview(cam) }, 'Preview'),
              h('button', { class: 'btn small', onclick: () => formDialog('Edit camera', fields, { ...cam, rotation: String(cam.rotation || 0), mirror: !!cam.mirror, record: cam.record !== false, recordStream: cam.recordStream || 'main', onvifPort: cam.onvifPort || 2020, talkPort: cam.talkPort || 8800 }, async (v) => { await api('PUT', '/api/cameras/' + cam.id, v); await reload(); }) }, 'Edit'),
              h('button', { class: 'btn small danger', onclick: () => confirmDialog('Delete camera', `Delete "${cam.name}"? This cannot be undone.`, 'Delete', async () => { await api('DELETE', '/api/cameras/' + cam.id); await reload(); }) }, 'Delete'))))))
        : h('div', { class: 'table-empty' }, 'No cameras in this site yet.')));
  }
  await reload();
  if (!main.isConnected) return;
  timer = setInterval(async () => {
    if (document.hidden || document.querySelector('dialog[open]')) return;
    try { status = await getStatus(); draw(); } catch { /* next tick */ }
  }, 5000);
}

function maskUrl(url) {
  try { const u = new URL(url); if (u.password) u.password = '••••'; return decodeURI(u.href); } catch { return url; }
}

// ---------- sites ----------
async function sitesView(main) {
  const body = h('div', {});
  main.replaceChildren(body);
  const fields = [
    { name: 'name', label: 'Site name', required: true, placeholder: 'Car Park A' },
  ];
  async function reload() {
    const groups = await api('GET', '/api/groups');
    body.replaceChildren(
      pageHead('Sites', `A site groups up to ${state.maxCams} cameras at one location`,
        isAdmin() && h('button', { class: 'btn primary', onclick: () => formDialog('Add site', fields, {}, async (v) => { await api('POST', '/api/groups', v); toast('Site added.', 'ok'); await reload(); }, 'Add site') }, '+ Add site')),
      h('div', { class: 'table-wrap' }, groups.length
        ? h('table', { class: 'data-table' },
          h('thead', {}, h('tr', {}, ['Name', 'Cameras', ...(isAdmin() ? [''] : [])].map((t) => h('th', {}, t)))),
          h('tbody', {}, groups.map((g) => h('tr', {},
            h('td', {}, g.name),
            h('td', {}, `${g.cameraCount} / ${state.maxCams}`),
            isAdmin() && h('td', { class: 'actions' },
              h('button', { class: 'btn small', onclick: () => formDialog('Edit site', fields, g, async (v) => { await api('PUT', '/api/groups/' + g.id, v); await reload(); }) }, 'Edit'),
              h('button', { class: 'btn small danger', onclick: () => confirmDialog('Delete site', `Delete "${g.name}" and its ${g.cameraCount} camera(s)? This cannot be undone.`, 'Delete', async () => { await api('DELETE', '/api/groups/' + g.id); await reload(); }) }, 'Delete'))))))
        : h('div', { class: 'table-empty' }, isAdmin() ? `No sites yet. A site groups up to ${state.maxCams} cameras at one location.` : 'No sites are assigned to you yet.')));
  }
  await reload();
}

// ---------- users ----------
// The Access choices depend on the role. Values: live | recordings | both.
const ACCESS_OPTIONS = {
  viewer: [
    { value: 'live', label: 'Dashboard, live view' },
    { value: 'recordings', label: 'Dashboard, recordings' },
    { value: 'both', label: 'Dashboard, live view, recordings' },
  ],
  operator: [
    { value: 'live', label: 'Dashboard, live view, sites, cameras' },
    { value: 'both', label: 'Dashboard, live view, recordings, sites, cameras' },
  ],
  admin: [{ value: 'both', label: 'Everything (admins always have full access)' }],
};
// formDialog with the Access list following the chosen role.
function userDialog(title, fields, values, onSubmit, label) {
  const inputs = formDialog(title, fields, values, onSubmit, label);
  const role = inputs.role; const access = inputs.access;
  const sync = () => {
    const opts = ACCESS_OPTIONS[role.value] || ACCESS_OPTIONS.viewer;
    const prev = access.value;
    access.replaceChildren(...opts.map((o) => h('option', { value: o.value }, o.label)));
    // Keep the choice where it exists; recordings-only becomes "with recordings" for operators.
    access.value = opts.some((o) => o.value === prev) ? prev : prev === 'recordings' ? 'both' : opts[0].value;
    access.disabled = role.value === 'admin';
  };
  role.addEventListener('change', sync);
  sync();
  return inputs;
}
// What a non-admin may use: live view, recordings, or both.
function accessChip(u) {
  if (u.role === 'admin') return '';
  const style = 'margin-left:6px; white-space:nowrap';
  if (u.role === 'operator') return u.canRecordings ? h('span', { class: 'chip rec', style, title: 'Can play recordings from remote recorders' }, 'recordings') : '';
  const label = { live: 'live view', recordings: 'recordings', both: 'live view & recordings' }[u.access || (u.canRecordings ? 'both' : 'live')];
  return h('span', { class: `chip ${u.access === 'live' ? '' : 'rec'}`.trim(), style, title: 'What this viewer can use' }, label);
}

async function usersView(main) {
  const body = h('div', {});
  main.replaceChildren(body);
  async function reload() {
    const [users, groups] = await Promise.all([api('GET', '/api/users'), api('GET', '/api/groups')]);
    const fields = (isNew, rename) => [
      ...(isNew || rename ? [{ name: 'username', label: 'Username', required: true }] : []),
      { name: 'role', label: 'Role', type: 'select', options: [{ value: 'viewer', label: 'Viewer: watches only (live view and/or recordings, see Access)' }, { value: 'operator', label: 'Operator: also manages sites and cameras (see Access)' }, { value: 'admin', label: 'Admin: everything' }] },
      { name: 'access', label: 'Access', type: 'select', options: ACCESS_OPTIONS.viewer },
      { name: 'password', label: isNew ? 'Password' : 'New password (leave empty to keep)', type: 'password', required: isNew, hint: 'At least 8 characters' },
      { name: 'groupIds', label: 'Sites this user can access', type: 'checks', options: groups.map((g) => ({ value: g.id, label: g.name })), hint: 'Tick none to allow all sites. Admins always see all sites.' },
    ];
    const siteNames = (u) => (u.role === 'admin' || !u.groupIds.length ? 'All sites' : u.groupIds.map((id) => (groups.find((g) => g.id === id) || {}).name).filter(Boolean).join(', '));
    body.replaceChildren(
      pageHead('Users', 'Admins manage everything; operators also manage cameras; viewers only watch',
        h('button', { class: 'btn primary', onclick: () => userDialog('Add user', fields(true), { role: 'viewer', access: 'live' }, async (v) => { await api('POST', '/api/users', v); toast('User added.', 'ok'); await reload(); }, 'Add user') }, '+ Add user')),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'data-table' },
          h('thead', {}, h('tr', {}, ['Username', 'Role', 'Sites', ''].map((t) => h('th', {}, t)))),
          h('tbody', {}, users.map((u) => h('tr', {},
            h('td', {}, u.username, u.id === state.user.id ? h('span', { class: 'muted' }, '  (you)') : ''),
            h('td', {}, roleChip(u.role), accessChip(u), u.passkeys > 0 && h('span', { class: 'chip', style: 'margin-left:6px; white-space:nowrap', title: 'Passkeys: fingerprint, face or PIN of a device' }, `fingerprint ×${u.passkeys}`), u.devices > 0 && h('span', { class: 'chip', style: 'margin-left:6px; white-space:nowrap', title: 'Devices that sign in again without the password' }, `remembered ×${u.devices}`), u.mustChangePassword && h('span', { class: 'chip warn', style: 'margin-left:6px; white-space:nowrap', title: 'Must choose a new password at next sign-in' }, 'must change password')),
            h('td', { class: 'muted' }, siteNames(u)),
            h('td', { class: 'actions' },
              u.id !== state.user.id && h('button', { class: 'btn small', onclick: () => formDialog(`Reset password for ${u.username}`,
                [{ name: 'password', label: 'New password', type: 'password', required: true, hint: 'At least 8 characters. The user is signed out everywhere.' }], {},
                async (v) => { await api('PUT', '/api/users/' + u.id, { role: u.role, groupIds: u.groupIds, password: v.password }); toast(`Password changed for ${u.username}.`, 'ok'); },
                'Reset password') }, 'Reset password'),
              (u.devices > 0 || u.alarmPhones > 0) && h('button', { class: 'btn small', onclick: () => confirmDialog('Forget remembered devices', `Forget all ${u.devices} remembered devices of "${u.username}"${u.alarmPhones ? ` and turn off the alarm notifications of ${u.alarmPhones} phone(s)` : ''}? Use this for a lost or sold device. They need the password again.`, 'Forget', async () => { await api('DELETE', `/api/users/${u.id}/devices`); toast(`Remembered devices forgotten for ${u.username}.`, 'ok'); await reload(); }) }, 'Forget devices'),
              u.passkeys > 0 && h('button', { class: 'btn small', onclick: () => confirmDialog('Remove fingerprint sign-in', `Remove all ${u.passkeys} passkeys of "${u.username}"? Use this for a lost phone. The password keeps working.`, 'Remove', async () => { await api('DELETE', `/api/users/${u.id}/passkeys`); toast(`Fingerprint sign-in removed for ${u.username}.`, 'ok'); await reload(); }) }, 'Remove fingerprints'),
              h('button', { class: 'btn small', onclick: () => userDialog(`Edit ${u.username}`, fields(false, u.id !== state.user.id), u, async (v) => { await api('PUT', '/api/users/' + u.id, v); await reload(); }) }, 'Edit'),
              h('button', { class: 'btn small danger', disabled: u.id === state.user.id, onclick: () => confirmDialog('Delete user', `Delete "${u.username}"?`, 'Delete', async () => { await api('DELETE', '/api/users/' + u.id); await reload(); }) }, 'Delete'))))))));
  }
  await reload();
}

// ---------- recordings (remote Gundil Recorders) ----------
const fmtBytes = (n) => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

// Open a recorder's web page in a new tab, signed in through the portal
// (one-time link). The tab is opened first so pop-up blockers allow it.
async function openRecorder(r) {
  const w = window.open('about:blank', '_blank');
  try {
    const { url } = await api('POST', `/api/recorders/${r.id}/sso`);
    if (w) { w.opener = null; w.location.href = url; } else location.href = url;
  } catch (e) {
    if (w) w.close();
    toast(e.message, 'err');
  }
}

// The recorder's own admin password (for signing in on the recorder
// directly); set here, it needs no change at first sign-in.
function recorderAdminPassword(r) {
  formDialog(`Change admin password: ${r.name}`, [
    { name: 'password', label: 'New password for the recorder\'s admin account', type: 'password', required: true, hint: 'At least 8 characters. Used to sign in on the recorder directly (web page or command line); from the portal, Open recorder needs no password.' },
    { name: 'repeat', label: 'Repeat', type: 'password', required: true },
  ], {}, async (v) => {
    if (v.password.length < 8) throw new Error('Password must be at least 8 characters');
    if (v.password !== v.repeat) throw new Error('The two passwords do not match');
    await api('PUT', `/api/recorders/${r.id}/admin-password`, { password: v.password });
    toast(`${r.name}: admin password set.`, 'ok');
  }, 'Set password');
}

// One new admin password for every recorder in the list, set one by one;
// the dialog shows how each went.
function allAdminPasswordsDialog(recs) {
  const pw = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const repeat = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const rows = recs.map((r) => ({ rec: r, cell: h('td', {}, h('span', { class: 'muted' }, '-')) }));
  const err = h('div', { class: 'form-error', hidden: true });
  const go = h('button', { class: 'btn primary', type: 'submit' }, `Set on ${recs.length} recorder${recs.length > 1 ? 's' : ''}`);
  const close = h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close');
  let running = false;
  const chip = (cls, text) => h('span', { class: `chip ${cls}` }, text);
  const dlg = h('dialog', { class: 'wide' }, h('form', { method: 'dialog', onsubmit: async (e) => {
    e.preventDefault();
    err.hidden = true;
    const fail = (m) => { err.textContent = m; err.hidden = false; };
    if (pw.value.length < 8) return fail('Password must be at least 8 characters');
    if (pw.value !== repeat.value) return fail('The two passwords do not match');
    running = true; go.disabled = true; close.disabled = true; pw.disabled = true; repeat.disabled = true;
    let ok = 0;
    for (const row of rows) {
      row.cell.replaceChildren(h('span', { class: 'muted' }, 'Setting…'));
      try {
        await api('PUT', `/api/recorders/${row.rec.id}/admin-password`, { password: pw.value });
        ok++; row.cell.replaceChildren(chip('ok', 'set'));
      } catch (e2) { row.cell.replaceChildren(chip('err', 'failed'), ' ', h('small', { class: 'muted' }, e2.message)); }
    }
    pw.value = ''; repeat.value = '';
    running = false; close.disabled = false; go.hidden = true;
    toast(`Admin password set on ${ok} of ${rows.length} recorder${rows.length > 1 ? 's' : ''}.`, ok === rows.length ? 'ok' : 'err');
  } },
    h('h2', {}, 'Change admin password of all recorders'),
    h('p', { class: 'muted small' }, 'Sets the same new password for the admin account of every recorder below. It is used to sign in on a recorder directly (web page or command line); from the portal, Open recorder needs no password. A recorder that is offline keeps its old password: run this again when it is back.'),
    h('label', {}, 'New password', pw, h('small', { class: 'muted block' }, 'At least 8 characters.')),
    h('label', {}, 'Repeat', repeat),
    err,
    h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Recorder'), h('th', {}, 'Address'), h('th', {}, 'Result'))),
      h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, r.rec.name), h('td', { class: 'muted' }, maskUrl(r.rec.url || '')), r.cell))))),
    h('div', { class: 'form-actions' }, close, go)));
  dlg.addEventListener('cancel', (e) => { if (running) e.preventDefault(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  pw.focus();
}

// Windows: the setup program, served by the portal (admins only).
async function downloadWindowsSetup(btn) {
  btn.disabled = true;
  try {
    const res = await fetch('/api/recorder-windows-setup');
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Download failed (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    const a = h('a', { href: url, download: 'Gundil-Recorder-Setup.exe' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Run Gundil-Recorder-Setup.exe on the Windows PC, then add it here with the address it shows.', 'ok');
  } catch (e) { toast(e.message, 'err'); } finally { btn.disabled = false; }
}

// Windows: after the setup ran on the PC, add it by its address (pairing).
function addWindowsRecorderDialog(groups, onDone) {
  const inputs = formDialog('Add Windows recorder', [
    { name: 'groupId', label: 'Site', type: 'select', options: [{ value: '', label: 'Choose the site…' }, ...groups.map((g) => ({ value: g.id, label: g.name }))], hint: 'Only users with access to this site see its recordings. The recorder takes this site\'s cameras and name.' },
    { name: 'address', label: 'IP address of the Windows PC', required: true, placeholder: '192.168.1.50', hint: 'As shown at the end of the setup. Port 8090 is used unless you add another (192.168.1.50:8091).' },
  ], { groupId: '' }, async (v) => {
    const out = await api('POST', '/api/recorders/windows', v);
    toast(out.repaired ? `${out.name}: paired again; the portal uses its new access key.` : `${out.name} added. It takes this site's cameras within seconds.`, 'ok');
    if (out.warning) toast(out.warning, 'err');
    onDone(out);
  }, 'Check and add');
  inputs.address.inputMode = 'decimal';
}

// Edit an existing recorder (recorders are added with Install recorder).
function recorderDialog(rec, groups, onSaved) {
  const fields = [
    { name: 'groupId', label: 'Site', type: 'select', options: [{ value: '', label: 'Choose the site…' }, ...groups.map((g) => ({ value: g.id, label: g.name }))], hint: 'Every recorder belongs to one site: only users with access to that site see its recordings. The recorder is shown under the site\'s name, and its own site name (sign-in and Storage pages) is set to it.' },
    { name: 'url', label: 'Recorder address', required: true, placeholder: '192.168.10.20', hint: 'IP address or host name of the recorder at the site. Port 8090 is used unless you add another (192.168.10.20:8091), and https:// if the recorder serves HTTPS.' },
    { name: 'insecureTls', label: 'HTTPS with a self-signed certificate (do not check the certificate)', type: 'checkbox' },
    { name: 'skipCheck', label: 'Save even if the recorder cannot be reached right now', type: 'checkbox' },
  ];
  formDialog(`Edit ${rec.name}`, fields, { ...rec, key: '' }, async (v) => {
    const out = await api('PUT', `/api/recorders/${rec.id}`, v);
    toast('Recorder saved.', 'ok');
    if (out.warning) toast(out.warning, 'err');
    await onSaved();
  }, 'Save');
}

// Admins: install Gundil Recorder on a new site machine over SSH. The
// password goes to the portal server for this installation only.
function installRecorderDialog(groups, onDone) {
  const inputs = formDialog('Install recorder (Linux, Raspberry Pi, Orange Pi, OpenWrt)', [
    { name: 'groupId', label: 'Site', type: 'select', options: [{ value: '', label: 'Choose the site…' }, ...groups.map((g) => ({ value: g.id, label: g.name }))], hint: 'Every recorder belongs to one site: only users with access to that site see its recordings. The recorder is shown under the site\'s name, and its own site name (sign-in and Storage pages) is set to it.' },
    { name: 'target', label: 'SSH sign-in', required: true, placeholder: 'pi@192.168.10.20', hint: 'user@address of the site machine: Linux (also Raspberry Pi, Orange Pi; a user who may use sudo, or root) or OpenWrt (root). The portal server must reach it over SSH, for example over the site\'s VPN. For a Windows PC, use the Windows installer instead.' },
    { name: 'password', label: 'SSH password', type: 'password', required: true, hint: 'Used once for this installation (and for sudo on Linux). It is not saved.' },
    { name: 'sshPort', label: 'SSH port', type: 'number', placeholder: '22' },
    { name: 'recordingsDir', label: 'Recordings folder (optional)', placeholder: '/mnt/usb/recordings or D:\\Recordings', hint: 'Usually a USB disk, SD card or second disk. Empty: a folder in the recorder\'s data folder; you can change it later.' },
    { name: 'port', label: 'Recorder port', type: 'number', placeholder: '8090' },
  ], { groupId: '' }, async (v) => {
    const job = await api('POST', '/api/recorder-installs', v);
    inputs.password.value = '';
    const site = groups.find((g) => g.id === v.groupId);
    installProgress(job, site ? site.name : v.target.split('@').pop(), onDone);
  }, 'Install');
  inputs.password.autocomplete = 'off';
}

function installProgress(job, name, onDone) {
  const state = h('div', {}, h('span', { class: 'chip warn' }, 'installing'), ` on ${job.target}. Installing Python and ffmpeg can take several minutes.`);
  const log = h('pre', { class: 'install-log' }, '');
  const result = h('div', {});
  const close = h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close');
  const dlg = h('dialog', { class: 'wide' }, h('form', { onsubmit: (e) => e.preventDefault() },
    h('h2', {}, `Installing ${name}`), state, log, result, h('div', { class: 'form-actions' }, close)));
  let open = true;
  let added = null;
  dlg.addEventListener('close', () => { open = false; dlg.remove(); onDone(added); });
  document.body.append(dlg);
  dlg.showModal();
  const show = (j) => {
    const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    log.textContent = j.log || 'Connecting…';
    if (atEnd) log.scrollTop = log.scrollHeight;
  };
  (async () => {
    let j = job;
    while (open && j.state === 'running') {
      show(j);
      await new Promise((ok) => setTimeout(ok, 2000));
      try { j = await api('GET', `/api/recorder-installs/${job.id}`); } catch (e) { state.replaceChildren(h('span', { class: 'chip err' }, 'error'), ' ', e.message); }
    }
    if (!open) return;
    show(j);
    if (j.state === 'done') {
      added = j.result.recorder;
      state.replaceChildren(h('span', { class: 'chip ok' }, j.result.reinstalled ? 'reinstalled' : 'installed'),
        j.result.reinstalled
          ? ` ${name} is reinstalled. The portal now uses the new access key${j.result.oldKeyRevoked ? ', and the old key was revoked on the recorder' : ''}.`
          : ` ${name} is installed and added to the portal.`);
      result.replaceChildren(
        j.result.warning ? h('div', { class: 'form-error' }, j.result.warning) : '',
        h('div', { class: 'card-note' },
          h('strong', {}, 'Next: '), 'the recorder records this site\'s cameras from the Cameras page; it takes them over within seconds. ',
          'Open recorder signs you in to its web page from here, without a password. ',
          'To sign in on the recorder directly, set its admin password in Settings → Recorders (Change admin password).',
          h('div', { class: 'card-note-actions' },
            h('button', { class: 'btn primary', type: 'button', onclick: () => openRecorder(added) }, 'Open recorder ↗'))));
      toast(`${name} installed.`, 'ok');
    } else {
      state.replaceChildren(h('span', { class: 'chip err' }, 'failed'), ' ', j.error || 'The installation failed.');
      toast(`Installing ${name} failed.`, 'err');
    }
  })();
}

// After a recorder accepted an update: wait until it runs the new build.
// 'ok' | 'rolled_back' | 'timeout' | 'cancelled'.
async function waitForRecorderBuild(id, build, isAlive = () => true) {
  const until = Date.now() + 180000;
  while (Date.now() < until) {
    await new Promise((ok) => setTimeout(ok, 3000));
    if (!isAlive()) return 'cancelled';
    let info;
    try { info = await api('GET', `/api/recorders/${id}/info`); } catch { continue; }
    if (info.build === build) return 'ok';
    if (info.update && info.update.state === 'rolled_back' && info.update.build === build) return 'rolled_back';
  }
  return 'timeout';
}

// Why a recorder cannot be updated from the portal, or '' if it can.
function updateProblem(info) {
  if (!info.build) return 'Runs a version that cannot be updated from the portal: update it once with recorder/deploy.sh.';
  if (!info.can_update) return 'Its access key may not install software updates (on the recorder: Portal access, tick "Can update software").';
  if (!info.self_update) return 'Not started by its service: update it with recorder/deploy.sh.';
  return '';
}

// After an update: the recorder keeps only the portal's key. Returns how
// many old keys were revoked (0 when it cannot: shown as a toast).
async function revokeOldKeys(r) {
  try { return (await api('POST', `/api/recorders/${r.id}/revoke-other-keys`)).revoked || 0; } catch (e) {
    toast(`${r.name}: old access keys were not revoked. ${e.message}`, 'err');
    return 0;
  }
}

// Admins: check every recorder and update all that run another build.
async function updateAllDialog(recs, onDone) {
  const sw = await api('GET', '/api/recorder-software');
  if (sw.error) throw new Error(sw.error);
  const rows = recs.map((r) => ({ rec: r, info: null, cell: h('td', {}, h('span', { class: 'muted' }, 'Checking…')), version: h('td', { class: 'muted' }, '…') }));
  const chip = (cls, text) => h('span', { class: `chip ${cls}` }, text);
  const set = (row, ...kids) => row.cell.replaceChildren(...kids.filter(Boolean));
  const summary = h('div', { class: 'muted' }, `The portal has recorder version ${sw.version} (build ${sw.build}). Each recorder checks the new version, then restarts: recording pauses for about 10 seconds. A recorder whose new version does not start goes back to its current one by itself.`);
  const go = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'Update');
  const close = h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close');
  let running = false;
  let open = true;
  const dlg = h('dialog', { class: 'wide' }, h('form', { method: 'dialog', onsubmit: (e) => e.preventDefault() },
    h('h2', {}, 'Update all recorders'), summary,
    h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Recorder'), h('th', {}, 'Version'), h('th', {}, 'Status'))),
      h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, r.rec.name), r.version, r.cell))))),
    h('div', { class: 'form-actions' }, close, go)));
  dlg.addEventListener('cancel', (e) => { if (running) e.preventDefault(); });
  dlg.addEventListener('close', () => { open = false; dlg.remove(); onDone(); });
  document.body.append(dlg);
  dlg.showModal();

  await Promise.all(rows.map(async (row) => {
    try { row.info = await api('GET', `/api/recorders/${row.rec.id}/info`); } catch (e) { set(row, chip('err', 'offline'), ' ', e.message); return; }
    row.version.textContent = row.info.build ? `${row.info.version} (${row.info.build})` : row.info.version || '?';
    if (row.info.build === sw.build) return set(row, chip('ok', 'up to date'));
    const problem = updateProblem(row.info);
    if (problem) return set(row, chip('warn', 'cannot update'), ' ', h('small', { class: 'muted' }, problem));
    row.todo = true;
    set(row, chip('warn', 'update available'));
  }));
  const todo = rows.filter((r) => r.todo);
  if (!todo.length) { go.hidden = true; return; }
  go.disabled = false;
  go.textContent = `Update ${todo.length} recorder${todo.length > 1 ? 's' : ''}`;
  go.onclick = async () => {
    running = true;
    go.disabled = true; close.disabled = true;
    let ok = 0;
    // A few at a time; each upload is the whole program (about 50 kB).
    const queue = [...todo];
    const worker = async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        set(row, h('span', { class: 'muted' }, 'Installing…'));
        try {
          const r = await api('POST', `/api/recorders/${row.rec.id}/update`);
          if (!r.restarting) {
            ok++;
            const n = await revokeOldKeys(row.rec);
            set(row, chip('ok', 'up to date'), n ? h('small', { class: 'muted' }, ` ${n} old access key(s) revoked`) : '');
            continue;
          }
          set(row, h('span', { class: 'muted' }, 'Restarting…'));
          const result = await waitForRecorderBuild(row.rec.id, sw.build, () => open);
          if (result === 'ok') {
            ok++; row.version.textContent = `${sw.version} (${sw.build})`;
            const n = await revokeOldKeys(row.rec);
            set(row, chip('ok', 'updated'), n ? h('small', { class: 'muted' }, ` ${n} old access key(s) revoked`) : '');
          }
          else if (result === 'rolled_back') set(row, chip('err', 'failed'), ' ', h('small', { class: 'muted' }, 'The new version did not start; the recorder went back to its previous version.'));
          else if (result === 'timeout') set(row, chip('err', 'no answer'), ' ', h('small', { class: 'muted' }, 'Did not come back with the new version within 3 minutes. Check the recorder.'));
        } catch (e) { set(row, chip('err', 'failed'), ' ', h('small', { class: 'muted' }, e.message)); }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    running = false;
    close.disabled = false;
    go.hidden = true;
    toast(`Updated ${ok} of ${todo.length} recorder(s).`, ok === todo.length ? 'ok' : 'err');
  };
}

async function recordingsView(main) {
  const body = h('div', {});
  main.replaceChildren(body);
  let recs = [];
  let alive = true;
  let statusTimer = null;
  cleanup = () => { alive = false; clearInterval(statusTimer); const v = body.querySelector('video'); if (v) { v.pause(); v.removeAttribute('src'); v.load(); } };

  async function reload() {
    recs = await api('GET', '/api/recorders');
    if (!alive) return;
    clearInterval(statusTimer);
    let recId = prefs.get('recorder', '');
    if (!recs.some((r) => r.id === recId)) recId = recs.length ? recs[0].id : '';
    const rec = recs.find((r) => r.id === recId);
    // Adding, editing and removing recorders: Settings → Recorders.
    const adminButtons = isAdmin() ? [h('a', { class: 'btn', href: '#/settings' }, 'Manage recorders')] : [];
    // Site (recorder), with the camera and day selectors on the right.
    const recSel = h('select', { 'aria-label': 'Site', disabled: recs.length < 2, onchange: (e) => { prefs.set('recorder', e.target.value); reload(); } },
      recs.map((r) => h('option', { value: r.id, selected: r.id === recId }, r.name)));
    if (!rec) {
      body.replaceChildren(pageHead('Recordings', 'Recorded at remote sites by Gundil Recorder', ...adminButtons),
        h('div', { class: 'table-empty rec-side' }, isAdmin()
          ? 'No recorders yet. Set one up in Settings → Recorders → Install recorder: it installs Gundil Recorder at a site over SSH and adds it here.'
          : 'No recorders are available to you.'));
      return;
    }
    const statusLine = h('div', { class: 'rec-status muted' }, 'Connecting to the recorder…');
    const showStatus = (st) => {
      const recording = st.cameras.filter((c) => c.status.state === 'recording').length;
      statusLine.replaceChildren(h('span', { class: 'chip ok' }, 'online'), ` ${st.site_name} · ${recording} of ${st.cameras.filter((c) => c.enabled).length} cameras recording`,
        st.disk ? ` · ${st.disk.free_percent}% disk free (${fmtBytes(st.disk.free)})` : '',
        st.storage_error ? h('span', { class: 'chip warn', style: 'margin-left:8px' }, st.storage_error) : '');
    };
    const camSel = h('select', { 'aria-label': 'Camera' });
    const daySel = h('select', { 'aria-label': 'Day' });
    const list = h('div', { class: 'rec-list' });
    const video = h('video', { controls: true, playsInline: true, preload: 'metadata' });
    const caption = h('div', { class: 'muted' }, 'Pick a recording on the right.');
    const dl = h('a', { class: 'btn small', hidden: true }, 'Download');
    let files = []; let current = -1;
    const base = `/api/recorders/${rec.id}`;
    const camName = () => (camSel.selectedOptions[0] || {}).textContent || '';
    const play = (i) => {
      current = i; const f = files[i];
      const src = `${base}/video/${encodeURIComponent(camSel.value)}/${encodeURIComponent(f.file)}`;
      video.src = src; video.play().catch(() => {});
      caption.textContent = `${camName()} · ${f.start.replace('T', ' ')} – ${f.end.slice(11)}${f.in_progress ? ' (still recording)' : ''}`;
      dl.href = `${src}?download=1`; dl.hidden = false;
      list.querySelectorAll('button').forEach((b, j) => b.classList.toggle('active', j === i));
    };
    video.addEventListener('ended', () => { if (current + 1 < files.length) play(current + 1); });
    const loadFiles = async () => {
      files = daySel.value ? await api('GET', `${base}/files/${encodeURIComponent(camSel.value)}?date=${daySel.value}`) : [];
      current = -1;
      list.replaceChildren(...(files.length ? files.map((f, i) => h('button', { onclick: () => play(i) },
        h('span', {}, `${f.start.slice(11, 16)} – ${f.end.slice(11, 16)}`),
        h('span', { class: 'muted' }, f.in_progress ? 'recording' : fmtBytes(f.size)))) : [h('p', { class: 'muted' }, 'No recordings on this day.')]));
    };
    const loadDays = async () => {
      prefs.set('recCamera', camSel.value);
      const days = camSel.value ? await api('GET', `${base}/days/${encodeURIComponent(camSel.value)}`) : [];
      daySel.replaceChildren(...days.map((d) => h('option', { value: d.date }, `${d.date} (${d.count} files)`)));
      await loadFiles();
    };
    camSel.onchange = () => loadDays().catch((e) => toast(e.message, 'err'));
    daySel.onchange = () => loadFiles().catch((e) => toast(e.message, 'err'));
    body.replaceChildren(
      pageHead('Recordings', 'Recorded at remote sites by Gundil Recorder'),
      statusLine,
      h('div', { class: 'rec-player' },
        h('div', {}, video, h('div', { class: 'rec-caption' }, caption, dl)),
        h('div', { class: 'rec-side' }, h('div', { class: 'rec-filters' }, ...adminButtons, recSel, camSel, daySel), list)));
    try {
      const [st, info] = await Promise.all([api('GET', `${base}/status`), api('GET', `${base}/info`)]);
      if (!alive) return;
      showStatus(st);
      // Keep the status line (online, cameras recording, disk free) current.
      statusTimer = setInterval(() => {
        if (document.hidden) return;
        api('GET', `${base}/status`).then((s) => { if (alive) showStatus(s); })
          .catch((e) => { if (alive) statusLine.replaceChildren(h('span', { class: 'chip err' }, 'offline'), ' ', e.message); });
      }, 10000);
      const wanted = prefs.get('recCamera', '');
      // Recordings are addressed by folder (older recorders: the camera id).
      camSel.replaceChildren(...info.cameras.map((c) => { const v = c.folder || c.id; return h('option', { value: v, selected: v === wanted }, c.name); }));
      if (!info.cameras.length) list.replaceChildren(h('p', { class: 'muted' }, 'This recorder has no cameras yet.'));
      else await loadDays();
    } catch (e) {
      if (!alive) return;
      statusLine.replaceChildren(h('span', { class: 'chip err' }, 'offline'), ' ', e.message);
    }
  }
  await reload();
}

// ---------- activity log ----------
// Names the portal itself writes in the log (automations, recorder updates).
const SYSTEM_NAMES = ['portal', 'automatic'];
async function activityView(main) {
  const PAGE = 100;
  let user = '';
  let rows = [];
  let total = 0;
  const body = h('div', {});
  main.replaceChildren(body);
  const when = (t) => new Date(t).toLocaleString([], { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  async function load(more) {
    const r = await api('GET', `/api/activity?limit=${PAGE}&offset=${more ? rows.length : 0}&user=${encodeURIComponent(user)}`);
    if (!main.isConnected) return;
    rows = more ? rows.concat(r.entries) : r.entries;
    total = r.total;
    const names = r.users.includes(user) || !user ? r.users : [user, ...r.users];
    body.replaceChildren(
      pageHead('Activity Log', 'Sign-ins, live viewing and every change, newest first',
        h('select', { 'aria-label': 'Filter by user', onchange: (e) => { user = e.target.value; load(false); } },
          h('option', { value: '' }, 'All users'),
          // Accounts; the portal itself; and names that are no account (typed in a failed sign-in, deleted users).
          [['Accounts', names.filter((n) => (r.accounts || []).includes(n))],
            ['System (the portal itself)', names.filter((n) => SYSTEM_NAMES.includes(n) && !(r.accounts || []).includes(n))],
            ['Not accounts (failed sign-ins, deleted users)', names.filter((n) => !SYSTEM_NAMES.includes(n) && !(r.accounts || []).includes(n))]]
            .filter(([, list]) => list.length)
            .map(([label, list]) => h('optgroup', { label }, list.map((n) => h('option', { value: n, selected: n === user }, n))))),
        h('button', { class: 'btn', onclick: () => load(false) }, 'Refresh'),
        h('button', { class: 'btn danger', onclick: () => confirmDialog('Clear activity log', 'Delete every entry in the activity log, for all users? This cannot be undone.', 'Clear log', async () => { await api('DELETE', '/api/activity'); user = ''; toast('Activity log cleared'); await load(false); }) }, 'Clear log')),
      h('div', { class: 'table-wrap' }, rows.length
        ? h('table', { class: 'data-table log' },
          h('thead', {}, h('tr', {}, ['Time', 'User', 'Activity', 'Details'].map((t) => h('th', {}, t)))),
          h('tbody', {}, rows.map((e) => h('tr', {},
            h('td', { class: 'muted' }, when(e.t)),
            h('td', {}, e.user, e.role ? [' ', roleChip(e.role)] : ''),
            h('td', {}, e.action === 'Failed sign-in' ? h('span', { class: 'chip err' }, e.action) : e.action),
            h('td', { class: 'muted detail' }, e.detail || '')))))
        : h('div', { class: 'table-empty' }, 'No activity recorded yet.')),
      h('div', { class: 'log-foot' },
        h('span', { class: 'muted' }, `Showing ${rows.length} of ${total}`),
        rows.length < total && h('button', { class: 'btn small', onclick: () => load(true) }, 'Load more')));
  }
  await load(false);
}

// ---------- settings ----------
async function settingsView(main) {
  const st = state.settings;
  const msg = h('span', { class: 'muted', role: 'status' });
  const f = {
    appName: h('input', { type: 'text', value: st.appName, required: true, maxLength: 40 }),
    defaultLayout: h('select', {}, state.layouts.map((l) => h('option', { value: l, selected: l === st.defaultLayout }, l))),
    rotateSeconds: h('input', { type: 'number', min: 0, max: 3600, value: st.rotateSeconds }),
    rtspTransport: h('select', {}, [['tcp', 'TCP (most reliable)'], ['udp', 'UDP (lowest latency)'], ['automatic', 'Automatic']].map(([v, l]) => h('option', { value: v, selected: v === st.rtspTransport }, l))),
    onDemand: h('input', { type: 'checkbox', checked: st.onDemand }),
    sessionHours: h('input', { type: 'number', min: 1, max: 720, value: st.sessionHours }),
    idleMinutes: h('input', { type: 'number', min: 0, max: 1440, value: st.idleMinutes }),
    rememberDays: h('input', { type: 'number', min: 0, max: 365, value: st.rememberDays ?? 30 }),
    autoUpdateRecorders: h('input', { type: 'checkbox', checked: st.autoUpdateRecorders !== false }),
  };
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
  main.replaceChildren(h('div', {},
    pageHead('Settings', 'Defaults for the live view and camera connections'),
    h('form', {
      class: 'card settings-form',
      onsubmit: async (e) => {
        e.preventDefault();
        msg.textContent = '';
        try {
          state.settings = await api('PUT', '/api/settings', {
            appName: f.appName.value, defaultLayout: f.defaultLayout.value, rotateSeconds: Number(f.rotateSeconds.value),
            rtspTransport: f.rtspTransport.value, onDemand: f.onDemand.checked, sessionHours: Number(f.sessionHours.value),
            idleMinutes: Number(f.idleMinutes.value), rememberDays: Number(f.rememberDays.value), autoUpdateRecorders: f.autoUpdateRecorders.checked,
          });
          render();
          toast('Settings saved.', 'ok');
        } catch (err) { msg.textContent = err.message; }
      },
    },
    field('Dashboard name', f.appName),
    field('Default live layout', f.defaultLayout, 'Columns x rows. Each user can still switch layouts on the Live page.'),
    field('Auto-rotate pages (seconds)', f.rotateSeconds, '0 turns it off. Default for the Live page.'),
    field('RTSP transport to cameras', f.rtspTransport),
    h('label', { class: 'check' }, f.onDemand, h('span', {}, 'Connect to a camera only while someone is watching it')),
    h('small', { class: 'muted' }, 'Saves bandwidth. When off, every enabled camera stays connected and opens faster.'),
    field('Sign-in session length (hours)', f.sessionHours, 'Users must sign in again after this long, active or not.'),
    field('Sign out after inactivity (minutes)', f.idleMinutes, 'Signs users out when there is no mouse, keyboard or touch input. 0 turns it off; use 0 for unattended wall displays. Otherwise 5-1440.'),
    field('Remember devices (days)', f.rememberDays, 'With "Remember this device" at sign-in, a device signs in again without the password for this many days after its last use. 0 turns it off. 1-365, default 30. After the inactivity sign-out, "Continue as ..." signs in again with one click.'),
    h('label', { class: 'check' }, f.autoUpdateRecorders, h('span', {}, 'Update recorders automatically')),
    h('small', { class: 'muted' }, 'When this portal has a newer recorder program, it installs it on each recorder by itself (checked every 10 minutes). A recorder goes back to its old version if the new one fails.'),
    h('div', { class: 'form-actions' }, msg, h('button', { class: 'btn primary', type: 'submit' }, 'Save settings'))),
    brandingSection(),
    portalUpdateSection(),
    localHttpsSection(),
    recorderSection,
    backupSection()));
  cleanup = () => { clearTimeout(portalUpdateTimer); };
  loadRecorderSection();
}

// ---------- Settings → HTTPS on the local network ----------
function localHttpsSection() {
  const sec = h('section', { class: 'card settings-section', hidden: true });
  fetch('/api/https/local-ca').then((r) => r.json()).then((info) => {
    if (!info.available) return;
    sec.hidden = false;
    sec.append(
      h('h2', {}, 'HTTPS on the local network'),
      h('p', { class: 'muted small' }, `The local addresses (LOCAL_HOSTS) use this portal's own certificate${info.domain ? `; ${info.domain} uses Let's Encrypt` : ''}. Browsers warn once on each device. To stop the warning, install the certificate on the device. Talking through cameras needs https:// (not http://), with or without it.`),
      h('div', { class: 'settings-actions' }, h('a', { class: 'btn primary', href: '/api/https/local-ca.crt', download: 'gundil-nvr-local.crt' }, 'Download certificate')),
      h('p', { class: 'muted small' }, 'SHA-256 fingerprint: ', h('code', {}, info.fingerprint), `. Valid until ${new Date(info.validTo).toLocaleDateString()}.`),
      caSteps());
  }).catch(() => {});
  return sec;
}

// ---------- Settings → Portal updates ----------
// The server installs new releases by itself (scripts/self-update.sh: once an
// hour, or within a minute of "Check for updates now").
let portalUpdateTimer = null;
function portalUpdateSection() {
  const sec = h('section', { class: 'card settings-section' });
  const startVersion = { v: null };
  let waiting = false;           // asked: show progress until the check is done
  let since = 0;
  function draw(u, note) {
    const s = u.status;
    if (startVersion.v == null) startVersion.v = u.version;
    const chip = waiting ? h('span', { class: 'chip warn' }, 'checking')
      : !s ? null
        : s.state === 'ok' ? h('span', { class: 'chip ok' }, 'up to date')
          : s.state === 'available' ? h('span', { class: 'chip warn' }, `version ${s.latest} available`)
            : s.state === 'updating' ? h('span', { class: 'chip warn' }, 'updating')
              : s.state === 'off' ? h('span', { class: 'chip' }, 'off')
                : h('span', { class: 'chip err' }, s.state);
    const btn = h('button', { class: 'btn primary', type: 'button', disabled: waiting || !u.canRequest || (s && s.state === 'off') }, s && s.state === 'available' ? 'Update now' : 'Check for updates now');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/portal-update');
        waiting = true;
        since = Date.now();
        draw(r);
        poll();
      } catch (err) { toast(err.message, 'err'); btn.disabled = false; }
    });
    sec.replaceChildren(
      h('h2', {}, 'Portal updates'),
      h('p', {}, `Version ${u.version} `, chip),
      note ? h('p', { class: 'small' }, note)
        : s ? h('p', { class: 'muted small' }, s.message, ` Last check: ${new Date(s.checkedAt).toLocaleString()}.`)
          : h('p', { class: 'muted small' }, 'Automatic updates are not set up on this server yet. Deploy once with scripts/deploy.sh; it sets them up.'),
      h('div', { class: 'settings-actions' }, btn),
      h('p', { class: 'muted small' }, 'The server looks for a new release every hour and installs it by itself; the button does it now (within about a minute). If the new version does not start, the server goes back to this one. Recorders then take the new recorder program (Update recorders automatically).'));
  }
  // After a click: until the check is done, or the portal restarted into a new version.
  function poll() {
    clearTimeout(portalUpdateTimer);
    if (!sec.isConnected) return;
    portalUpdateTimer = setTimeout(async () => {
      try {
        const u = await api('GET', '/api/portal-update');
        if (u.version !== startVersion.v) { toast(`Portal updated to version ${u.version}. Reloading …`, 'ok'); setTimeout(() => location.reload(), 1500); return; }
        const done = !u.requested && u.status && new Date(u.status.checkedAt).getTime() >= since - 5000 && u.status.state !== 'updating';
        if (done || Date.now() - since > 15 * 60 * 1000) { waiting = false; draw(u); return; }
        draw(u, u.status && u.status.state === 'updating' ? `${u.status.message} The portal restarts at the end; this page reloads then.` : 'Asked the server. It checks within about a minute …');
      } catch {
        draw({ version: startVersion.v, status: null, canRequest: false }, 'The portal is restarting with the new version …');
      }
      poll();
    }, 5000);
  }
  api('GET', '/api/portal-update').then((u) => {
    if (u.requested) { waiting = true; since = new Date(u.requested).getTime(); poll(); }
    draw(u);
  }).catch((e) => sec.append(h('p', { class: 'muted small' }, e.message)));
  return sec;
}

// ---------- Settings → Logo and icon ----------
// The browser turns the chosen images into PNG files of fixed sizes; the
// portal only checks and keeps them.
const LOGO_MAX = { w: 1024, h: 256, bytes: 400 * 1024 };

async function loadImage(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}
// Width and height of an image; an SVG without a size gets 512 wide.
function imageSize(img) {
  const w = img.naturalWidth || 512;
  const hgt = img.naturalHeight || Math.round(w / 4);
  return { w, h: hgt };
}
// The logo as a PNG data URL: at most 1024×256, and small enough to keep.
function logoPng(img, isSvg) {
  const { w, h: hh } = imageSize(img);
  let scale = Math.min(LOGO_MAX.w / w, LOGO_MAX.h / hh);
  if (!isSvg) scale = Math.min(1, scale);
  for (;;) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(hh * scale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/png');
    if (url.length * 0.75 < LOGO_MAX.bytes || c.width < 64) return url;
    scale *= 0.8;
  }
}
// A square icon of `size` pixels from an image: the whole image, its left
// square or its center square, on a background color (or transparent).
function iconPng(img, size, part, bg) {
  const { w, h: hh } = imageSize(img);
  let sx = 0, sy = 0, sw = w, sh = hh;
  if (part !== 'whole') {
    const side = Math.min(w, hh);
    sw = sh = side;
    sx = part === 'left' ? 0 : (w - side) / 2;
    sy = (hh - side) / 2;
  }
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (bg) { g.fillStyle = bg; g.fillRect(0, 0, size, size); }
  const pad = bg ? size * 0.1 : 0;
  const scale = Math.min((size - 2 * pad) / sw, (size - 2 * pad) / sh);
  const dw = sw * scale, dh = sh * scale;
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, sx, sy, sw, sh, (size - dw) / 2, (size - dh) / 2, dw, dh);
  return c.toDataURL('image/png');
}
// A "Browse…" button with a hidden file input; onFile(file).
function browseButton(label, onFile) {
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml', hidden: true });
  input.addEventListener('change', () => { if (input.files[0]) onFile(input.files[0]); input.value = ''; });
  return h('span', {}, input, h('button', { class: 'btn', type: 'button', onclick: () => input.click() }, label));
}

function brandingSection() {
  const b = state.branding;
  const sec = h('section', { class: 'card settings-section' });
  const msg = h('span', { class: 'muted', role: 'status' });
  // The images now chosen, and the logo image the icon is made from.
  let logoUrl = null; // new logo (PNG data URL), null = unchanged
  let logoImg = null; // the logo as an image (new or current)
  let iconImg = null; // another image for the icon
  let changed = false;
  const logoPreview = h('img', { class: 'brand-preview-logo', alt: 'Logo', src: `/api/branding/logo?v=${b.v}` });
  const iconPreviews = [64, 32].map((s) => h('img', { class: 'brand-preview-icon', width: s, height: s, alt: `Icon ${s} px` }));
  const touchPreview = h('img', { class: 'brand-preview-touch', width: 60, height: 60, alt: 'Phone icon' });
  const iconFrom = h('select', {}, h('option', { value: 'logo' }, 'Made from the logo'), h('option', { value: 'image' }, 'Another image'));
  const part = h('select', {},
    h('option', { value: 'whole' }, 'The whole logo'),
    h('option', { value: 'left' }, 'The left square of the logo (the mark)'),
    h('option', { value: 'center' }, 'The center square of the logo'));
  const bg = h('input', { type: 'color', value: '#1e1e1d' });
  const clear = h('input', { type: 'checkbox' });
  const showName = h('input', { type: 'checkbox', checked: b.showName });
  const iconBrowse = browseButton('Browse…', async (file) => {
    try { iconImg = await fileImage(file); iconFrom.value = 'image'; changed = true; draw(); } catch (e) { msg.textContent = e.message; }
  });
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));

  async function fileImage(file) {
    if (file.size > 10 * 1024 * 1024) throw new Error('The image is too big (max 10 MB).');
    const url = URL.createObjectURL(file);
    try { return await loadImage(url); } catch { throw new Error('This file is not an image the browser can read.'); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
  // Icons from the current choices: { icon, touch } data URLs, or null.
  function icons() {
    const src = iconFrom.value === 'image' ? iconImg : logoImg;
    if (!src) return null;
    const p = iconFrom.value === 'image' ? 'whole' : part.value;
    return {
      icon: iconPng(src, 256, p, clear.checked ? '' : bg.value),
      // A phone home-screen icon cannot be transparent.
      touch: iconPng(src, 180, p, clear.checked ? '#ffffff' : bg.value),
    };
  }
  function draw() {
    part.disabled = iconFrom.value !== 'logo';
    iconBrowse.hidden = iconFrom.value !== 'image';
    const ic = icons();
    if (ic) {
      iconPreviews.forEach((p) => { p.src = ic.icon; });
      touchPreview.src = ic.touch;
    } else {
      iconPreviews.forEach((p) => { p.src = `/api/branding/icon?v=${b.v}`; });
      touchPreview.src = `/api/branding/touch-icon?v=${b.v}`;
    }
  }
  for (const el of [iconFrom, part, bg, clear]) el.addEventListener('input', () => { changed = true; draw(); });
  showName.addEventListener('change', () => { changed = true; });

  const logoBrowse = browseButton('Browse…', async (file) => {
    msg.textContent = '';
    try {
      const img = await fileImage(file);
      logoUrl = logoPng(img, file.type === 'image/svg+xml');
      logoImg = await loadImage(logoUrl);
      logoPreview.src = logoUrl;
      iconFrom.value = 'logo';
      changed = true;
      draw();
    } catch (e) { msg.textContent = e.message; }
  });

  async function save() {
    msg.textContent = '';
    if (!changed) { msg.textContent = 'Nothing changed.'; return; }
    const body = { showName: showName.checked };
    if (logoUrl) body.logo = logoUrl;
    const ic = icons();
    if (ic && (logoUrl || iconImg || b.custom)) Object.assign(body, ic);
    try {
      state.branding = await api('PUT', '/api/branding', body);
      applyIcons();
      toast('Logo and icon saved.', 'ok');
      render();
    } catch (e) { msg.textContent = e.message; }
  }
  function reset() {
    confirmDialog('Use the Gundil logo', 'Remove the custom logo and icon, and use the Gundil logo and icon again?', 'Use the Gundil logo', async () => {
      state.branding = await api('DELETE', '/api/branding');
      applyIcons();
      toast('The Gundil logo is back.', 'ok');
      render();
    });
  }

  sec.append(
    h('h2', {}, 'Logo and icon'),
    h('p', { class: 'muted small' }, 'Your own logo on the top bar and the sign-in page, and your own icon in the browser tab and on phone home screens. PNG, JPEG, WebP, GIF or SVG. The logo is made at most 1024×256 pixels. Everyone sees the change at the next page load.'),
    h('div', { class: 'field' }, h('span', {}, 'Logo'), h('div', { class: 'brand-logo-row' }, h('div', { class: 'brand-preview-bar' }, logoPreview), logoBrowse)),
    h('label', { class: 'check' }, showName, h('span', {}, 'Show the dashboard name next to a custom logo')),
    h('div', { class: 'brand-icon-grid' },
      field('Icon', iconFrom),
      h('div', { class: 'field' }, h('span', {}, 'Icon image'), h('div', { class: 'brand-icon-src' }, part, iconBrowse))),
    h('div', { class: 'brand-icon-grid' },
      field('Icon background', bg),
      h('label', { class: 'check brand-clear' }, clear, h('span', {}, 'Transparent (browser tab; the phone icon gets white)'))),
    h('div', { class: 'field' }, h('span', {}, 'Icon preview'), h('div', { class: 'brand-icons' }, ...iconPreviews, touchPreview)),
    h('div', { class: 'form-actions' }, msg,
      b.custom || b.customIcon ? h('button', { class: 'btn', type: 'button', onclick: reset }, 'Use the Gundil logo') : null,
      h('button', { class: 'btn primary', type: 'button', onclick: save }, 'Save logo and icon')));

  // The icon is made from the current logo until another one is chosen.
  loadImage(`/api/branding/logo?v=${b.v}`).then((img) => { if (!logoImg) logoImg = img; if (b.custom) draw(); }).catch(() => {});
  draw();
  return sec;
}

// ---------- Settings → Backup ----------
function backupSection() {
  const dl = h('button', { class: 'btn primary', type: 'button', onclick: () => backupDownloadDialog() }, 'Download backup');
  const restore = h('button', { class: 'btn danger', type: 'button', onclick: () => restoreDialog() }, 'Restore backup');
  return h('section', { class: 'card settings-section' },
    h('h2', {}, 'Backup'),
    h('p', { class: 'muted small' }, 'Everything in this portal in one file: users, sites, cameras, settings, recorders with their access keys, the activity log, and each recorder\'s own settings (cameras, storage, admin account, portal keys). Not the recordings: they stay on the recorders. The file is encrypted with a password you choose; without it the file cannot be opened, and it is not stored anywhere.'),
    h('div', { class: 'settings-actions' }, dl, restore));
}

function backupDownloadDialog() {
  formDialog('Download backup', [
    { name: 'password', label: 'Backup password', type: 'password', required: true, hint: 'At least 8 characters. You need it to restore this backup: keep it safe, it cannot be recovered.' },
    { name: 'repeat', label: 'Repeat', type: 'password', required: true },
  ], {}, async (v) => {
    if (v.password.length < 8) throw new Error('The backup password must be at least 8 characters');
    if (v.password !== v.repeat) throw new Error('The two passwords do not match');
    const res = await fetch('/api/backup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'camwall' }, body: JSON.stringify({ password: v.password }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Backup failed (${res.status})`);
    const name = (/filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '') || [])[1] || 'gundil-backup.spbak';
    let missing = [];
    try { missing = JSON.parse(decodeURIComponent(res.headers.get('x-backup-missing') || '%5B%5D')); } catch { /* none */ }
    const url = URL.createObjectURL(await res.blob());
    const a = h('a', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`Backup downloaded: ${name}.`, 'ok');
    if (missing.length) toast(`Without these recorders' own settings: ${missing.join('; ')}`, 'err');
  }, 'Download');
}

function restoreDialog() {
  const file = h('input', { type: 'file', accept: '.spbak' });
  const password = h('input', { type: 'password', autocomplete: 'off' });
  const withRecorders = h('input', { type: 'checkbox' });
  const confirmInput = h('input', { type: 'text', autocomplete: 'off', spellcheck: false });
  const info = h('div', {});
  const error = h('div', { class: 'form-error', role: 'alert' });
  const check = h('button', { class: 'btn', type: 'button' }, 'Check backup');
  const go = h('button', { class: 'btn danger', type: 'submit', disabled: true }, 'Restore');
  let data = null; let summary = null;
  const readFile = () => new Promise((resolve, reject) => {
    const f = file.files[0];
    if (!f) return reject(new Error('Choose a backup file'));
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsDataURL(f);
  });
  const reset = () => { summary = null; go.disabled = true; info.replaceChildren(); };
  file.onchange = reset; password.oninput = reset;
  check.onclick = async () => {
    error.textContent = ''; reset(); check.disabled = true;
    try {
      data = await readFile();
      summary = await api('POST', '/api/backup/inspect', { password: password.value, file: data });
      info.replaceChildren(h('div', { class: 'card', style: 'padding:10px 12px' },
        h('div', {}, h('b', {}, 'Made '), new Date(summary.created).toLocaleString()),
        h('div', {}, `${summary.users} users · ${summary.sites} sites · ${summary.cameras} cameras · ${summary.recorders} recorders · ${summary.activity} activity entries`),
        h('div', { class: 'muted small' }, `Recorder settings in it: ${summary.recorderConfigs} of ${summary.recorders}${summary.recordersMissing.length ? ` (missing: ${summary.recordersMissing.map((m) => m.name).join(', ')})` : ''}`)));
      go.disabled = false;
    } catch (e) { error.textContent = e.message; } finally { check.disabled = false; }
  };
  const dlg = h('dialog', { class: 'wide' }, h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); error.textContent = '';
      if (!summary) return;
      if (confirmInput.value.trim() !== 'RESTORE') { error.textContent = 'Type RESTORE to confirm'; return; }
      go.disabled = true; check.disabled = true;
      try {
        const out = await api('POST', '/api/backup/restore', { password: password.value, file: data, restoreRecorders: withRecorders.checked });
        const failed = (out.recorders || []).filter((r) => !r.ok);
        dlg.close();
        alert(`Backup restored. The data it replaced is kept on the server (${out.safety}).${failed.length ? `\n\nRecorder settings not restored on: ${failed.map((r) => `${r.name} (${r.error})`).join('; ')}` : ''}\n\nEveryone signs in again now.`);
        location.reload();
      } catch (err) { error.textContent = err.message; go.disabled = false; check.disabled = false; }
    },
  },
    h('h2', {}, 'Restore backup'),
    h('p', { class: 'muted small' }, 'Replaces all users, sites, cameras, settings, recorders and the activity log of this portal with the backup\'s. The current data is kept on the server first. Everyone, including you, signs in again afterwards (with the passwords from the backup).'),
    h('label', { class: 'field' }, h('span', {}, 'Backup file (.spbak)'), file),
    h('label', { class: 'field' }, h('span', {}, 'Backup password'), password),
    h('div', { class: 'form-actions', style: 'justify-content:flex-start' }, check),
    info,
    h('div', { class: 'field' },
      h('label', { class: 'check' }, withRecorders, h('span', {}, 'Also restore each recorder\'s own settings')),
      h('small', {}, 'Cameras, storage settings, admin password and portal keys on each recorder, e.g. after reinstalling one. Recordings are not touched.')),
    h('label', { class: 'field' }, h('span', {}, 'Type RESTORE to confirm'), confirmInput),
    error,
    h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'), go)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// Settings → Recorders, per row: the recorder's version, and an Update button
// when it runs another build than the portal has and may be updated.
const recorderRowState = new Map();
// The machine a recorder runs on (from its /api/info, read with the version).
const recorderSystemEls = new Map();
function recorderSystemCell(r) {
  const td = h('td', { class: 'rec-version rec-system' }, h('span', { class: 'muted' }, '…'));
  recorderSystemEls.set(r.id, td);
  return td;
}
function showRecorderSystem(r, info) {
  const td = recorderSystemEls.get(r.id);
  if (!td) return;
  const s = info && info.system;
  if (!s) { td.replaceChildren(h('span', { class: 'muted', title: 'Update the recorder to see its system' }, '-')); return; }
  td.replaceChildren(
    h('div', {}, s.os || '?'),
    s.model ? h('small', { class: 'muted block' }, s.model) : '',
    s.arch ? h('small', { class: 'muted block' }, s.arch) : '');
  td.title = `Python ${s.python}${s.kernel ? ` · kernel ${s.kernel}` : ''}`;
}
function recorderVersionCell(r, sw) {
  const cell = h('td', { class: 'rec-version' }, h('span', { class: 'muted' }, 'Checking…'));
  const st = { cell, info: null, btn: null };
  recorderRowState.set(r.id, st);
  api('GET', `/api/recorders/${r.id}/info`).then((info) => {
    st.info = info;
    showRecorderSystem(r, info);
    const up = info.update || {};
    const failed = ['failed', 'rolled_back'].includes(up.state) && up.build !== info.build;
    const same = sw.build && info.build === sw.build;
    const problem = !same && sw.build ? updateProblem(info) : '';
    cell.replaceChildren(
      h('div', {}, info.build ? `${info.version} (${info.build})` : info.version || '?'),
      same ? h('span', { class: 'chip ok' }, 'up to date') : sw.build ? h('span', { class: 'chip warn' }, 'update available') : '',
      failed ? h('small', { class: 'muted block' }, `Last update failed: ${up.error || 'unknown error'}`) : '',
      problem ? h('small', { class: 'muted block' }, problem) : '');
    if (st.btn) st.btn.hidden = !(sw.build && !same && !problem);
  }).catch((e) => {
    cell.replaceChildren(h('span', { class: 'chip err' }, 'offline'), h('small', { class: 'muted block' }, e.message));
    const sysTd = recorderSystemEls.get(r.id);
    if (sysTd) sysTd.replaceChildren(h('span', { class: 'muted' }, '-'));
  });
  return cell;
}
function recorderUpdateButton(r, sw) {
  const btn = h('button', { class: 'btn small primary', type: 'button', hidden: true }, 'Update');
  const st = recorderRowState.get(r.id);
  if (st) st.btn = btn;
  btn.onclick = () => confirmDialog('Update recorder', `Install recorder version ${sw.version} (build ${sw.build}) on "${r.name}"? The recorder checks the new version, then restarts: recording pauses for about 10 seconds. If the new version does not start properly, the recorder goes back to the current one by itself.`, 'Update', async () => {
    const res = await api('POST', `/api/recorders/${r.id}/update`);
    if (!res.restarting) {
      const n = await revokeOldKeys(r);
      toast(`${r.name} is already up to date.${n ? ` ${n} old access key(s) revoked.` : ''}`, 'ok');
      loadRecorderSection();
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Updating…';
    (async () => {
      const result = await waitForRecorderBuild(r.id, sw.build, () => recorderSection.isConnected);
      if (result === 'cancelled') return;
      if (result === 'ok') {
        toast(`${r.name} now runs version ${sw.version} (build ${sw.build}).`, 'ok');
        const n = await revokeOldKeys(r);
        if (n) toast(`${r.name}: ${n} old access key(s) revoked.`, 'ok');
      }
      else toast(result === 'rolled_back'
        ? `${r.name}: the new version did not start properly, so the recorder went back to the previous version.`
        : `${r.name} did not come back with the new version within 3 minutes. Check the recorder.`, 'err');
      loadRecorderSection();
    })().catch((e) => toast(e.message, 'err'));
  });
  return btn;
}

// Settings → Recorders, per row: the maximum number of files per camera
// (5-minute files) and deleting recordings. Both need a recorder key with
// "Allow managing recordings".
const NOT_MANAGE_HINT = 'The access key of this recorder may not manage recordings. On the recorder, open Portal access and tick "Can manage recordings" for this key.';
const limitHint = (n) => (n ? `Keeps about ${n >= 288 ? `${(n / 288).toFixed(n % 288 ? 1 : 0)} day(s)` : `${(n / 12).toFixed(1)} hour(s)`} per camera.` : 'No limit: only the free-space rule deletes old recordings.');
function recorderLimitCell(r) {
  const cell = h('td', { class: 'rec-version' }, h('span', { class: 'muted' }, '…'));
  api('GET', `/api/recorders/${r.id}/status`).then((st) => {
    const n = st.max_files_per_camera || 0;
    const info = (recorderRowState.get(r.id) || {}).info;
    const change = h('button', { class: 'btn small', type: 'button' }, 'Change');
    cell.replaceChildren(h('div', {}, n ? String(n) : 'No limit'), h('small', { class: 'muted block' }, n ? limitHint(n) : ''), change);
    change.onclick = () => {
      const can = info ? (info.can_manage || info.can_delete) : true;
      if (!can) return toast(NOT_MANAGE_HINT, 'err');
      const inputs = formDialog(`Maximum files per camera: ${r.name}`, [
        { name: 'n', label: 'Maximum files per camera', type: 'number', hint: 'Each file is 5 minutes: 288 files is about one day. 0 = no limit (only the free-space rule deletes old recordings). Older files above the limit are deleted.' },
      ], { n }, async (v) => {
        const m = Number(v.n);
        if (!Number.isInteger(m) || m < 0) throw new Error('Enter a whole number, 0 for no limit.');
        await api('PUT', `/api/recorders/${r.id}/limits`, { maxFilesPerCamera: m });
        toast(m ? `${r.name}: at most ${m} files per camera.` : `${r.name}: no file limit per camera.`, 'ok');
        loadRecorderSection();
      });
      const hint = h('small', { class: 'muted' }, limitHint(n));
      inputs.n.min = 0; inputs.n.step = 1;
      inputs.n.closest('label').append(hint);
      inputs.n.addEventListener('input', () => { hint.textContent = limitHint(Number(inputs.n.value) || 0); });
    };
  }).catch(() => cell.replaceChildren(h('span', { class: 'muted' }, '-')));
  return cell;
}
// Settings → Recorders → Cameras: a recorder records the cameras of its
// portal site (Cameras page: name and RTSP main stream). This shows them
// next to what the recorder has, with Sync now. Cameras added on the
// recorder itself are listed separately and can be removed.
const NOT_CAMERAS_HINT = 'The access key of this recorder may not manage cameras. On the recorder, open Portal access and tick "Can manage cameras" for this key.';
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
async function recorderCamerasDialog(r) {
  const body = h('div', {}, h('div', { class: 'muted' }, 'Loading…'));
  const syncBtn = h('button', { class: 'btn primary', type: 'button' }, 'Sync now');
  const dlg = h('dialog', { class: 'wide' }, h('form', { onsubmit: (e) => e.preventDefault() },
    h('h2', {}, `Cameras at ${r.name}`),
    h('div', { class: 'muted small' }, 'The recorder records the cameras of its site on the Cameras page (name and main-stream RTSP address). Add, edit or remove cameras there: the recorder follows within seconds. Untick "Record on the site\'s recorder" on a camera to leave it out.'),
    body,
    h('div', { class: 'form-actions' }, h('a', { class: 'btn', href: '#/cameras', onclick: () => { if (r.groupId) prefs.set('group', r.groupId); dlg.close(); } }, 'Open Cameras page'),
      h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Close'), syncBtn)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  const stateChip = (st, fallback) => {
    const s = (st && st.state) || fallback;
    const cls = { recording: 'ok', connecting: 'warn', starting: 'warn', error: 'err', disabled: 'dim', stopped: 'dim' }[s] || 'dim';
    return h('span', { class: `chip ${cls}`, title: (st && st.message) || '' }, s);
  };
  const show = (v) => {
    const sync = v.sync;
    const syncLine = sync
      ? (sync.error ? h('div', { class: 'form-error' }, `Last sync ${ago(sync.at)} failed: ${sync.error}`)
        : h('div', { class: 'muted small' }, `Last sync ${ago(sync.at)}: ${[sync.added && `${sync.added} added`, sync.updated && `${sync.updated} updated`, sync.removed && `${sync.removed} removed`].filter(Boolean).join(', ') || 'up to date'}.`))
      : '';
    body.replaceChildren(
      v.error ? h('div', { class: 'form-error' }, /may not manage cameras/.test(v.error) ? NOT_CAMERAS_HINT : v.error) : '',
      syncLine,
      h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
        h('thead', {}, h('tr', {}, ['Camera (portal)', 'On the recorder'].map((t) => h('th', {}, t)))),
        h('tbody', {}, v.portal.length ? v.portal.map((c) => h('tr', {},
          h('td', {}, c.name, !c.enabled ? h('span', { class: 'muted' }, ' (disabled)') : ''),
          h('td', {}, !c.record ? h('span', { class: 'muted' }, 'not recorded (ticked off on the Cameras page)')
            : c.recorder ? stateChip(c.recorder.status, c.recorder.enabled ? 'starting' : 'disabled')
              : h('span', { class: 'chip warn' }, 'not on the recorder yet'))))
          : h('tr', {}, h('td', { colspan: 2, class: 'muted' }, v.site ? `Site ${v.site} has no cameras yet: add them on the Cameras page.` : 'This recorder has no site: choose its site (Edit).'))))),
      v.others.length ? h('div', {},
        h('div', { style: 'margin:14px 0 6px; font-weight:600; font-size:13px' }, 'Added on the recorder itself (not from the portal)'),
        h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
          h('tbody', {}, v.others.map((c) => h('tr', {},
            h('td', {}, c.name), h('td', {}, stateChip(c.status, c.enabled ? 'starting' : 'disabled')),
            h('td', { class: 'actions' }, h('button', { class: 'btn small danger', type: 'button', onclick: () => removeOther(c) }, 'Remove')))))))) : '');
  };
  const load = async () => { try { show(await api('GET', `/api/recorders/${r.id}/camera-sync`)); } catch (e) { body.replaceChildren(h('div', { class: 'form-error' }, e.message)); } };
  const removeOther = (cam) => {
    const inputs = formDialog(`Remove ${cam.name} from ${r.name}`, [
      { name: 'wipe', label: 'Also delete its recordings now', type: 'checkbox' },
    ], {}, async (v) => {
      await api('DELETE', `/api/recorders/${r.id}/cameras/${cam.id}?name=${encodeURIComponent(cam.name)}${v.wipe ? '&deleteRecordings=1' : ''}`);
      toast(`${cam.name} removed from ${r.name}.`, 'ok');
      await load();
    }, 'Remove');
    const form = inputs.wipe.closest('form');
    form.querySelector('h2').after(h('div', { class: 'muted' }, 'The recorder stops recording this camera. Without the tick its recordings stay and can still be played.'));
    form.querySelector('button[type=submit]').className = 'btn danger';
  };
  syncBtn.onclick = async () => {
    syncBtn.disabled = true;
    try {
      const v = await api('POST', `/api/recorders/${r.id}/camera-sync`);
      show(v);
      if (v.sync && !v.sync.error) toast(`${r.name}: cameras in sync.`, 'ok');
    } catch (e) { toast(e.message, 'err'); } finally { syncBtn.disabled = false; }
  };
  await load();
}

// Uninstall: the recorder removes itself from its machine (any platform)
// with its recordings, settings and accounts, then the portal forgets it.
// When the recorder cannot do it (offline, too old), the dialog offers to
// remove it from the portal only.
function recorderUninstallDialog(r) {
  const confirmInput = h('input', { type: 'text', autocomplete: 'off', spellcheck: false, required: true });
  const error = h('div', { class: 'form-error', role: 'alert' });
  const go = h('button', { class: 'btn danger', type: 'submit' }, 'Uninstall');
  const forget = h('button', { class: 'btn', type: 'button', hidden: true }, 'Remove from portal only');
  const close = () => dlg.close();
  const dlg = h('dialog', {}, h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = '';
      if (confirmInput.value.trim() !== r.url) { error.textContent = 'The address does not match'; return; }
      go.disabled = true;
      try {
        await api('POST', `/api/recorders/${r.id}/uninstall`, { deleteData: true });
        close();
        toast(`${r.name}: uninstalling. Its recordings, settings and accounts are deleted, and it is removed from the portal.`, 'ok');
        await loadRecorderSection();
      } catch (err) {
        error.textContent = `${err.message} You can remove it from the portal only: nothing is deleted on the machine.`;
        forget.hidden = false;
      } finally { go.disabled = false; }
    },
  },
    h('h2', {}, `Uninstall ${r.name}`),
    h('p', { class: 'muted small' }, 'Removes Gundil Recorder from its machine (Linux, Raspberry Pi, Orange Pi, OpenWrt or Windows) and deletes its recordings, settings and accounts there. Recording stops, and the recorder is removed from this portal. This cannot be undone. To use the machine again, install it again (Install recorder or the Windows setup).'),
    h('label', { class: 'field' }, h('span', {}, `Type the address to confirm: ${r.url}`), confirmInput),
    error,
    h('div', { class: 'form-actions' },
      forget,
      h('button', { class: 'btn', type: 'button', onclick: close }, 'Cancel'),
      go)));
  forget.onclick = async () => {
    try {
      await api('DELETE', `/api/recorders/${r.id}`);
      close();
      toast(`${r.name} removed from the portal. Nothing was changed on the machine.`, 'ok');
      await loadRecorderSection();
    } catch (err) { error.textContent = err.message; }
  };
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  confirmInput.focus();
}

function recorderDeleteButton(r) {
  const btn = h('button', { class: 'btn small danger', type: 'button' }, 'Delete recordings');
  btn.onclick = async () => {
    let info;
    try { info = await api('GET', `/api/recorders/${r.id}/info`); } catch (e) { return toast(e.message, 'err'); }
    if (!(info.can_manage || info.can_delete)) return toast(NOT_MANAGE_HINT, 'err');
    if (!info.cameras.length) return toast(`${r.name} has no recordings.`, 'ok');
    const inputs = formDialog(`Delete recordings at ${r.name}`, [
      { name: 'camera', label: 'Delete', type: 'select', options: [{ value: '', label: 'All recordings of all cameras' }, ...info.cameras.map((c) => ({ value: c.folder || c.id, label: `All recordings of ${c.name}` }))] },
      { name: 'confirm', label: 'Type DELETE to confirm', required: true },
    ], { camera: '' }, async (v) => {
      if (v.confirm.trim() !== 'DELETE') throw new Error('Type DELETE to confirm');
      const res = await api('DELETE', `/api/recorders/${r.id}/recordings${v.camera ? `?camera=${encodeURIComponent(v.camera)}` : ''}`);
      toast(`Deleted ${res.deleted} recording(s) (${fmtBytes(res.bytes)}) at ${r.name}.`, 'ok');
    }, 'Delete');
    const form = inputs.camera.closest('form');
    form.querySelector('h2').after(h('div', { class: 'muted' }, 'The recordings are deleted on the recorder at the site. This cannot be undone. Files being recorded right now are kept, and recording continues.'));
    form.querySelector('button[type=submit]').className = 'btn danger';
  };
  return btn;
}

// Settings → Recorders: install Gundil Recorder at new sites, and update
// the program on all recorders.
const recorderSection = h('section', { class: 'card settings-section' });
async function loadRecorderSection() {
  const sec = recorderSection;
  const list = h('div', { class: 'muted' }, 'Loading…');
  const swLine = h('small', { class: 'muted' });
  const installBtn = h('button', { class: 'btn primary', type: 'button' }, 'Install recorder');
  const winDownload = h('button', { class: 'btn', type: 'button' }, 'Download Windows installer');
  const winAdd = h('button', { class: 'btn primary', type: 'button' }, 'Add Windows recorder');
  const updateBtn = h('button', { class: 'btn', type: 'button' }, 'Update all recorders');
  const allPwBtn = h('button', { class: 'btn', type: 'button' }, 'Change all admin passwords');
  sec.replaceChildren(
    h('h2', {}, 'Recorders'),
    h('p', { class: 'muted small' }, 'Gundil Recorder records the cameras of each site, taken from the Cameras page. Recordings are played on the Recordings page.'),
    h('div', { class: 'install-grid' },
      h('div', { class: 'install-box' },
        h('h3', {}, 'Linux, Raspberry Pi, Orange Pi, OpenWrt'),
        h('p', { class: 'muted small' }, 'Machines with SSH. The portal signs in and installs the recorder; the SSH password is used once and not saved. Installing again on the same machine updates it, keeps its data and replaces its access key.'),
        h('div', { class: 'settings-actions' }, installBtn)),
      h('div', { class: 'install-box' },
        h('h3', {}, 'Windows'),
        h('ol', { class: 'muted small' },
          h('li', {}, 'Download the installer and run it on the Windows PC (it asks for administrator rights). It ends by showing the PC\'s address.'),
          h('li', {}, 'Within 24 hours, add the PC here with that address. The portal checks that the recorder runs and pairs with it.')),
        h('div', { class: 'settings-actions' }, winDownload, winAdd))),
    // Just above the list, on the right: Update all recorders.
    h('div', { class: 'section-head' }, swLine, h('div', { class: 'settings-actions' }, updateBtn, allPwBtn)),
    list);
  let recs = []; let groups = [];
  try {
    [recs, groups] = await Promise.all([api('GET', '/api/recorders'), api('GET', '/api/groups')]);
  } catch (e) { list.textContent = e.message; return; }
  const sw = await api('GET', '/api/recorder-software').catch((e) => ({ error: e.message }));
  swLine.textContent = sw.error || `Recorder program included with this portal: version ${sw.version} (build ${sw.build}).`;
  const site = (id) => (groups.find((g) => g.id === id) || {}).name
    || h('span', { class: 'chip warn', title: 'Visible to admins only until it gets a site' }, 'no site: choose one (Edit)');
  list.replaceChildren(recs.length
    ? h('div', { class: 'table-wrap rec-scroll' }, h('table', { class: 'data-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Site'), h('th', {}, 'Address'), h('th', {}, 'System'), h('th', {}, 'Version'), h('th', {}, 'Max files per camera'), h('th', {}))),
      h('tbody', {}, recs.map((r) => h('tr', {}, h('td', {}, site(r.groupId)),
        h('td', { class: 'url', title: r.url ? 'Open the recorder\'s web page, signed in, in a new tab' : '' }, r.url ? h('a', { class: 'rec-link', href: `${r.url}/`, onclick: (e) => { e.preventDefault(); openRecorder(r); } }, `${r.url} ↗`) : ''),
        recorderSystemCell(r),
        recorderVersionCell(r, sw),
        recorderLimitCell(r),
        // Two lines: everyday actions, then the destructive ones.
        h('td', { class: 'actions rec-actions' },
          h('div', {},
            recorderUpdateButton(r, sw),
            h('button', { class: 'btn small', type: 'button', onclick: () => recorderCamerasDialog(r) }, 'Cameras'),
            h('button', { class: 'btn small', type: 'button', onclick: () => recorderDialog(r, groups, loadRecorderSection) }, 'Edit'),
            h('button', { class: 'btn small', type: 'button', onclick: () => recorderAdminPassword(r) }, 'Change admin password')),
          h('div', {},
            recorderDeleteButton(r),
            h('button', { class: 'btn small danger', type: 'button', onclick: () => recorderUninstallDialog(r) }, 'Uninstall'))))))))
    : h('span', { class: 'muted' }, 'No recorders yet.'));
  const needSite = () => { if (groups.length) return false; toast('Create a site first (Sites page): every recorder belongs to a site.', 'err'); return true; };
  installBtn.onclick = () => needSite() || installRecorderDialog(groups, (added) => { if (added) prefs.set('recorder', added.id); loadRecorderSection(); });
  winAdd.onclick = () => needSite() || addWindowsRecorderDialog(groups, (added) => { if (added) prefs.set('recorder', added.id); loadRecorderSection(); });
  winDownload.onclick = () => downloadWindowsSetup(winDownload);
  updateBtn.disabled = !recs.length;
  allPwBtn.disabled = !recs.length;
  allPwBtn.onclick = () => allAdminPasswordsDialog(recs);
  updateBtn.onclick = () => updateAllDialog(recs, () => loadRecorderSection()).catch((e) => toast(e.message, 'err'));
}

// 300 -> "5 min", 90 -> "1 min 30 s", 45 -> "45 s"
function duration(sec) {
  if (!Number.isFinite(sec)) return '?';
  const m = Math.floor(sec / 60); const s = sec % 60;
  return [m && `${m} min`, (s || !m) && `${s} s`].filter(Boolean).join(' ');
}

// A Tuya device's switches: [{ code, name }]; name '' for a one-switch device.
const switchList = (d) => (Array.isArray(d.switches) ? d.switches : (d.switchCodes || []).map((code) => ({ code, name: '' })));
// "Lamp" for a one-switch device, "Wall switch: Porch" for one switch of several.
const switchLabel = (d, sw) => (sw.name ? `${d.name}: ${sw.name}` : d.name);

// ---------- Automations: the page and its sub pages ----------
// Tabs on the three pages, so the sub pages are easy to reach on a phone too.
const AUTOMATION_TABS = [['#/automations', 'Rules'], ['#/automations/detections', 'Detections'], ['#/automations/devices', 'Smart Devices']];
const automationTabs = () => h('div', { class: 'seg tabs', role: 'tablist', 'aria-label': 'Automations' },
  AUTOMATION_TABS.map(([hash, label]) => h('a', { class: 'btn' + (location.hash === hash ? ' on' : ''), href: hash, role: 'tab', 'aria-selected': String(location.hash === hash) }, label)));

async function automationsView(main) {
  main.replaceChildren(
    pageHead('Automations', 'Person detection, and the rules that switch devices and run scenes'),
    automationTabs(),
    automationSection);
  cleanup = () => clearTimeout(automationTimer);
  automationSection.replaceChildren();
  loadAutomationSection();
}

async function devicesView(main) {
  main.replaceChildren(
    pageHead('Smart Devices', 'The Tuya / Smart Life devices and Tap-to-Run scenes the automations use'),
    automationTabs(),
    devicesSection);
  loadDevicesSection();
}

// ---------- Automations → Smart Devices ----------
// The service that switches the devices (lights, plugs, fans, ...). Today: Tuya Cloud (Smart Life / Tuya Smart app).
const devicesSection = h('section', { class: 'card settings-section' });
async function loadDevicesSection() {
  const sec = devicesSection;
  sec.replaceChildren(h('h2', {}, 'Device service'), h('span', { class: 'muted' }, 'Loading…'));
  let t;
  try { t = await api('GET', '/api/tuya'); } catch (e) { sec.lastChild.textContent = e.message; return; }
  const msg = h('span', { class: 'muted', role: 'status' });
  const f = {
    service: h('select', {}, h('option', { value: 'tuya', selected: true }, 'Tuya / Smart Life (Tuya Cloud)')),
    region: h('select', {}, t.regions.map((r) => h('option', { value: r.id, selected: r.id === t.region }, r.label))),
    accessId: h('input', { type: 'text', value: t.accessId, maxLength: 64, autocomplete: 'off', spellcheck: false }),
    accessSecret: h('input', { type: 'password', maxLength: 64, autocomplete: 'new-password', placeholder: t.secretHint ? `saved (ends in ${t.secretHint}); type to replace` : '' }),
    uid: h('input', { type: 'text', value: t.uid, maxLength: 64, autocomplete: 'off', spellcheck: false, placeholder: 'optional' }),
  };
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
  const devices = h('div', {});
  const testBtn = h('button', { class: 'btn', type: 'button', disabled: !t.configured }, 'Test connection');
  const listBtn = h('button', { class: 'btn', type: 'button', disabled: !t.configured }, 'Show devices');
  const sceneBtn = h('button', { class: 'btn', type: 'button', disabled: !t.configured }, 'Show scenes');
  sceneBtn.onclick = async () => {
    sceneBtn.disabled = true;
    devices.replaceChildren(h('span', { class: 'muted' }, 'Loading…'));
    try {
      const list = await api('GET', '/api/tuya/scenes?fresh=1');
      devices.replaceChildren(list.length
        ? h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
          h('thead', {}, h('tr', {}, ['Scene (Tap-to-Run)', 'Home', 'State', ''].map((x) => h('th', {}, x)))),
          h('tbody', {}, list.map((sc) => h('tr', {},
            h('td', {}, sc.name), h('td', { class: 'muted' }, sc.homeName || sc.homeId),
            h('td', {}, h('span', { class: 'chip ' + (sc.enabled ? 'ok' : 'dim') }, sc.enabled ? 'On' : 'Off in the app')),
            h('td', { class: 'actions' }, h('button', { class: 'btn small', type: 'button', title: 'Run the scene now', onclick: async (e) => {
              e.target.disabled = true;
              try { await api('POST', `/api/tuya/scenes/${encodeURIComponent(sc.id)}/run`, { api: sc.api, homeId: sc.homeId, name: sc.name }); toast(`Scene ${sc.name} ran.`, 'ok'); } catch (err) { toast(err.message, 'err', 8000); } finally { e.target.disabled = false; }
            } }, 'Run')))))))
        : h('span', { class: 'muted' }, 'No Tap-to-Run scene in the app. Make one in the Smart Life app (Scene → Tap-to-Run).'));
    } catch (e) { devices.replaceChildren(h('div', { class: 'banner' }, e.message)); } finally { sceneBtn.disabled = false; }
  };
  testBtn.onclick = async () => {
    testBtn.disabled = true;
    try { const r = await api('POST', '/api/tuya/test'); toast(`Connected to Tuya: ${r.devices} device(s).`, 'ok'); } catch (e) { toast(e.message, 'err', 8000); } finally { testBtn.disabled = false; }
  };
  listBtn.onclick = async () => {
    listBtn.disabled = true;
    devices.replaceChildren(h('span', { class: 'muted' }, 'Loading…'));
    try { drawDevices(await api('GET', '/api/tuya/devices?fresh=1')); } catch (e) { devices.replaceChildren(h('div', { class: 'banner' }, e.message)); } finally { listBtn.disabled = false; }
  };
  function drawDevices(list) {
    devices.replaceChildren(list.length
      ? h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
        h('thead', {}, h('tr', {}, ['Device', 'State', 'Switches'].map((x) => h('th', {}, x)))),
        h('tbody', {}, list.map((d) => h('tr', {},
          h('td', {}, d.name),
          h('td', {}, h('span', { class: 'chip ' + (d.online ? 'ok' : 'err') }, d.online ? 'Online' : 'Offline')),
          h('td', { class: 'actions' }, switchList(d).length ? switchList(d).map((sw) => h('button', {
            class: 'btn small', type: 'button', title: `Switch on for 5 seconds (${sw.code})`,
            onclick: async (e) => {
              e.target.disabled = true;
              try { await api('POST', `/api/tuya/devices/${encodeURIComponent(d.id)}/test`, { code: sw.code, name: switchLabel(d, sw) }); toast(`${switchLabel(d, sw)}: on for 5 seconds.`, 'ok'); } catch (err) { toast(err.message, 'err', 8000); } finally { e.target.disabled = false; }
            },
          }, sw.name ? `Test ${sw.name}` : 'Test')) : h('span', { class: 'muted' }, 'no on/off switch')))))))
      : h('span', { class: 'muted' }, 'No devices in this Tuya project. Link the Smart Life app account to the project (see the README).'));
  }
  sec.replaceChildren(
    h('h2', {}, 'Device service'),
    h('p', { class: 'muted small' }, 'Lights, plugs, fans and other electrical appliances that the automations switch on and off, and the Tap-to-Run scenes of the app that they run.'),
    h('form', {
      class: 'settings-form',
      onsubmit: async (e) => {
        e.preventDefault();
        msg.textContent = '';
        try {
          await api('PUT', '/api/tuya', { region: f.region.value, accessId: f.accessId.value, accessSecret: f.accessSecret.value, uid: f.uid.value });
          toast('Smart device settings saved.', 'ok');
          loadDevicesSection();
        } catch (err) { msg.textContent = err.message; }
      },
    },
    field('Service', f.service),
    h('small', { class: 'muted' }, 'Tuya / Smart Life: devices in the Smart Life or Tuya Smart app, switched through a Tuya Cloud project (iot.tuya.com). Make a Cloud project, link your app account to it, and enter its Access ID and Access Secret here. The secret is never shown again.'),
    field('Data centre', f.region, 'The data centre of the Cloud project (Overview page of the project).'),
    field('Access ID', f.accessId),
    field('Access Secret', f.accessSecret),
    field('App account UID (optional)', f.uid, 'Only the devices of this linked app account. Empty: all devices of the project.'),
    h('div', { class: 'form-actions' }, msg, testBtn, listBtn, sceneBtn, h('button', { class: 'btn primary', type: 'submit' }, 'Save'))),
    devices);
}

// ---------- Automations → Rules (person detection) ----------
const automationSection = h('section', { class: 'card settings-section' });
let automationTimer = null;
// Why an area rule counts or not, from the last detector report.
function areaCheckText(a) {
  const c = a.check;
  const at = new Date(c.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const what = a.object || 'person';
  const low = c.low ? `, ${c.low} below the min. confidence` : '';
  const empty = c.emptySince && Date.now() - new Date(c.emptySince).getTime() > 10000 ? ` Empty for ${duration(Math.max(0, Math.round((Date.now() - new Date(c.emptySince).getTime()) / 1000)))}${c.switchedOff ? ' (switched off)' : ''}.` : '';
  if (!c.seen) return `Last check ${at}: no ${what} seen${low}.${empty}`;
  if (!c.inside) return `Last check ${at}: ${c.seen} ${what}(s) seen, not in the area (best overlap ${c.best}%, needs 25%)${low}.${empty}`;
  return `Last check ${at}: ${c.inside} ${what}(s) in the area${c.moving ? ', moving' : what === 'person' || what === 'cat' ? ', not moving' : ', parked'}.`;
}

// Move rules up or down with the ⠿ handle: drag (mouse or finger) or the
// arrow keys. The new order is saved when the row is let go.
function ruleDrag(tbody) {
  const save = async () => {
    const ids = [...tbody.children].map((tr) => tr.dataset.id);
    try { await api('POST', '/api/automations/order', { ids }); toast('Order saved.', 'ok'); } catch (e) { toast(e.message, 'err'); loadAutomationSection(); }
  };
  tbody.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.drag-handle');
    if (!handle) return;
    e.preventDefault();
    const row = handle.closest('tr');
    const start = [...tbody.children].indexOf(row);
    row.classList.add('dragging');
    // Listen on the window: moving the row in the page ends a pointer capture.
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      for (const other of [...tbody.children]) {
        if (other === row) continue;
        const r = other.getBoundingClientRect();
        if (ev.clientY > r.top && ev.clientY < r.bottom) {
          tbody.insertBefore(row, ev.clientY < r.top + r.height / 2 ? other : other.nextSibling);
          break;
        }
      }
    };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      row.classList.remove('dragging');
      if ([...tbody.children].indexOf(row) !== start) save();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  tbody.addEventListener('keydown', (e) => {
    const handle = e.target.closest('.drag-handle');
    if (!handle || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const row = handle.closest('tr');
    const to = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
    if (!to) return;
    tbody.insertBefore(row, e.key === 'ArrowUp' ? to : to.nextSibling);
    handle.focus();
    save();
  });
}

async function loadAutomationSection() {
  const sec = automationSection;
  clearTimeout(automationTimer);
  if (!sec.childNodes.length) sec.replaceChildren(h('h2', {}, 'Person detection'), h('span', { class: 'muted' }, 'Loading…'));
  let det; let autos; let cams;
  try {
    [det, autos, cams] = await Promise.all([api('GET', '/api/detection'), api('GET', '/api/automations'), api('GET', '/api/cameras')]);
  } catch (e) { sec.replaceChildren(h('h2', {}, 'Person detection'), h('div', { class: 'banner' }, e.message)); return; }
  const st = det.status;
  const msg = h('span', { class: 'muted', role: 'status' });
  const enabled = h('input', { type: 'checkbox', checked: det.enabled });
  const processor = h('select', {},
    h('option', { value: 'cpu', selected: det.processor === 'cpu' }, 'CPU'),
    h('option', { value: 'gpu', selected: det.processor === 'gpu', disabled: !st.gpuAvailable && det.processor !== 'gpu' }, st.gpuAvailable ? `GPU (${st.gpuName || 'NVIDIA'})` : 'GPU (not available)'));
  const fps = h('input', { type: 'number', min: 1, max: 10, value: det.fps });
  const stream = h('select', {},
    h('option', { value: 'sub', selected: det.stream !== 'main' }, 'Sub-stream (default)'),
    h('option', { value: 'main', selected: det.stream === 'main' }, 'Main stream'));
  const model = h('select', {},
    h('option', { value: 'standard', selected: det.model !== 'large' }, 'Standard (default)'),
    h('option', { value: 'large', selected: det.model === 'large' }, 'Large'));
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
  // Detector CPU cores: the server's cron job applies a change within a minute.
  const cp = det.cpus || {};
  const cpuNow = cp.requested ? cp.requested.value : cp.limit;
  const cpus = h('input', { type: 'number', min: 0.1, max: cp.count || undefined, step: 0.1, value: cpuNow ?? '', disabled: !cp.canSet, 'aria-label': 'Detector CPU cores' });
  const cpusHint = !cp.canSet ? 'Deploy once with scripts/deploy.sh to change this here (DETECTOR_CPUS in .env until then).'
    : [cp.limit != null ? `Now ${cp.limit} of ${cp.count} cores.` : 'The detector does not report its cores now.',
      cp.requested ? `${cp.requested.value} asked: the server applies it within a minute.` : '',
      !cp.requested && cp.last && cp.last.state === 'failed' ? `Last change failed: ${cp.last.message}` : '',
      'The most CPU the detector may use; applied without a restart. Near 100% on the dashboard: raise it.'].filter(Boolean).join(' ');

  const statusBox = h('div', { class: 'detect-status' });
  let switching = drawDetectorStatus(statusBox, det);
  const camOptions = cams.map((c) => ({ value: c.id, label: c.name + (c.enabled ? '' : ' (disabled)') }));
  // a: the rule to edit; copy: true opens a new rule filled in from a (saved below it).
  async function automationDialog(a, copy = false) {
    if (!cams.length) return toast('Add a camera first (Cameras page).', 'err');
    // Without smart devices an automation only records its detections.
    let devs = []; let devError = ''; let scenes = [];
    try { devs = await api('GET', '/api/tuya/devices'); } catch (e) { devError = e.message; }
    if (!devError) { try { scenes = await api('GET', '/api/tuya/scenes'); } catch { /* scenes need more Tuya services: devices only */ } }
    // Each choice: what the row saves (act). Devices: On or Off; scenes: run.
    const choices = [
      ...devs.flatMap((d) => switchList(d).map((sw) => ({ value: `d|${d.id}|${sw.code}`, label: switchLabel(d, sw), act: { deviceId: d.id, switchCode: sw.code, deviceName: switchLabel(d, sw) } }))),
      ...scenes.map((sc) => ({ value: `s|${sc.id}`, label: `Scene: ${sc.name}`, act: { type: 'scene', sceneId: sc.id, homeId: sc.homeId, api: sc.api, sceneName: sc.name } })),
    ];
    for (const x of (a && a.actions) || []) {
      const value = x.type === 'scene' ? `s|${x.sceneId}` : `d|${x.deviceId}|${x.switchCode}`;
      if (!choices.some((c) => c.value === value)) choices.unshift({ value, label: `${x.type === 'scene' ? `Scene: ${x.sceneName}` : x.deviceName} (not found)`, act: x.type === 'scene' ? { type: 'scene', sceneId: x.sceneId, homeId: x.homeId, api: x.api, sceneName: x.sceneName } : { deviceId: x.deviceId, switchCode: x.switchCode, deviceName: x.deviceName } });
    }
    const v = a ? { ...a, minConfidence: Math.round(a.minConfidence * 100), actions: Array.isArray(a.actions) ? a.actions : [] }
      : { cameraId: cams[0].id, trigger: 'person', actions: choices.length ? [{ ...choices[0].act, action: 'on' }] : [], from: '19:00', to: '07:00', offAfterSec: 300, minConfidence: 60, enabled: true };
    v.schedule = { days: Array.isArray(v.days) && v.days.length ? v.days : [0, 1, 2, 3, 4, 5, 6], from: v.from, to: v.to };
    v.watch = { cameraId: v.cameraId, trigger: v.trigger || 'person', motion: v.motion || 'stay', object: v.object || 'person', activity: v.activity || '', zone: v.zone, stayAfterSec: v.stayAfterSec || 120, endAfterSec: v.endAfterSec || 120, alarm: !!v.alarm };
    formDialog(copy ? 'Copy automation' : a ? 'Edit automation' : 'Add automation', [
      { name: 'watch', label: 'When', type: 'custom', render: (w) => watchPicker(cams, w) },
      { name: 'actions', label: 'Devices and scenes', type: 'custom', render: (acts) => deviceActionList(choices, acts, devError), hint: 'On: switched off again after the time below without a person (area: with nothing in the area). Off: switched off and stays off. Off when empty / Run when empty (area rules): when no one is in the area for the Switch off after time, for example the air conditioner of an empty room. Scene: a Tap-to-Run scene of the app, run once per detection. No device: the automation only records its detections.' },
      { name: 'schedule', label: 'Days and hours', type: 'custom', render: schedulePicker, hint: `Server time (${det.timeZone}). Outside these days and hours nothing is switched. Hours that cross midnight (Fri 19:00-07:00) count for the day they start: Saturday 02:00 belongs to Friday.` },
      { name: 'offAfterSec', label: 'Switch off after (seconds without a person)', type: 'number', required: true, hint: '0 = never: devices set to On stay on. 10-14400: 60 = 1 minute, 300 = 5 minutes. For the devices set to On. A person who stands still is not seen as moving: very short times can switch off while someone is there.' },
      { name: 'minConfidence', label: 'Minimum confidence (%)', type: 'number', required: true, hint: '30-95. Higher: fewer false alarms, but people far away can be missed.' },
      { name: 'enabled', label: 'Enabled', type: 'checkbox' },
    ], v, async (out) => {
      const w = out.watch;
      if (out.schedule.same) throw new Error('From and To are the same: choose All day instead');
      delete out.schedule.same;
      const body = { cameraId: w.cameraId, trigger: w.trigger, ...(w.trigger === 'area' ? { object: w.object, motion: w.motion, activity: w.activity, zone: w.zone, stayAfterSec: w.motion === 'move' ? 0 : Number(w.stayAfterSec), endAfterSec: Number(w.endAfterSec), alarm: w.object === 'person' && w.alarm } : {}), actions: out.actions, ...out.schedule, offAfterSec: Number(out.offAfterSec), minConfidence: Number(out.minConfidence) / 100, enabled: out.enabled };
      if (a && !copy) await api('PUT', `/api/automations/${a.id}`, body);
      else await api('POST', '/api/automations', copy ? { ...body, afterId: a.id } : body);
      toast('Automation saved.', 'ok');
      loadAutomationSection();
    }, a && !copy ? 'Save' : 'Add');
  }

  sec.replaceChildren(
    h('h2', {}, 'Person detection'),
    h('p', { class: 'muted small' }, 'The portal watches cameras with AI. When a person moves, or a person or a vehicle stays in an area (cooking at the stove, a parked car), it switches smart devices (lights, plugs, fans, ...) on or off. Devices it switched on go off again after a set number of seconds without a person. Each detection is kept with a picture on the Detections page.'),
    h('form', {
      class: 'settings-form',
      onsubmit: async (e) => {
        e.preventDefault();
        msg.textContent = '';
        try {
          await api('PUT', '/api/detection', { enabled: enabled.checked, processor: processor.value, fps: Number(fps.value), stream: stream.value, model: model.value });
          const wantCpus = Number(cpus.value);
          if (cp.canSet && cpus.value !== '' && wantCpus !== cpuNow) {
            await api('POST', '/api/detection/cpus', { cpus: wantCpus });
            toast(`Person detection saved. ${wantCpus} CPU cores: applied within a minute.`, 'ok');
          } else toast('Person detection saved.', 'ok');
          loadAutomationSection();
        } catch (err) { msg.textContent = err.message; }
      },
    },
    statusBox,
    h('label', { class: 'check' }, enabled, h('span', {}, 'Person detection')),
    h('small', { class: 'muted' }, 'Off by default. While it is off, no camera is watched and no device is switched.'),
    field('AI processing', processor, st.gpuAvailable ? 'CPU by default. The GPU handles more cameras and frames.' : 'CPU. For the GPU, deploy with DETECTOR_GPU=1 on a server with an NVIDIA GPU.'),
    field('Video for AI', stream, 'Sub-stream: less CPU and bandwidth. Main stream: sharper pictures for far people, but more CPU to decode. Cameras without a sub-stream always use the main stream.'),
    field('AI model', model, 'Standard: fast. Large: finds smaller and farther people, but needs about 9 times more work. Best with the GPU.'),
    field('Frames per second per camera', fps, '1-10. 2 is enough to see a person walking; more needs more CPU or a GPU.'),
    field('Detector CPU cores', cpus, cpusHint),
    h('div', { class: 'form-actions' }, msg, h('button', { class: 'btn primary', type: 'submit' }, 'Save'))),
    h('div', { class: 'section-head' }, h('h3', {}, 'Rules'), h('button', { class: 'btn primary', type: 'button', onclick: () => automationDialog(null) }, 'Add automation')),
    autos.length
      ? h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
        h('thead', {}, h('tr', {}, ['', 'Enabled', 'Camera', 'Devices and scenes', 'Days and hours', 'Switch off after', 'Min. confidence', ''].map((x) => h('th', {}, x)))),
        h('tbody', { class: 'rule-rows' }, autos.map((a, i) => h('tr', { 'data-id': a.id, class: a.enabled ? '' : 'rule-off' },
          h('td', { class: 'drag-cell' }, h('button', { type: 'button', class: 'drag-handle', title: 'Drag up or down to move this rule (or use the arrow keys)', 'aria-label': `Move rule ${i + 1}: drag, or press the up and down arrow keys` }, '⠿')),
          h('td', { class: 'enable-cell' }, h('input', { type: 'checkbox', checked: a.enabled, title: 'Enabled: untick to stop this rule', 'aria-label': `Rule ${i + 1} enabled`, onchange: async (e) => {
            const box = e.target; box.disabled = true;
            try { await api('POST', `/api/automations/${a.id}/enabled`, { enabled: box.checked }); a.enabled = box.checked; box.closest('tr').classList.toggle('rule-off', !box.checked); toast(box.checked ? 'Rule enabled.' : 'Rule disabled.', 'ok'); } catch (err) { box.checked = !box.checked; toast(err.message, 'err'); } finally { box.disabled = false; }
          } })),
          h('td', {}, h('div', {}, a.trigger === 'area' ? a.camera : `${a.camera}: person moves`), a.trigger === 'area' && h('div', { title: `${a.motion === 'move' ? `A ${a.object} moves in the area` : `A ${a.object} stays in the area for ${duration(a.stayAfterSec)}`}. Ends after ${duration(a.endAfterSec || 120)} with nothing in the area.` }, h('span', { class: 'chip info' }, `${a.activity}: ${a.object || 'person'}, ${a.motion === 'move' ? 'moving' : duration(a.stayAfterSec)}`), a.check && h('div', { class: 'muted', title: 'What the detector sent at the last check' }, h('small', {}, areaCheckText(a))))),
          h('td', {}, a.alarm && h('div', {}, h('span', { class: 'chip warn', title: 'Sends a notification to the phones that turned on alarm notifications' }, 'Alarm notification')), (a.actions || []).length ? a.actions.map((x) => h('div', {}, x.type === 'scene' ? `Scene ${x.sceneName}: ${x.when === 'empty' ? 'Run when empty' : 'Run'}` : `${x.deviceName}: ${x.action === 'off' ? 'Off' : x.action === 'offEmpty' ? 'Off when empty' : 'On'}`)) : a.alarm ? null : Array.isArray(a.actions) ? h('span', { class: 'muted' }, 'Only records') : h('span', { class: 'chip warn' }, 'no device: Edit')),
          h('td', {}, h('div', {}, daysText(a.days)), h('div', { class: 'muted' }, hoursText(a))),
          h('td', {}, a.offAfterSec === 0 ? 'Never' : duration(a.offAfterSec)), h('td', {}, `${Math.round(a.minConfidence * 100)}%`),
          h('td', { class: 'actions' },
            h('button', { class: 'btn small', type: 'button', onclick: () => automationDialog(a) }, 'Edit'),
            h('button', { class: 'btn small', type: 'button', title: 'A new rule with the same settings, below this one', onclick: () => automationDialog(a, true) }, 'Copy'),
            h('button', { class: 'btn small danger', type: 'button', onclick: () => confirmDialog('Delete automation', `Delete "${a.name}"?`, 'Delete', async () => { await api('DELETE', `/api/automations/${a.id}`); toast('Automation deleted.'); loadAutomationSection(); }) }, 'Delete')))))))
      : h('span', { class: 'muted' }, 'No automations yet. Set up the smart devices first, then add an automation.'),
    autos.length > 1 && h('small', { class: 'muted' }, 'Rules run from top to bottom. Drag ⠿ up or down to move a rule.'));
  const rows = sec.querySelector('.rule-rows');
  if (rows) ruleDrag(rows);
  // Keep the detector status fresh while the page is open.
  const refresh = async () => {
    if (!statusBox.isConnected) return;
    try { switching = drawDetectorStatus(statusBox, await api('GET', '/api/detection')); } catch { /* next time */ }
    automationTimer = setTimeout(refresh, switching ? 2000 : 15000);
  };
  automationTimer = setTimeout(refresh, switching ? 2000 : 15000);
}

// Days: 0 = Sunday ... 6 = Saturday (the order of Date.getDay()).
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_PRESETS = { every: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekend: [0, 6] };
const HOUR_PRESETS = [
  { value: 'all', label: 'All day', from: '00:00', to: '00:00' },
  { value: 'day', label: 'Day (07:00-19:00)', from: '07:00', to: '19:00' },
  { value: 'night', label: 'Night (19:00-07:00)', from: '19:00', to: '07:00' },
];
function hoursText(a) {
  if (a.from === a.to) return 'All day';
  if (a.from === '07:00' && a.to === '19:00') return 'Day, 07:00-19:00';
  if (a.from === '19:00' && a.to === '07:00') return 'Night, 19:00-07:00';
  return `${a.from}-${a.to}`;
}
function daysText(days) {
  const d = [...new Set(Array.isArray(days) && days.length ? days : DAY_PRESETS.every)].sort();
  const key = d.join(',');
  if (key === DAY_PRESETS.every.join(',')) return 'Every day';
  if (key === DAY_PRESETS.weekdays.join(',')) return 'Weekdays';
  if (key === DAY_PRESETS.weekend.join(',')) return 'Weekend';
  return [...d.filter((x) => x), ...d.filter((x) => !x)].map((x) => DAY_NAMES[x]).join(', ');
}

// Days (Every day, Weekdays, Weekend or chosen days) and hours (All day, Day, Night or chosen).
function schedulePicker(v) {
  let days = new Set(v.days);
  const preset = h('select', { 'aria-label': 'Days' },
    h('option', { value: 'every' }, 'Every day'),
    h('option', { value: 'weekdays' }, 'Weekdays (Mon-Fri)'),
    h('option', { value: 'weekend' }, 'Weekend (Sat, Sun)'),
    h('option', { value: 'custom' }, 'Choose days'));
  const order = [1, 2, 3, 4, 5, 6, 0];
  const dayBtns = order.map((d) => h('button', { type: 'button', class: 'btn small', 'aria-pressed': 'false', onclick: () => {
    if (days.has(d)) { if (days.size > 1) days.delete(d); } else days.add(d);
    draw();
  } }, DAY_NAMES[d]));
  const draw = () => {
    const key = [...days].sort().join(',');
    preset.value = Object.keys(DAY_PRESETS).find((k) => DAY_PRESETS[k].join(',') === key) || 'custom';
    order.forEach((d, i) => { dayBtns[i].classList.toggle('on', days.has(d)); dayBtns[i].setAttribute('aria-pressed', String(days.has(d))); });
  };
  preset.onchange = () => { if (DAY_PRESETS[preset.value]) days = new Set(DAY_PRESETS[preset.value]); draw(); };
  // Hours: All day (From = To), Day, Night or chosen hours.
  const pick = HOUR_PRESETS.find((x) => x.from === v.from && x.to === v.to) || (v.from === v.to ? HOUR_PRESETS[0] : null);
  const hours = h('select', { 'aria-label': 'Hours' },
    HOUR_PRESETS.map((x) => h('option', { value: x.value, selected: pick === x }, x.label)),
    h('option', { value: 'custom', selected: !pick }, 'Choose hours'));
  const from = h('input', { type: 'time', required: true, 'aria-label': 'From', value: v.from === v.to ? '19:00' : v.from });
  const to = h('input', { type: 'time', required: true, 'aria-label': 'To', value: v.from === v.to ? '07:00' : v.to });
  const times = h('div', { class: 'sched-times' }, h('span', {}, 'From'), from, h('span', {}, 'to'), to);
  const showTimes = () => { const custom = hours.value === 'custom'; times.hidden = !custom; from.required = to.required = custom; };
  hours.onchange = showTimes;
  draw(); showTimes();
  const el = h('div', { class: 'sched' },
    preset,
    h('div', { class: 'sched-days', role: 'group', 'aria-label': 'Days' }, dayBtns),
    hours,
    times);
  return {
    el,
    get: () => {
      const x = HOUR_PRESETS.find((p) => p.value === hours.value);
      return { days: [...days].sort(), from: x ? x.from : from.value, to: x ? x.to : to.value, same: !x && from.value === to.value };
    },
  };
}

// What starts an automation: the camera, and "a person moves" or "stays in an
// area" (a moving person, or a vehicle, in an area of the picture for N
// seconds, with an activity name). The area is drawn on the live picture.
function watchPicker(cams, w) {
  const camera = h('select', { 'aria-label': 'Camera' }, cams.map((c) => h('option', { value: c.id, selected: c.id === w.cameraId }, c.name + (c.enabled ? '' : ' (disabled)'))));
  const when = w.trigger !== 'area' ? 'person' : w.motion === 'move' ? 'move' : 'stay';
  const trigger = h('select', { 'aria-label': 'What' },
    h('option', { value: 'person', selected: when === 'person' }, 'A person moves on the camera'),
    h('option', { value: 'stay', selected: when === 'stay' }, 'Something stays in an area'),
    h('option', { value: 'move', selected: when === 'move' }, 'Something moves in an area'));
  const object = h('select', { 'aria-label': 'Who or what' },
    [['person', 'A Person'], ['vehicle', 'Any vehicle (car, motorcycle, bus, truck)'], ['car', 'A car (car, bus, truck)'], ['motorcycle', 'A motorcycle'], ['cat', 'A cat']]
      .map(([v, l]) => h('option', { value: v, selected: (w.object || 'person') === v }, l)));
  const examples = { stay: { person: 'Cooking', vehicle: 'Parked', car: 'Car parked', motorcycle: 'Motorcycle parked', cat: 'Cat resting' }, move: { person: 'Someone passing', vehicle: 'Vehicle passing', car: 'Car passing', motorcycle: 'Motorcycle passing', cat: 'Cat passing' } };
  const allExamples = [...Object.values(examples.stay), ...Object.values(examples.move)];
  const activity = h('input', { type: 'text', maxlength: 30, value: w.activity || examples[when === 'move' ? 'move' : 'stay'][w.object || 'person'], 'aria-label': 'Activity name', spellcheck: false });
  const stayAfter = h('input', { type: 'number', min: 1, max: 3600, value: w.stayAfterSec || 120, 'aria-label': 'Stays for (seconds)' });
  const endAfter = h('input', { type: 'number', min: 1, max: 3600, value: w.endAfterSec || 120, 'aria-label': 'Ends after (seconds)' });
  const alarm = h('input', { type: 'checkbox', checked: !!w.alarm });
  const area = areaEditor(w.zone);
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
  const stayField = field('Stays for (seconds in the area)', stayAfter, '1-3600. 120 = 2 minutes. The AI checks an area every second. A person (moving to start), or a vehicle (moving or parked), must stay in the area this long; then it counts, with the number in the area.');
  const moveNote = h('small', { class: 'muted' }, 'Counts at once when one moves in the area, for example a car or a motorcycle passing the gate. One detection per passage. Mark the whole picture for "anywhere on the camera".');
  const motoNote = h('small', { class: 'muted' }, 'Small things: for far ones choose Video for AI: Main stream, or AI model: Large.');
  const alarmField = h('label', { class: 'field' }, h('span', {}, 'Alarm notification'),
    h('span', { class: 'check-row' }, alarm, ' Send an alarm notification to phones'),
    h('small', {}, 'Person only. Each detection of this rule, within its days and hours, sends a notification to the phones that turned on alarm notifications in the Gundil NVR app (menu: Alarm notifications).'));
  const areaPart = h('div', { class: 'area-part' },
    object,
    motoNote,
    area.el,
    field('Activity name', activity, 'Shown on the Detections tab and in the activity log, for example Cooking, Laundry, Parked or Car passing.'),
    stayField,
    moveNote,
    field('Ends after (seconds with nothing in the area)', endAfter, '1-3600. 120 = 2 minutes. The detection ends when nothing is in the area this long. The AI checks the area every second, and the portal checks the end every 2 seconds: below 3 seconds, one missed check can end it. The next one starts a new detection. Short: each passage is its own detection. Long: a short gap, like stepping out, stays one detection. Devices switch off by Switch off after, not by this.'),
    alarmField);
  const sync = () => {
    areaPart.hidden = trigger.value === 'person';
    stayField.hidden = trigger.value !== 'stay';
    moveNote.hidden = trigger.value !== 'move';
    motoNote.hidden = !['motorcycle', 'cat'].includes(object.value);
    alarmField.hidden = object.value !== 'person';
    if (allExamples.includes(activity.value)) activity.value = examples[trigger.value === 'move' ? 'move' : 'stay'][object.value];
    // A wide window while an area is marked: a bigger picture is easier to mark.
    const dlg = el.closest('dialog');
    if (dlg) dlg.classList.toggle('area-wide', !areaPart.hidden);
    if (dlg && !dlg.areaEsc) { // Esc in full screen leaves full screen, not the form
      dlg.areaEsc = true;
      dlg.addEventListener('cancel', (e) => { if (area.exitFull()) e.preventDefault(); });
    }
    if (areaPart.hidden) area.stop(); else area.show(cams.find((c) => c.id === camera.value));
  };
  camera.addEventListener('change', sync);
  trigger.addEventListener('change', sync);
  object.addEventListener('change', sync);
  const el = h('div', { class: 'watch' }, camera, trigger, areaPart);
  setTimeout(sync, 0); // after the dialog is open
  return {
    el,
    get: () => ({ cameraId: camera.value, trigger: trigger.value === 'person' ? 'person' : 'area', motion: trigger.value === 'move' ? 'move' : 'stay', object: object.value, activity: activity.value.trim(), zone: area.get(), stayAfterSec: stayAfter.value, endAfterSec: endAfter.value, alarm: alarm.checked }),
  };
}

// The area points of a rule: { points } or an older rectangle { x, y, w, h }.
const zonePoints = (z) => (!z ? null : Array.isArray(z.points) ? z.points.map((p) => [...p])
  : [[z.x, z.y], [z.x + z.w, z.y], [z.x + z.w, z.y + z.h], [z.x, z.y + z.h]]);

// The camera's live picture with the area: a free shape with dotted lines.
// Tap to add a corner, drag a corner to move it, double-tap (or hold) a corner
// to remove it. Values 0-1.
function areaEditor(zone) {
  let pts = zonePoints(zone) || [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]];
  let player = null; let shown = null;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'area-svg');
  svg.setAttribute('viewBox', '0 0 1000 1000');
  svg.setAttribute('preserveAspectRatio', 'none');
  const shape = document.createElementNS(NS, 'polygon');
  shape.setAttribute('class', 'area-shape');
  svg.append(shape);
  const handles = h('div', { class: 'area-handles' });
  const note = h('small', { class: 'muted' }, 'Connecting…');
  const stage = h('div', { class: 'area-stage', title: 'Tap to add a corner; drag a corner to move it' }, svg, handles);
  const r4 = (n) => Math.round(n * 10000) / 10000;
  const draw = () => {
    shape.setAttribute('points', pts.map(([x, y]) => `${x * 1000},${y * 1000}`).join(' '));
    shape.classList.toggle('open', pts.length < 3);
    handles.replaceChildren(...pts.map(([x, y], i) => h('div', { class: 'area-handle', 'data-i': i, style: `left:${x * 100}%;top:${y * 100}%`, title: 'Drag to move; double-tap to remove' })));
  };
  draw();
  const at = (e) => {
    const r = stage.getBoundingClientRect();
    return [r4(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))), r4(Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)))];
  };
  // Where a new corner goes: on the nearest edge.
  const insertAt = ([px, py]) => {
    if (pts.length < 3) return pts.length;
    let best = 0; let bestD = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const [ax, ay] = pts[i]; const [bx, by] = pts[(i + 1) % pts.length];
      const dx = bx - ax; const dy = by - ay;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = (ax + t * dx - px) ** 2 + (ay + t * dy - py) ** 2;
      if (d < bestD) { bestD = d; best = i + 1; }
    }
    return best;
  };
  const remove = (i) => { if (pts.length > 3) { pts.splice(i, 1); draw(); } };
  let drag = null; let hold = null; let lastTap = { i: -1, t: 0 };
  stage.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const handle = e.target.closest('.area-handle');
    let i;
    if (handle) {
      i = Number(handle.dataset.i);
      const now = Date.now();
      if (lastTap.i === i && now - lastTap.t < 400) { lastTap = { i: -1, t: 0 }; remove(i); return; }
      lastTap = { i, t: now };
      hold = setTimeout(() => { hold = null; drag = null; remove(i); }, 700);
    } else {
      if (pts.length >= 20) return;
      i = insertAt(at(e));
      pts.splice(i, 0, at(e));
      draw();
    }
    stage.setPointerCapture(e.pointerId);
    drag = { i, from: [e.clientX, e.clientY] };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (hold && Math.hypot(e.clientX - drag.from[0], e.clientY - drag.from[1]) > 6) { clearTimeout(hold); hold = null; }
    pts[drag.i] = at(e);
    draw();
  });
  const end = () => { clearTimeout(hold); hold = null; drag = null; };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  // Full screen: the picture as big as the screen allows, for fine marking.
  let editor = null;
  const fullBtn = h('button', { class: 'btn small primary', type: 'button', onclick: () => {
    const on = editor.classList.toggle('area-full');
    fullBtn.textContent = on ? 'Done' : 'Full screen';
  } }, 'Full screen');
  const tools = h('div', { class: 'area-tools' },
    fullBtn,
    h('button', { class: 'btn small', type: 'button', onclick: () => { pts = []; draw(); } }, 'Clear'),
    h('button', { class: 'btn small', type: 'button', onclick: () => { pts = [[0, 0], [1, 0], [1, 1], [0, 1]]; draw(); } }, 'Whole picture'));
  const stop = () => { if (player) player.stop(); player = null; shown = null; };
  const show = (cam) => {
    if (!cam || shown === cam.id) return;
    stop();
    shown = cam.id;
    note.textContent = 'Connecting…';
    player = new Player(cam, cam.hasSub ? 'sub' : 'main', (st, msg) => { note.textContent = st === 'live' ? 'Tap the picture to add corners around the area (any shape). Drag a corner to move it; double-tap or hold a corner to remove it.' : msg; });
    stage.prepend(player.video);
    // Marks are on the picture as shown: turned upright when the camera is mounted turned.
    orientVideo(stage, player.video, cam);
    // The picture's shape, so the stage keeps it (and the marks stay in place).
    stage.style.removeProperty('--ar');
    player.video.addEventListener('loadedmetadata', () => {
      if (player && player.video.videoWidth) stage.style.setProperty('--ar', String(shownRatio(cam, player.video)));
    });
    const watch = setInterval(() => { if (!stage.isConnected) { stop(); clearInterval(watch); } }, 1000);
  };
  editor = h('div', { class: 'area-editor' }, stage, tools, note);
  const exitFull = () => { if (!editor.classList.contains('area-full')) return false; editor.classList.remove('area-full'); fullBtn.textContent = 'Full screen'; return true; };
  return { el: editor, exitFull, get: () => (pts.length >= 3 ? { points: pts.map(([x, y]) => [r4(x), r4(y)]) } : null), show, stop };
}

// Device list of an automation: one row per device (On or Off) or scene (Run), Remove; Add.
function deviceActionList(choices, acts, devError) {
  if (!choices.length) {
    return { el: h('small', { class: 'muted' }, `${(devError || 'No device with an on/off switch in the Tuya project').replace(/\.?$/, '.')} This automation only records its detections.`), get: () => [] };
  }
  const rows = h('div', { class: 'act-rows' });
  const isScene = (v) => v.startsWith('s|');
  const valueOf = (x) => (x.type === 'scene' ? `s|${x.sceneId}` : `d|${x.deviceId}|${x.switchCode}`);
  const addRow = (x) => {
    const dev = h('select', { 'aria-label': 'Device or scene' },
      h('optgroup', { label: 'Devices' }, choices.filter((c) => !isScene(c.value)).map((c) => h('option', { value: c.value, selected: x && c.value === valueOf(x) }, c.label))),
      choices.some((c) => isScene(c.value)) && h('optgroup', { label: 'Scenes (Tap-to-Run)' }, choices.filter((c) => isScene(c.value)).map((c) => h('option', { value: c.value, selected: x && c.value === valueOf(x) }, c.label))));
    const act = h('select', { 'aria-label': 'On or off' },
      h('option', { value: 'on', selected: !x || x.action === 'on' || !x.action }, 'On'),
      h('option', { value: 'off', selected: x && x.action === 'off' }, 'Off'),
      h('option', { value: 'offEmpty', selected: x && x.action === 'offEmpty' }, 'Off when empty'));
    const run = h('select', { 'aria-label': 'When the scene runs' },
      h('option', { value: 'detection', selected: !x || x.when !== 'empty' }, 'Run'),
      h('option', { value: 'empty', selected: x && x.when === 'empty' }, 'Run when empty'));
    const sync = () => { act.hidden = isScene(dev.value); run.hidden = !act.hidden; };
    dev.addEventListener('change', sync);
    const row = h('div', { class: 'act-row' }, dev, h('span', {}, act, run), h('button', { class: 'btn small', type: 'button', onclick: () => row.remove() }, 'Remove'));
    sync();
    row.get = () => {
      const c = choices.find((y) => y.value === dev.value);
      return isScene(dev.value) ? { ...c.act, ...(run.value === 'empty' ? { when: 'empty' } : {}) } : { ...c.act, action: act.value };
    };
    rows.append(row);
  };
  for (const x of acts || []) addRow(x);
  const el = h('div', { class: 'act-list' }, rows, h('button', { class: 'btn small', type: 'button', onclick: () => addRow(null) }, 'Add device or scene'));
  return { el, get: () => [...rows.children].map((r) => r.get()) };
}

// What the detector reports: running or not, CPU or GPU, cameras, devices on.
function drawDetectorStatus(box, det) {
  const st = det.status;
  const cams = Object.values(st.cameras || {});
  const count = (s) => cams.filter((c) => c.state === s).length;
  // The detector applies a new CPU/GPU or model choice at its next check (a few seconds).
  const switching = det.enabled && st.online && cams.length > 0 && (st.processor !== det.processor || (st.model || 'standard') !== det.model);
  const chip = !det.enabled
    ? h('span', { class: 'chip dim' }, 'Person detection is off')
    : !st.online
      ? h('span', { class: 'chip err', title: st.lastSeen ? `Last seen ${new Date(st.lastSeen).toLocaleString()}` : 'Never seen' }, 'Detector not running')
      : switching
        ? h('span', { class: 'chip info' }, `Switching to ${det.processor.toUpperCase()}, ${det.model} model…`)
        : h('span', { class: 'chip ok' }, st.device ? `Running on ${st.device}, ${st.model || 'standard'} model` : 'Running on CPU (no camera to watch)');
  box.replaceChildren(...[
    h('div', { class: 'detect-line' }, chip,
      det.enabled && st.online && h('small', { class: 'muted' }, cams.length ? `Watching ${cams.length} camera(s): ${count('running')} running${count('error') ? `, ${count('error')} with errors` : ''}` : (det.resting || []).length ? 'No camera is watched now' : 'No enabled automation: no camera is watched')),
    det.enabled && (det.resting || []).length > 0 && h('small', { class: 'muted' }, `Not watched now (their rules are outside their days and hours): ${det.resting.join(', ')}`),
    !switching && det.processor === 'gpu' && st.online && st.device && !st.device.startsWith('GPU')
      && h('div', { class: 'banner' }, `GPU chosen, but the AI runs on the CPU${st.gpuError ? `: ${st.gpuError}` : '.'}`),
    // Video decoding per camera: on the GPU (NVDEC) when the AI runs there and it works.
    det.enabled && st.online && cams.some((c) => c.decoder) && h('small', { class: 'muted' }, `Video decoding: ${[['gpu', 'GPU'], ['cpu', 'CPU']].map(([k, l]) => [cams.filter((c) => c.decoder === k).length, l]).filter(([n]) => n).map(([n, l]) => `${n} camera(s) on the ${l}`).join(', ')}`),
    det.enabled && st.online && st.device.startsWith('GPU') && cams.some((c) => c.decodeError)
      && (() => {
        const failed = cams.filter((c) => c.decodeError);
        const next = Math.min(...failed.map((c) => c.gpuRetryIn ?? Infinity));
        return h('div', { class: 'banner' }, `GPU video decoding failed for ${failed.length} camera(s); they are decoded on the CPU: ${failed[0].decodeError}.${Number.isFinite(next) ? ` The GPU is tried again in ${Math.max(1, Math.round(next / 60))} min.` : ''}`);
      })(),
    (det.areas || []).length > 0 && h('small', { class: 'muted' }, 'Now: ' + det.areas.map((c) => `${c.activity} at ${c.name} (${c.count} ${c.object}${c.count === 1 ? '' : 's'} since ${new Date(c.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${c.counted ? '' : ', not counted yet'})`).join(', ')),
    det.devicesOn.length > 0 && h('small', { class: 'muted' }, 'Switched on now: ' + det.devicesOn.map((l) => `${l.name} (off at ${new Date(l.offAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })})`).join(', ')),
  ].filter(Boolean));
  return switching;
}

// ---------- Detections ----------
async function detectionsView(main) {
  const body = h('div', {});
  main.replaceChildren(body);
  const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // The picture: zoom with the buttons, the wheel or two fingers; one finger or the
  // mouse moves a zoomed picture. Enlarge (or a double-click) fills the screen.
  function show(e) {
    const img = h('img', { src: `/api/detections/${e.id}/snapshot`, alt: `Person on ${e.camera}`, draggable: false });
    let zoom = null;
    const zp = zoomPad(() => zoom);
    zp.pad.hidden = false;
    const box = h('div', { class: 'snap-box' }, img, zp.pad);
    const enlarge = h('button', { class: 'btn', type: 'button' }, 'Enlarge');
    const setBig = (on) => {
      dlg.classList.toggle('big', on);
      enlarge.textContent = on ? 'Smaller' : 'Enlarge';
      zoom.reset();
    };
    enlarge.addEventListener('click', () => setBig(!dlg.classList.contains('big')));
    box.addEventListener('dblclick', (ev) => { if (!ev.target.closest('.zoom-pad')) setBig(!dlg.classList.contains('big')); });
    const dlg = h('dialog', { class: 'snapshot' }, box,
      h('div', { class: 'bar' }, h('b', {}, `${e.camera}, ${when(e.t)}`), h('div', { class: 'spacer' }), enlarge, h('button', { class: 'btn', onclick: () => dlg.close() }, 'Close')));
    zoom = digitalZoom(box, img, zp.show);
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }
  async function load() {
    const list = await api('GET', '/api/detections?limit=200');
    if (!main.isConnected) return;
    body.replaceChildren(
      pageHead('Detections', 'People, vehicles and activities in areas seen by the AI, newest first, with what the automations did',
        h('button', { class: 'btn', onclick: load }, 'Refresh'),
        h('button', { class: 'btn danger', disabled: !list.length, onclick: () => confirmDialog('Clear detections', 'Delete every detection and its picture? This cannot be undone.', 'Clear', async () => { await api('DELETE', '/api/detections'); toast('Detections cleared.'); await load(); }) }, 'Clear')),
      automationTabs(),
      list.length
        ? h('div', { class: 'detections' }, list.map((e) => h('div', { class: 'card detection' },
          e.snapshot
            ? h('button', { class: 'det-img', type: 'button', title: 'Show larger', onclick: () => show(e) }, h('img', { src: `/api/detections/${e.id}/snapshot`, alt: `Person on ${e.camera}`, loading: 'lazy', onerror: (ev) => ev.target.parentNode.replaceWith(h('div', { class: 'det-img none' }, 'Picture not available')) }))
            : h('div', { class: 'det-img none' }, 'No picture'),
          h('div', { class: 'det-text' },
            h('div', { class: 'det-head' }, h('b', {}, e.camera),
              h('span', { class: 'det-chips' },
                e.kind === 'area' && h('span', { class: 'chip warn', title: e.rule || '' }, e.activity),
                ((e.count || 1) > 1 || (e.object && e.object !== 'person')) && h('span', { class: 'chip dim' }, `${e.count || 1} ${e.object || 'person'}${(e.count || 1) === 1 ? '' : 's'}`),
                h('span', { class: 'chip info' }, `${Math.round(e.confidence * 100)}%`))),
            e.rule && h('small', {}, e.kind === 'area' ? e.rule : `${e.rule.includes(', ') ? 'Rules' : 'Rule'}: ${e.rule}`),
            h('small', { class: 'muted' }, e.last && e.last.slice(0, 16) !== e.t.slice(0, 16) ? `${when(e.t)} – ${when(e.last)}` : when(e.t)),
            e.actions.length ? h('ul', {}, e.actions.map((a) => h('li', {}, a.text))) : h('small', { class: 'muted' }, 'No device switched')))))
        : h('div', { class: 'card table-empty' }, 'No detections yet. Turn on person detection and add an automation on the Automations page.'));
  }
  await load();
}

// ---------- boot ----------
async function boot() {
  try {
    state.branding = await fetch('/api/branding').then((r) => r.json());
    applyIcons();
  } catch { /* keep the Gundil images */ }
  try {
    const me = () => fetch('/api/me').then((r) => (r.ok ? r.json() : null));
    // Not signed in: a remembered device signs in by itself (not right after the idle sign-out).
    let m = await me();
    if (!m && !store.get('idleOut', sessionStorage) && await rememberedSignIn()) m = await me();
    if (m) {
      Object.assign(state, { user: m.user, settings: m.settings, layouts: m.layouts, maxCams: m.maxCamerasPerGroup });
      store.set('idleOut', null, sessionStorage);
    }
  } catch { /* offline: fall through to login */ }
  render();
}
window.addEventListener('hashchange', render);
boot();
