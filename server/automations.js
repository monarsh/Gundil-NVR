'use strict';
// Automations: a person seen on a camera switches on a Tuya device (a light,
// a plug, a fan, ...), only within
// the automation's hours, and switches it off again after N seconds without a
// person. The detector container only reports "person on camera X"; every
// rule and every secret lives here.
//
// Devices this feature switched on are kept in db.meta.devicesOn, keyed by
// "<deviceId>|<switch code>", with the time they go off, so a portal restart
// still switches them off.
const EPISODE_GAP_MS = 60 * 1000; // no person for this long ends an episode
const OFF_RETRY_LOG_EVERY = 20; // failed switch-off attempts between log lines
const OFF_RETRY_MS = 30 * 1000; // wait after a failed switch-off

// 300 -> "5 min", 90 -> "1 min 30 s", 45 -> "45 s"
function duration(sec) {
  if (!Number.isFinite(sec)) return '?';
  const m = Math.floor(sec / 60); const s = sec % 60;
  return [m && `${m} min`, (s || !m) && `${s} s`].filter(Boolean).join(' ');
}

function minutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// Is `date` (local time, TZ of the server) within from-to? The range may cross
// midnight (19:00-07:00). from === to means all day.
function inHours(from, to, date = new Date()) {
  const f = minutes(from); const t = minutes(to);
  if (f === null || t === null || f === t) return true;
  const cur = date.getHours() * 60 + date.getMinutes();
  return f < t ? cur >= f && cur < t : cur >= f || cur < t;
}

function create({ db, store, activity, detections, tuya }) {
  const episodes = new Map(); // cameraId -> { id, lastAt, noted:Set }
  const busy = new Set(); // device keys with a command in flight
  const devicesOn = () => (db.meta.devicesOn = db.meta.devicesOn && typeof db.meta.devicesOn === 'object' ? db.meta.devicesOn : {});
  const log = (action, detail) => activity.add({ user: 'portal', role: '', action, detail });
  const deviceName = (a) => a.deviceName || a.deviceId;

  async function handleEvent({ cameraId, confidence, jpeg }) {
    if (!db.detection.enabled) return { ignored: 'person detection is off' };
    const cam = db.cameras.find((c) => c.id === cameraId);
    if (!cam) return { ignored: 'unknown camera' };
    const autos = db.automations.filter((a) => a.enabled && a.cameraId === cameraId && confidence >= a.minConfidence);
    if (!autos.length) return { ignored: 'no automation for this camera at this confidence' };

    const now = Date.now();
    let ep = episodes.get(cameraId);
    if (!ep || now - ep.lastAt > EPISODE_GAP_MS) {
      const entry = detections.add({ cameraId, camera: cam.name, confidence, jpeg });
      ep = { id: entry.id, lastAt: now, noted: new Set() };
      episodes.set(cameraId, ep);
      log('Person detected', `${cam.name} (${Math.round(confidence * 100)}%)`);
    } else {
      ep.lastAt = now;
      detections.touch(ep.id, confidence);
    }

    for (const a of autos) {
      if (!inHours(a.from, a.to)) {
        if (!ep.noted.has(a.id)) {
          ep.noted.add(a.id);
          detections.addAction(ep.id, `${deviceName(a)}: not switched (outside ${a.from}-${a.to})`);
        }
        continue;
      }
      const key = `${a.deviceId}|${a.switchCode}`;
      const offAfterSec = Number.isInteger(a.offAfterSec) && a.offAfterSec > 0 ? a.offAfterSec : 300;
      const offAt = now + offAfterSec * 1000;
      const st = devicesOn()[key];
      if (st) { // already on (by this feature): keep it on longer
        if (!(st.offAt >= offAt)) { st.offAt = offAt; st.offAfterSec = offAfterSec; store.save(); }
        continue;
      }
      if (busy.has(key)) continue;
      busy.add(key);
      try {
        await tuya().setSwitch(a.deviceId, a.switchCode, true);
        devicesOn()[key] = { deviceId: a.deviceId, code: a.switchCode, name: deviceName(a), onAt: now, offAt, offAfterSec, fails: 0 };
        store.save();
        detections.addAction(ep.id, `${deviceName(a)} switched on`);
        log('Device switched on', `${deviceName(a)}: person on ${cam.name}`);
      } catch (e) {
        detections.addAction(ep.id, `${deviceName(a)}: could not switch on (${e.message})`);
        log('Device switch failed', `${deviceName(a)}: ${e.message}`);
      } finally {
        busy.delete(key);
      }
    }
    return { episode: ep.id };
  }

  async function switchOff(key, reason) {
    const st = devicesOn()[key];
    if (!st || busy.has(key)) return;
    busy.add(key);
    try {
      await tuya().setSwitch(st.deviceId, st.code, false);
      delete devicesOn()[key];
      store.save();
      log('Device switched off', `${st.name}: ${reason}`);
    } catch (e) {
      st.fails = (st.fails || 0) + 1;
      st.offAt = Date.now() + OFF_RETRY_MS;
      store.save();
      if (st.fails % OFF_RETRY_LOG_EVERY === 1) log('Device switch failed', `${st.name}: could not switch off (${e.message}); trying again`);
    } finally {
      busy.delete(key);
    }
  }

  // Every 2 s: switch off the devices whose time is up.
  async function tick() {
    const now = Date.now();
    for (const [key, st] of Object.entries(devicesOn())) {
      // A missing or broken time switches off now rather than never.
      if (!Number.isFinite(st.offAt) || st.offAt <= now) await switchOff(key, `no person for ${duration(st.offAfterSec)}`);
    }
  }

  // Person detection turned off: switch off what this feature switched on.
  async function allOff(reason) {
    episodes.clear();
    for (const key of Object.keys(devicesOn())) await switchOff(key, reason);
  }

  return { handleEvent, tick, allOff, devicesOn: () => Object.values(devicesOn()) };
}

module.exports = { create, inHours, minutes, duration };
