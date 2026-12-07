'use strict';
// Automations: a person seen on a camera switches Tuya devices (lights, plugs,
// fans, ...), only within the automation's hours. An area automation
// (trigger 'area') waits until something stays in its area of the picture for
// stayAfterSec: a moving person (object 'person': cooking at the stove, the
// laundry) or a vehicle, moving or parked (object 'vehicle'). That is one
// detection named after its activity ("Cooking", "Parked"), with the number of
// people or vehicles in the area. Each device of a rule is set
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
const AREA_GAP_MS = 2 * 60 * 1000; // nothing in the area for this long ends the activity
const IN_AREA = 0.25; // part of a box that must lie in the area

// How much a box and the area overlap: the part of the box in the area, and
// the part of the area the box covers (0-1 each).
function overlap(p, zone) {
  const [x1, y1, x2, y2] = p;
  if (!(x2 > x1) || !(y2 > y1) || !(zone.w > 0) || !(zone.h > 0)) return { box: 0, area: 0 };
  const ix = Math.max(0, Math.min(x2, zone.x + zone.w) - Math.max(x1, zone.x));
  const iy = Math.max(0, Math.min(y2, zone.y + zone.h) - Math.max(y1, zone.y));
  return { box: (ix * iy) / ((x2 - x1) * (y2 - y1)), area: (ix * iy) / (zone.w * zone.h) };
}

