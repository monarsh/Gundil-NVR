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
const AREA_GAP_MS = 2 * 60 * 1000; // default: nothing in the area for this long ends the activity
// A rule's own "Ends after" (endAfterSec, 1-3600), else AREA_GAP_MS.
const areaGap = (a) => (Number.isInteger(a.endAfterSec) && a.endAfterSec > 0 ? a.endAfterSec * 1000 : AREA_GAP_MS);
const IN_AREA = 0.25; // part of a box that must lie in the area

// What an area rule watches: the kind (object) and the COCO classes of vehicles.
const OBJECTS = { person: 'person', vehicle: 'vehicle', car: 'car', motorcycle: 'motorcycle', cat: 'cat' };
// COCO classes: car 2, motorcycle 3, bus 5, truck 7, cat 15 (the detector sends them in "vehicles").
const VEHICLE_CLASSES = { vehicle: [2, 3, 5, 7], car: [2, 5, 7], motorcycle: [3], cat: [15] };

// An area: { points: [[x, y], ...] } (any shape), or a rectangle { x, y, w, h }.
function zonePoints(zone) {
  if (zone && Array.isArray(zone.points)) return zone.points;
  if (!zone) return [];
  return [[zone.x, zone.y], [zone.x + zone.w, zone.y], [zone.x + zone.w, zone.y + zone.h], [zone.x, zone.y + zone.h]];
}
// The picture as the camera is mounted: mirrored first, then turned clockwise
// (rotation 0, 90, 180 or 270). Areas are kept in the turned picture, as the
// people see it. raw <-> shown, for points 0-1.
function shownPoint([x, y], { rotation = 0, mirror = false } = {}) {
  if (mirror) x = 1 - x;
  if (rotation === 90) return [1 - y, x];
  if (rotation === 180) return [1 - x, 1 - y];
  if (rotation === 270) return [y, 1 - x];
  return [x, y];
}
function rawPoint([u, v], { rotation = 0, mirror = false } = {}) {
  let x = u; let y = v;
  if (rotation === 90) { x = v; y = 1 - u; }
  if (rotation === 180) { x = 1 - u; y = 1 - v; }
  if (rotation === 270) { x = 1 - v; y = u; }
  return [mirror ? 1 - x : x, y];
}
// An area drawn for the old turn, for the new turn: the same place in the scene.
function turnZone(zone, from, to) {
  const r4 = (n) => Math.round(n * 10000) / 10000;
  return { points: zonePoints(zone).map((p) => shownPoint(rawPoint(p, from), to).map(r4)) };
}
function polyArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]; const [x2, y2] = pts[(i + 1) % pts.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}
// The part of a polygon inside a rectangle (Sutherland-Hodgman, one edge at a time).
function clipToBox(pts, x1, y1, x2, y2) {
  const edges = [[(p) => p[0] >= x1, (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= x2, (a, b) => [x2, a[1] + ((b[1] - a[1]) * (x2 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= y1, (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1]],
    [(p) => p[1] <= y2, (a, b) => [a[0] + ((b[0] - a[0]) * (y2 - a[1])) / (b[1] - a[1]), y2]]];
  let out = pts;
  for (const [inside, cut] of edges) {
    const src = out; out = [];
    for (let i = 0; i < src.length; i++) {
      const a = src[(i + src.length - 1) % src.length]; const b = src[i];
      if (inside(b)) { if (!inside(a)) out.push(cut(a, b)); out.push(b); } else if (inside(a)) out.push(cut(a, b));
    }
    if (!out.length) break;
  }
  return out;
}

// How much a box and the area overlap: the part of the box in the area, and
// the part of the area the box covers (0-1 each).
function overlap(p, zone) {
  const [x1, y1, x2, y2] = p;
  const pts = zonePoints(zone);
  const zoneArea = pts.length >= 3 ? polyArea(pts) : 0;
  if (!(x2 > x1) || !(y2 > y1) || !(zoneArea > 0)) return { box: 0, area: 0 };
  const shared = polyArea(clipToBox(pts, x1, y1, x2, y2));
  return { box: shared / ((x2 - x1) * (y2 - y1)), area: shared / zoneArea };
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
const counted = (n, object = 'person') => `${n} ${OBJECTS[object] || object}${n === 1 ? '' : 's'}`;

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

// Days: 0 = Sunday ... 6 = Saturday. No list (old rules) = every day.
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ruleDays = (a) => (Array.isArray(a.days) && a.days.length ? a.days : ALL_DAYS);
function daysText(days) {
  const d = [...new Set(Array.isArray(days) && days.length ? days : ALL_DAYS)].sort();
  const key = d.join('');
  if (key === '0123456') return 'Every day';
  if (key === '12345') return 'Weekdays';
  if (key === '06') return 'Weekend';
  return [...d.filter((x) => x), ...d.filter((x) => !x)].map((x) => DAY_NAMES[x]).join(', ');
}

// Is `date` within the rule's days and hours? Hours that cross midnight
// (Fri 19:00-07:00) belong to the day they start: Saturday 02:00 is Friday's.
function inSchedule(a, date = new Date()) {
  if (!inHours(a.from, a.to, date)) return false;
  const f = minutes(a.from); const t = minutes(a.to);
  const cur = date.getHours() * 60 + date.getMinutes();
  const overnight = f !== null && t !== null && f > t && cur < t;
  const day = (date.getDay() + (overnight ? 6 : 0)) % 7;
  return ruleDays(a).includes(day);
}

const hoursText = (a) => (a.from === a.to ? 'all day'
  : a.from === '07:00' && a.to === '19:00' ? 'day 07:00-19:00'
    : a.from === '19:00' && a.to === '07:00' ? 'night 19:00-07:00' : `${a.from}-${a.to}`);
const scheduleText = (a) => `${daysText(a.days)}, ${hoursText(a)}`;

// "When empty" actions: a device set to Off when empty (action 'offEmpty') or a
// scene with when 'empty' runs once when the rule's area has had nothing in it
// for offAfterSec (an air conditioner when no one is in the room).
const isEmptyAction = (act) => (act.type === 'scene' ? act.when === 'empty' : act.action === 'offEmpty');

// watching(cameraId): is the detector watching this camera now? While it is
// not, a room cannot be called empty.
// alarm(info): an area rule for a person with "Alarm notification" on started its
// activity within its hours (server/alarms.js sends it to the phones).
function create({ db, store, activity, detections, tuya, watching = () => true, alarm = () => {} }) {
  const episodes = new Map(); // cameraId -> { id, lastAt, noted:Set }
  const areas = new Map(); // automation id -> { since, lastIn, count, id (detection, once it counts), noted:Set }
  const checks = new Map(); // automation id -> what the last report showed (for Settings)
  const empties = new Map(); // automation id -> { lastIn, fired, retryAt } for "when empty" actions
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
    if (!inSchedule(a, new Date(now))) {
      if (!ep.noted.has(a.id)) {
        ep.noted.add(a.id);
        detections.addAction(ep.id, `${a.name}: nothing switched (outside ${scheduleText(a)})`);
      }
      return;
    }
    // 0: never switch off.
    const offAfterSec = Number.isInteger(a.offAfterSec) && a.offAfterSec >= 0 ? a.offAfterSec : 300;
    for (const act of acts) {
      if (isEmptyAction(act)) continue; // runs when the area is empty (emptyTick)
      if (act.type === 'scene') await runSceneOnce(a, act, ep, cam);
      else if (act.action === 'off') await switchOffNow(a, act, ep, cam);
      else if (offAfterSec === 0) await switchOnStay(a, act, ep, cam);
      else await switchOnFor(act, offAfterSec, ep, cam, now);
    }
  }

  // An area automation: a moving person, or a vehicle, in the area for stayAfterSec.
  // The boxes an area rule watches, as [x1, y1, x2, y2, score, moving]:
  // persons, or the vehicles of its kind (vehicles: [..., class, moving]).
  function watched(a, persons, vehicles) {
    const list = (x) => (Array.isArray(x) ? x : []);
    const object = OBJECTS[a.object] || 'person';
    if (object === 'person') return list(persons);
    const classes = VEHICLE_CLASSES[object];
    return list(vehicles).filter((v) => classes.includes(v[5])).map((v) => [...v.slice(0, 5), v[6] ? 1 : 0]);
  }

  // An area automation. motion 'stay': something in the area for stayAfterSec
  // (a person must move to start it; a still one keeps it going; a vehicle may
  // be parked). motion 'move': something moving in the area counts at once
  // (a car or motorcycle passing the gate).
  async function areaEvent(a, cam, persons, vehicles, jpeg, now) {
    const object = OBJECTS[a.object] || 'person';
    const moveRule = a.motion === 'move';
    const boxes = watched(a, persons, vehicles);
    const all = inArea(boxes, a.zone, a.minConfidence);
    const inside = moveRule ? all.filter((p) => p[5]) : all;
    let c = areas.get(a.id);
    const gap = areaGap(a);
    const running = c && now - c.lastIn <= gap;
    // What this report showed, for the rules table ("Last check").
    const best = boxes.reduce((m, p) => { const o = overlap(p, a.zone); return Math.max(m, o.box, o.area); }, 0);
    const check = { at: now, seen: boxes.length, inside: all.length, moving: all.some((p) => p[5]), best: Math.round(best * 100), low: boxes.filter((p) => !(p[4] >= a.minConfidence)).length };
    checks.set(a.id, check);
    if (all.length && (a.actions || []).some(isEmptyAction)) empties.set(a.id, { lastIn: now, fired: false }); // not empty: (re)arm "when empty"
    if (!inside.length || (object === 'person' && !moveRule && !running && !check.moving)) return;
    const confidence = Math.max(...inside.map((p) => p[4]));
    if (!c || now - c.lastIn > gap) {
      if (c) endArea(a.id, c);
      c = { since: now, lastIn: now, count: inside.length, id: null, noted: new Set() };
      areas.set(a.id, c);
    }
    c.lastIn = now;
    c.gap = gap;
    c.count = Math.max(c.count, inside.length);
    if (!c.id) {
      if (!moveRule && now - c.since < (a.stayAfterSec || 120) * 1000) return;
      const activity = a.activity || 'Activity';
      const entry = detections.add({ cameraId: cam.id, camera: cam.name, confidence, jpeg, kind: 'area', activity, object, rule: a.name, count: inside.length });
      c.id = entry.id;
      c.activity = activity;
      c.object = object;
      log(`${activity} detected`, `${cam.name}, ${a.name}: ${counted(inside.length, object)} ${moveRule ? 'moving in the area' : `in the area for ${duration(Math.round((now - c.since) / 1000))}`}`);
      if (a.alarm && object === 'person' && inSchedule(a, new Date(now))) {
        alarm({ cameraId: cam.id, groupId: cam.groupId, camera: cam.name, activity, rule: a.name, count: inside.length, detectionId: entry.id });
        detections.addAction(entry.id, 'Alarm notification sent');
      }
    } else {
      detections.touch(c.id, confidence, inside.length);
    }
    await runActions(a, c, cam, now);
  }

  function endArea(id, c, why) {
    areas.delete(id);
    if (c.id) detections.addAction(c.id, `${c.activity} ended: ${why || `no ${c.object === 'person' || !c.object ? 'one' : c.object} in the area for ${duration((c.gap || AREA_GAP_MS) / 1000)}`}`);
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
      // The person rules that made it: a disabled rule is never one of them.
      const rule = [...new Set(autos.map((a) => a.name))].join(', ');
      const entry = detections.add({ cameraId, camera: cam.name, confidence, jpeg, count, rule });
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
  // "When empty" actions: once per empty period, inside the hours.
  async function emptyTick(now) {
    for (const a of db.automations) {
      const acts = (Array.isArray(a.actions) ? a.actions : []).filter(isEmptyAction);
      if (!acts.length || !a.enabled || a.trigger !== 'area') { empties.delete(a.id); continue; }
      let e = empties.get(a.id);
      // Not watched (detection off, detector down, camera offline): not known to be empty.
      if (!e || !db.detection.enabled || !watching(a.cameraId)) { if (!e || !e.fired) empties.set(a.id, (e = { lastIn: now, fired: !!(e && e.fired) })); continue; }
      const waitSec = Number.isInteger(a.offAfterSec) && a.offAfterSec > 0 ? a.offAfterSec : 300;
      if (e.fired || now - e.lastIn < waitSec * 1000 || (e.retryAt && now < e.retryAt) || !inSchedule(a, new Date(now))) continue;
      const cam = db.cameras.find((c) => c.id === a.cameraId) || { name: '?' };
      const why = `no one in ${a.name} (${cam.name}) for ${duration(Math.round((now - e.lastIn) / 1000))}`;
      let failed = false;
      for (const act of acts) {
        try {
          if (act.type === 'scene') {
            await tuya().runScene(act);
            log('Scene run', `${act.sceneName}: ${why}`);
          } else {
            await tuya().setSwitch(act.deviceId, act.switchCode, false);
            if (devicesOn()[keyOf(act)]) { delete devicesOn()[keyOf(act)]; store.save(); }
            log('Device switched off', `${deviceName(act)}: ${why}`);
          }
        } catch (err) {
          failed = true;
          log(act.type === 'scene' ? 'Scene failed' : 'Device switch failed', `${act.type === 'scene' ? act.sceneName : deviceName(act)}: ${err.message}`);
        }
      }
      // One try per empty period; after a failure, the whole set again in 30 s.
      if (failed) e.retryAt = now + OFF_RETRY_MS; else { e.fired = true; e.retryAt = 0; }
    }
  }

  async function tick() {
    const now = Date.now();
    await emptyTick(now);
    for (const [id, c] of areas) {
      const a = db.automations.find((x) => x.id === id);
      if (!a) endArea(id, c, 'rule deleted');
      else if (!a.enabled) endArea(id, c, 'rule disabled');
      else if (now - c.lastIn > (c.gap || AREA_GAP_MS)) endArea(id, c);
    }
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
  const areaCheck = (id) => {
    const c = checks.get(id); const e = empties.get(id);
    if (!c && !e) return null;
    return { ...(c || { at: Date.now(), seen: 0, inside: 0, moving: false, best: 0, low: 0 }), ...(e ? { emptySince: e.lastIn, switchedOff: e.fired } : {}) };
  };

  return { handleEvent, tick, allOff, areasNow, areaCheck, devicesOn: () => Object.values(devicesOn()) };
}

// Alarm phones: how long a phone may stay offline (seconds, at most maxSec)
// because none of these rules is in its days and hours. 0: one is now, or
// starts within 2 minutes (the phone comes back at least a minute early).
function quietSeconds(rules, now = Date.now(), maxSec = 3600) {
  if (!rules.length) return maxSec;
  for (let m = 0; m * 60 <= maxSec + 120; m++) {
    const t = new Date(now + m * 60000);
    if (rules.some((a) => inSchedule(a, t))) return Math.max(0, (m - 2) * 60);
  }
  return maxSec;
}

module.exports = { create, quietSeconds, inHours, inSchedule, daysText, scheduleText, ALL_DAYS, minutes, duration, inArea, overlap, zonePoints, polyArea, shownPoint, rawPoint, turnZone, OBJECTS, AREA_GAP_MS, areaGap };
