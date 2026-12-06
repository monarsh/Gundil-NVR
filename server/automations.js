'use strict';
// Automations: a person seen on a camera switches Tuya devices (lights, plugs,
// fans, ...), only within the automation's hours. A "cooking" automation
// (trigger 'cooking') waits until a moving person stays in its area of the
// picture (the stove) for cookAfterSec; that is one cooking detection, with the
// number of people in the area. Each device of a rule is set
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
const COOK_GAP_MS = 2 * 60 * 1000; // no one in the cooking area for this long ends the cooking
const IN_AREA = 0.25; // part of a person's box that must lie in the area

// persons: [[x1, y1, x2, y2, score, moving], ...], 0-1 of the picture.
// zone: { x, y, w, h }, 0-1. Persons with enough of their box in the area.
function inArea(persons, zone, minScore) {
  return (Array.isArray(persons) ? persons : []).filter((p) => {
    const [x1, y1, x2, y2, score] = p;
    if (!(score >= minScore) || !(x2 > x1) || !(y2 > y1)) return false;
    const ix = Math.min(x2, zone.x + zone.w) - Math.max(x1, zone.x);
    const iy = Math.min(y2, zone.y + zone.h) - Math.max(y1, zone.y);
    return ix > 0 && iy > 0 && (ix * iy) / ((x2 - x1) * (y2 - y1)) >= IN_AREA;
  });
}
const people = (n) => `${n} person${n === 1 ? '' : 's'}`;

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
  const cooking = new Map(); // automation id -> { since, lastIn, persons, id (detection, once it counts), noted:Set }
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

  // The devices of one automation, within its hours.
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
    const offAfterSec = Number.isInteger(a.offAfterSec) && a.offAfterSec > 0 ? a.offAfterSec : 300;
    for (const act of acts) {
      if (act.action === 'off') await switchOffNow(a, act, ep, cam);
      else await switchOnFor(act, offAfterSec, ep, cam, now);
    }
  }

  // A cooking automation: someone moving in the area, for cookAfterSec.
  async function cookingEvent(a, cam, persons, confidence, jpeg, now) {
    const inside = inArea(persons, a.zone, a.minConfidence);
    if (!inside.some((p) => p[5])) return; // nobody moving in the area
    let c = cooking.get(a.id);
    if (!c || now - c.lastIn > COOK_GAP_MS) {
      if (c && c.id) endCooking(a.id, c);
      c = { since: now, lastIn: now, persons: inside.length, id: null, noted: new Set() };
      cooking.set(a.id, c);
    }
    c.lastIn = now;
    c.persons = Math.max(c.persons, inside.length);
    if (!c.id) {
      if (now - c.since < (a.cookAfterSec || 120) * 1000) return;
      const entry = detections.add({ cameraId: cam.id, camera: cam.name, confidence, jpeg, kind: 'cooking', rule: a.name, persons: inside.length });
      c.id = entry.id;
      log('Cooking detected', `${cam.name}, ${a.name}: ${people(inside.length)} in the area for ${duration(Math.round((now - c.since) / 1000))}`);
    } else {
      detections.touch(c.id, confidence, inside.length);
    }
    await runActions(a, c, cam, now);
  }

  function endCooking(id, c) {
    cooking.delete(id);
    if (c.id) detections.addAction(c.id, `Cooking ended: no one in the area for ${duration(COOK_GAP_MS / 1000)}`);
  }

  async function handleEvent({ cameraId, confidence, jpeg, persons }) {
    if (!db.detection.enabled) return { ignored: 'person detection is off' };
    const cam = db.cameras.find((c) => c.id === cameraId);
    if (!cam) return { ignored: 'unknown camera' };
    const mine = db.automations.filter((a) => a.enabled && a.cameraId === cameraId);
    const autos = mine.filter((a) => a.trigger !== 'cooking' && confidence >= a.minConfidence);
    const cooks = mine.filter((a) => a.trigger === 'cooking' && a.zone);
    if (!autos.length && !cooks.length) return { ignored: 'no automation for this camera at this confidence' };

    const now = Date.now();
    // Moving people of this event (an older detector sends no list: 1).
    const count = Array.isArray(persons) && persons.length ? Math.max(1, persons.length) : 1;
    for (const a of cooks) await cookingEvent(a, cam, persons, confidence, jpeg, now);
    if (!autos.length) return { cooking: cooks.map((a) => a.id).filter((id) => cooking.has(id)) };

    let ep = episodes.get(cameraId);
    if (!ep || now - ep.lastAt > EPISODE_GAP_MS) {
      const entry = detections.add({ cameraId, camera: cam.name, confidence, jpeg, persons: count });
      ep = { id: entry.id, lastAt: now, noted: new Set() };
      episodes.set(cameraId, ep);
      log('Person detected', `${cam.name} (${count > 1 ? `${people(count)}, ` : ''}${Math.round(confidence * 100)}%)`);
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

  // Every 2 s: end cooking without anyone in the area; switch off the devices whose time is up.
  async function tick() {
    const now = Date.now();
    for (const [id, c] of cooking) if (now - c.lastIn > COOK_GAP_MS) endCooking(id, c);
    for (const [key, st] of Object.entries(devicesOn())) {
      // A missing or broken time switches off now rather than never.
      if (!Number.isFinite(st.offAt) || st.offAt <= now) await switchOff(key, `no person for ${duration(st.offAfterSec)}`);
    }
  }

  // Person detection turned off: switch off what this feature switched on.
  async function allOff(reason) {
    episodes.clear();
    for (const [id, c] of cooking) endCooking(id, c);
    for (const key of Object.keys(devicesOn())) await switchOff(key, reason);
  }

  // Cooking now, for Settings: [{ automationId, since, persons, counted }].
  const cookingNow = () => [...cooking].map(([id, c]) => ({ automationId: id, since: c.since, persons: c.persons, counted: !!c.id }));

  return { handleEvent, tick, allOff, cookingNow, devicesOn: () => Object.values(devicesOn()) };
}

module.exports = { create, inHours, minutes, duration, inArea, COOK_GAP_MS };