// boxes: [[x1, y1, x2, y2, score, n], ...], 0-1 of the picture (n: moving for
// persons, the class for vehicles). zone: { x, y, w, h }, 0-1. In the area: a
// quarter of the box is in it, or the box covers a quarter of it (a small area
// such as a stove top, next to a tall person box).
function inArea(boxes, zone, minScore) {
  return (Array.isArray(boxes) ? boxes : []).filter((p) => {
    if (!(p[4] >= minScore)) return false;
    const o = overlap(p, zone);
    return o.box >= IN_AREA || o.area >= IN_AREA;
  });
}
const counted = (n, object = 'person') => `${n} ${object}${n === 1 ? '' : 's'}`;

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
  const areas = new Map(); // automation id -> { since, lastIn, count, id (detection, once it counts), noted:Set }
  const checks = new Map(); // automation id -> what the last report showed (for Settings)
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

  // "On" device of a rule that never switches off (offAfterSec 0): switch on
  // once per episode; nothing switches it off later.
  async function switchOnStay(a, act, ep, cam) {
    const key = keyOf(act);
    const note = `${a.id}|stay|${key}`;
    if (ep.noted.has(note) || busy.has(key)) return;
    ep.noted.add(note);
    busy.add(key);
    try {
      await tuya().setSwitch(act.deviceId, act.switchCode, true);
      if (devicesOn()[key]) { delete devicesOn()[key]; store.save(); } // on by another rule: now it stays on
      detections.addAction(ep.id, `${deviceName(act)} switched on (stays on)`);
      log('Device switched on', `${deviceName(act)}: person on ${cam.name}, stays on`);
    } catch (e) {
      ep.noted.delete(note); // try again at the next event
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

  // A Tap-to-Run scene: runs once per episode.
  async function runSceneOnce(a, act, ep, cam) {
    const note = `${a.id}|scene|${act.sceneId}`;
    if (ep.noted.has(note)) return;
    ep.noted.add(note);
    try {
      await tuya().runScene(act);
      detections.addAction(ep.id, `Scene ${act.sceneName} ran`);
      log('Scene run', `${act.sceneName}: ${a.name} on ${cam.name}`);
    } catch (e) {
      ep.noted.delete(note); // try again at the next event
      detections.addAction(ep.id, `Scene ${act.sceneName}: could not run (${e.message})`);
      log('Scene failed', `${act.sceneName}: ${e.message}`);
    }
  }

  // The devices and scenes of one automation, within its hours.
  async function runActions(a, ep, cam, now) {
    const acts = Array.isArray(a.actions) ? a.actions : [];
    if (!acts.length) return;
    if (!inHours(a.from, a.to)) {
      if (!ep.noted.has(a.id)) {
        ep.noted.add(a.id);
        detections.addAction(ep.id, `${a.name}: nothing switched (outside ${a.from}-${a.to})`);
      }
      return;
    }
    // 0: never switch off.
    const offAfterSec = Number.isInteger(a.offAfterSec) && a.offAfterSec >= 0 ? a.offAfterSec : 300;
    for (const act of acts) {
      if (act.type === 'scene') await runSceneOnce(a, act, ep, cam);
      else if (act.action === 'off') await switchOffNow(a, act, ep, cam);
      else if (offAfterSec === 0) await switchOnStay(a, act, ep, cam);
      else await switchOnFor(act, offAfterSec, ep, cam, now);
    }
  }

  // An area automation: a moving person, or a vehicle, in the area for stayAfterSec.
  async function areaEvent(a, cam, persons, vehicles, jpeg, now) {
    const object = a.object === 'vehicle' ? 'vehicle' : 'person';
    const boxes = (Array.isArray(object === 'vehicle' ? vehicles : persons) ? (object === 'vehicle' ? vehicles : persons) : []);
    const inside = inArea(boxes, a.zone, a.minConfidence);
    let c = areas.get(a.id);
    const running = c && now - c.lastIn <= AREA_GAP_MS;
    // What this report showed, for Settings ("Last check").
    const best = boxes.reduce((m, p) => { const o = overlap(p, a.zone); return Math.max(m, o.box, o.area); }, 0);
    const check = { at: now, seen: boxes.length, inside: inside.length, moving: inside.some((p) => p[5]), best: Math.round(best * 100), low: boxes.filter((p) => !(p[4] >= a.minConfidence)).length };
    checks.set(a.id, check);
    // A person must move in the area to start it (a poster does not); then a
    // person who stands still keeps it going. A vehicle may be parked.
    if (!inside.length || (object === 'person' && !running && !check.moving)) return;
    const confidence = Math.max(...inside.map((p) => p[4]));
    if (!c || now - c.lastIn > AREA_GAP_MS) {
      if (c) endArea(a.id, c);
      c = { since: now, lastIn: now, count: inside.length, id: null, noted: new Set() };
      areas.set(a.id, c);
    }
    c.lastIn = now;
    c.count = Math.max(c.count, inside.length);
    if (!c.id) {
      if (now - c.since < (a.stayAfterSec || 120) * 1000) return;
      const activity = a.activity || 'Activity';
      const entry = detections.add({ cameraId: cam.id, camera: cam.name, confidence, jpeg, kind: 'area', activity, object, rule: a.name, count: inside.length });
      c.id = entry.id;
      c.activity = activity;
      c.object = object;
      log(`${activity} detected`, `${cam.name}, ${a.name}: ${counted(inside.length, object)} in the area for ${duration(Math.round((now - c.since) / 1000))}`);
    } else {
      detections.touch(c.id, confidence, inside.length);
    }
    await runActions(a, c, cam, now);
  }

  function endArea(id, c) {
    areas.delete(id);
    if (c.id) detections.addAction(c.id, `${c.activity} ended: no ${c.object === 'vehicle' ? 'vehicle' : 'one'} in the area for ${duration(AREA_GAP_MS / 1000)}`);
  }

  // confidence: the best moving person (0 when the event has only vehicles).
  async function handleEvent({ cameraId, confidence, jpeg, persons, vehicles }) {
    if (!db.detection.enabled) return { ignored: 'person detection is off' };
    const cam = db.cameras.find((c) => c.id === cameraId);
    if (!cam) return { ignored: 'unknown camera' };
    const mine = db.automations.filter((a) => a.enabled && a.cameraId === cameraId);
    const autos = mine.filter((a) => a.trigger !== 'area' && confidence > 0 && confidence >= a.minConfidence);
    const zoned = mine.filter((a) => a.trigger === 'area' && a.zone);
    if (!autos.length && !zoned.length) return { ignored: 'no automation for this camera at this confidence' };

    const now = Date.now();
    // People in this event (an older detector sends no list: 1).
    const count = Array.isArray(persons) && persons.length ? persons.length : 1;
    for (const a of zoned) await areaEvent(a, cam, persons, vehicles, jpeg, now);
    if (!autos.length) return { areas: zoned.map((a) => a.id).filter((id) => areas.has(id)) };

    let ep = episodes.get(cameraId);
    if (!ep || now - ep.lastAt > EPISODE_GAP_MS) {
      const entry = detections.add({ cameraId, camera: cam.name, confidence, jpeg, count });
      ep = { id: entry.id, lastAt: now, noted: new Set() };
      episodes.set(cameraId, ep);
      log('Person detected', `${cam.name} (${count > 1 ? `${counted(count)}, ` : ''}${Math.round(confidence * 100)}%)`);
    } else {
      ep.lastAt = now;
      detections.touch(ep.id, confidence, count);
    }

    for (const a of autos) await runActions(a, ep, cam, now);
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

  // Every 2 s: end the activities with nothing in their area; switch off the devices whose time is up.
  async function tick() {
    const now = Date.now();
    for (const [id, c] of areas) if (now - c.lastIn > AREA_GAP_MS) endArea(id, c);
    for (const [key, st] of Object.entries(devicesOn())) {
      // A missing or broken time switches off now rather than never.
      if (!Number.isFinite(st.offAt) || st.offAt <= now) await switchOff(key, `no person for ${duration(st.offAfterSec)}`);
    }
  }

  // Person detection turned off: switch off what this feature switched on.
  async function allOff(reason) {
    episodes.clear();
    for (const [id, c] of areas) endArea(id, c);
    for (const key of Object.keys(devicesOn())) await switchOff(key, reason);
  }

  // Area activities now, for Settings: [{ automationId, since, count, counted }].
  const areasNow = () => [...areas].map(([id, c]) => ({ automationId: id, since: c.since, count: c.count, counted: !!c.id }));
  const areaCheck = (id) => checks.get(id) || null;

  return { handleEvent, tick, allOff, areasNow, areaCheck, devicesOn: () => Object.values(devicesOn()) };
}

module.exports = { create, inHours, minutes, duration, inArea, overlap, AREA_GAP_MS };
