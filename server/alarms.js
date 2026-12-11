'use strict';
// Alarm notifications for the Android app. An area rule for a person with
// "Alarm notification" on (automation.alarm) adds an alarm when its activity
// starts, within the rule's days and hours. Phones that turned on alarm
// notifications ask GET /api/alarms (a long poll) with their own key.
//
// Alarms live in memory only: the newest MAX_ALARMS, numbered by seq. A phone
// that asks with after=<seq> gets the newer ones at once, or waits up to
// WAIT_MS for the next one. A phone that asks without after gets only the
// current seq (no old alarms after a restart of the app). A phone that asks
// with the boot of an earlier portal start gets every alarm of this start.
const crypto = require('crypto');

const MAX_ALARMS = 50;
const WAIT_MS = 25 * 1000;
const SNAPSHOT_MS = 60 * 60 * 1000; // a notification picture stays available this long

function create({ now = () => Date.now() } = {}) {
  let seq = 0;
  // A new number at each start: a phone that asks with another boot missed the
  // restart, and its after (from the old numbers) means nothing now.
  const boot = crypto.randomBytes(6).toString('hex');
  const list = []; // { seq, at, cameraId, groupId, camera, activity, rule, count, detectionId }
  const waiters = new Set(); // { after, done }

  function add(alarm) {
    seq += 1;
    const a = { ...alarm, seq, at: new Date(now()).toISOString() };
    list.push(a);
    if (list.length > MAX_ALARMS) list.splice(0, list.length - MAX_ALARMS);
    for (const w of [...waiters]) w.done();
    return a;
  }

  const newer = (after, allowed) => list.filter((a) => a.seq > after && allowed(a));

  // The alarms after `after` that `allowed(alarm)` lets this phone see. Resolves
  // at once when there are some, else at the next allowed alarm or after waitMs.
  function wait(after, allowed, waitMs = WAIT_MS) {
    if (!Number.isInteger(after) || after < 0 || after > seq) return Promise.resolve({ seq, alarms: [] });
    const now1 = newer(after, allowed);
    if (now1.length || waitMs <= 0) return Promise.resolve({ seq, alarms: now1 });
    return new Promise((resolve) => {
      const w = {
        done: () => {
          const got = newer(after, allowed);
          if (!got.length) return; // not for this phone: keep waiting
          finish(got);
        },
      };
      const finish = (got) => { clearTimeout(w.timer); waiters.delete(w); resolve({ seq, alarms: got }); };
      w.timer = setTimeout(() => finish([]), waitMs);
      w.cancel = () => finish([]);
      waiters.add(w);
    });
  }

  // Server shutdown or a closed request: answer every waiting phone.
  const cancelAll = () => { for (const w of [...waiters]) w.cancel(); };
  const find = (n) => list.find((a) => a.seq === n) || null;
  const snapshotAllowed = (a) => !!a && now() - Date.parse(a.at) < SNAPSHOT_MS;

  return { boot, add, wait, find, cancelAll, snapshotAllowed, current: () => seq, waiting: () => waiters.size };
}

module.exports = { create, MAX_ALARMS, WAIT_MS };
