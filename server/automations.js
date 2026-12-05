'use strict';
// Automations: a person seen on a camera switches Tuya devices (lights, plugs,
// fans, ...), only within the automation's hours. Each device of a rule is set
// to "on" (switched off again after N seconds without a person) or "off"
// (switched off once per episode; it stays off). The detector container only reports "person on camera X"; every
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
  const deviceName = (act) => act.deviceName || act.deviceId;
  const keyOf = (act) => `${act.deviceId}|${act.switchCode}`;

  // "On" device: switch on; it goes off after offAfterSec without a person.
  async function switchOnFor(act, offAfterSec, ep, cam, now) {
    const key = keyOf(act);
    const offAt = now + offAfterSec * 1000;
    const st = devicesOn()[key];
    if (st) { // already on (by this feature): keep it on longer
      if (!(st.offAt >= offAt)) { st.offAt = offAt; st.offAfterSec = offAfterSec; store.save(); }
      return;
    }
    if (busy.has(key)) return;
    busy.add(key);
    try {
      await tuya().setSwitch(act.deviceId, act.switchCode, true);
      devicesOn()[key] = { deviceId: act.deviceId, code: act.switchCode, name: deviceName(act), onAt: now, offAt, offAfterSec, fails: 0 };
      store.save();
      detections.addAction(ep.id, `${deviceName(act)} switched on`);
      log('Device switched on', `${deviceName(act)}: person on ${cam.name}`);
    } catch (e) {
      detections.addAction(ep.id, `${deviceName(act)}: could not switch on (${e.message})`);
      log('Device switch failed', `${deviceName(act)}: ${e.message}`);
    } finally {
      busy.delete(key);
    }
  }

  // "Off" device: switch off once per episode; it stays off.
  async function switchOffNow(a, act, ep, cam) {
    const key = keyOf(act);
    const note = `${a.id}|off|${key}`;
    if (ep.noted.has(note) || busy.has(key)) return;
    ep.noted.add(note);
    busy.add(key);
    try {
      await tuya().setSwitch(act.deviceId, act.switchCode, false);
      if (devicesOn()[key]) { delete devicesOn()[key]; store.save(); } // switched on by another rule
      detections.addAction(ep.id, `${deviceName(act)} switched off`);
      log('Device switched off', `${deviceName(act)}: person on ${cam.name}`);
    } catch (e) {
      ep.noted.delete(note); // try again at the next event
      detections.addAction(ep.id, `${deviceName(act)}: could not switch off (${e.message})`);
      log('Device switch failed', `${deviceName(act)}: ${e.message}`);
    } finally {
      busy.delete(key);
    }
  }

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
      const acts = Array.isArray(a.actions) ? a.actions : [];
      if (!inHours(a.from, a.to)) {
        if (!ep.noted.has(a.id)) {
          ep.noted.add(a.id);
          detections.addAction(ep.id, `${a.name}: nothing switched (outside ${a.from}-${a.to})`);
        }
        continue;
      }
      const offAfterSec = Number.isInteger(a.offAfterSec) && a.offAfterSec > 0 ? a.offAfterSec : 300;
      for (const act of acts) {
        if (act.action === 'off') await switchOffNow(a, act, ep, cam);
        else await switchOnFor(act, offAfterSec, ep, cam, now);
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
