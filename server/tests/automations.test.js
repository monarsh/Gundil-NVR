'use strict';
// The automation rules, with a fake Tuya client and in-memory stores.
const test = require('node:test');
const assert = require('node:assert');
const { create, inHours, duration } = require('../automations');

const at = (hh, mm) => { const d = new Date(2026, 0, 1, hh, mm); return d; };

test('hours: same-day and across midnight', () => {
  assert.strictEqual(inHours('08:00', '17:00', at(12, 0)), true);
  assert.strictEqual(inHours('08:00', '17:00', at(17, 0)), false);
  assert.strictEqual(inHours('19:00', '07:00', at(23, 30)), true);
  assert.strictEqual(inHours('19:00', '07:00', at(6, 59)), true);
  assert.strictEqual(inHours('19:00', '07:00', at(7, 0)), false);
  assert.strictEqual(inHours('19:00', '07:00', at(12, 0)), false);
  assert.strictEqual(inHours('00:00', '00:00', at(12, 0)), true); // all day
});

function setup({ enabled = true, from = '00:00', to = '00:00', fail = false } = {}) {
  const calls = [];
  const logs = [];
  const eps = [];
  const db = {
    detection: { enabled },
    cameras: [{ id: 'cam1', name: 'Gate' }],
    automations: [{ id: 'a1', name: 'Gate light', cameraId: 'cam1', actions: [{ deviceId: 'dev1', deviceName: 'Gate lamp', switchCode: 'switch_led', action: 'on' }], from, to, offAfterSec: 30, minConfidence: 0.6, enabled: true }],
    meta: {},
  };
  const detections = {
    add: (e) => { const x = { id: `e${eps.length}`, ...e, actions: [] }; eps.push(x); return x; },
    touch: () => {},
    addAction: (id, t) => eps.find((e) => e.id === id).actions.push(t),
  };
  const client = { setSwitch: async (id, code, v) => { if (fail) throw new Error('offline'); calls.push([id, code, v]); } };
  const auto = create({ db, store: { save() {} }, activity: { add: (e) => logs.push(e) }, detections, tuya: () => client });
  return { db, calls, logs, eps, auto };
}

test('person switches the device on once, then off after the time', async () => {
  const s = setup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.8 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.deepStrictEqual(s.calls, [['dev1', 'switch_led', true]]);
  assert.strictEqual(s.eps.length, 1); // one episode
  assert.deepStrictEqual(s.eps[0].actions, ['Gate lamp switched on']);
  await s.auto.tick(); // not yet
  assert.strictEqual(s.calls.length, 1);
  s.db.meta.devicesOn['dev1|switch_led'].offAt = Date.now() - 1;
  await s.auto.tick();
  assert.deepStrictEqual(s.calls[1], ['dev1', 'switch_led', false]);
  assert.deepStrictEqual(s.db.meta.devicesOn, {});
});

test('detection off: nothing happens', async () => {
  const s = setup({ enabled: false });
  const r = await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.match(r.ignored, /off/);
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(s.eps.length, 0);
});

test('low confidence: nothing happens', async () => {
  const s = setup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.4 });
  assert.strictEqual(s.calls.length, 0);
});

test('outside the hours: logged, device not switched', async () => {
  const now = new Date();
  const h = (n) => String((now.getHours() + n + 24) % 24).padStart(2, '0') + ':00';
  const s = setup({ from: h(2), to: h(3) }); // a window that excludes now
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.strictEqual(s.calls.length, 0);
  assert.match(s.eps[0].actions[0], /nothing switched \(outside/);
});

test('turning detection off switches off what it switched on', async () => {
  const s = setup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  await s.auto.allOff('person detection turned off');
  assert.deepStrictEqual(s.calls.map((c) => c[2]), [true, false]);
});

test('Tuya failure is logged', async () => {
  const s = setup({ fail: true });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.match(s.eps[0].actions[0], /could not switch on \(offline\)/);
  assert.ok(s.logs.some((l) => l.action === 'Device switch failed'));
});

test('switch-off time in seconds', async () => {
  assert.deepStrictEqual([duration(45), duration(60), duration(90), duration(300)], ['45 s', '1 min', '1 min 30 s', '5 min']);
  const s = setup();
  const before = Date.now();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  const st = s.db.meta.devicesOn['dev1|switch_led'];
  assert.ok(st.offAt >= before + 30000 && st.offAt <= Date.now() + 30000);
  st.offAt = Date.now() - 1;
  await s.auto.tick();
  assert.ok(s.logs.some((l) => l.action === 'Device switched off' && /no person for 30 s/.test(l.detail)));
});

test('automation without a switch-off time: default 300 s, nothing breaks', async () => {
  const s = setup();
  delete s.db.automations[0].offAfterSec;
  const before = Date.now();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  const st = s.db.meta.devicesOn['dev1|switch_led'];
  assert.ok(st.offAt >= before + 300000 && Number.isFinite(st.offAt));
  st.offAt = null; // broken time: switched off at the next check
  await s.auto.tick();
  assert.deepStrictEqual(s.db.meta.devicesOn, {});
});

test('store defaults: invalid switch-off time becomes 300 s', () => {
  const { withDefaults } = require('../store');
  const d = withDefaults({ automations: [{ id: 'a', offAfterMin: 5 }, { id: 'b', offAfterSec: 45 }] });
  assert.deepStrictEqual(d.automations.map((a) => a.offAfterSec), [300, 45]);
});

test('one rule switches several devices: on ones go off later, off ones stay off', async () => {
  const s = setup();
  s.db.automations[0].actions.push({ deviceId: 'fan1', deviceName: 'Fan', switchCode: 'switch_1', action: 'off' });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 }); // same episode: no repeat
  assert.deepStrictEqual(s.calls, [['dev1', 'switch_led', true], ['fan1', 'switch_1', false]]);
  assert.deepStrictEqual(s.eps[0].actions, ['Gate lamp switched on', 'Fan switched off']);
  assert.deepStrictEqual(Object.keys(s.db.meta.devicesOn), ['dev1|switch_led']); // the fan is not turned back on
  s.db.meta.devicesOn['dev1|switch_led'].offAt = Date.now() - 1;
  await s.auto.tick();
  assert.deepStrictEqual(s.calls[2], ['dev1', 'switch_led', false]);
  assert.strictEqual(s.calls.length, 3);
});

test('an off rule switches off a device another rule switched on', async () => {
  const s = setup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  s.db.automations.push({ id: 'a2', name: 'Lamp off', cameraId: 'cam1', actions: [{ deviceId: 'dev1', deviceName: 'Gate lamp', switchCode: 'switch_led', action: 'off' }], from: '00:00', to: '00:00', offAfterSec: 30, minConfidence: 0.6, enabled: true });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.deepStrictEqual(s.calls.map((c) => c[2]), [true, false]);
  assert.deepStrictEqual(s.db.meta.devicesOn, {});
});

// Cooking: a moving person in the stove area for cookAfterSec.
function cookSetup({ actions = [], from = '00:00', to = '00:00' } = {}) {
  const s = setup();
  s.db.automations = [{ id: 'k1', name: 'Stove', cameraId: 'cam1', trigger: 'cooking', zone: { x: 0.5, y: 0.2, w: 0.4, h: 0.6 }, cookAfterSec: 120, actions, from, to, offAfterSec: 300, minConfidence: 0.5, enabled: true }];
  return s;
}
const atStove = [0.6, 0.3, 0.8, 0.9, 0.9, 1];
const stillAtStove = [0.55, 0.25, 0.7, 0.9, 0.8, 0];
const atDoor = [0.0, 0.1, 0.2, 0.9, 0.9, 1];

test('cooking: inArea counts boxes mostly in the area', () => {
  const { inArea } = require('../automations');
  const zone = { x: 0.5, y: 0.2, w: 0.4, h: 0.6 };
  assert.deepStrictEqual(inArea([atStove, stillAtStove, atDoor], zone, 0.5), [atStove, stillAtStove]);
  assert.deepStrictEqual(inArea([atStove], zone, 0.95), [], 'below the minimum confidence');
  assert.deepStrictEqual(inArea([[0.45, 0.2, 0.55, 0.8, 0.9, 1]], zone, 0.5).length, 1, 'half in the area');
  assert.deepStrictEqual(inArea([[0.4, 0.2, 0.52, 0.8, 0.9, 1]], zone, 0.5).length, 0, 'a sixth in the area');
});

test('cooking: counts after the time, with the number of people, then ends', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = cookSetup({ actions: [{ deviceId: 'fan', deviceName: 'Hood fan', switchCode: 'switch_1', action: 'on' }] });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove, atDoor] });
  assert.strictEqual(s.eps.length, 0, 'not yet cooking');
  assert.strictEqual(s.auto.cookingNow()[0].counted, false);
  t.mock.timers.tick(60_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atDoor] }); // nobody in the area: no change
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  t.mock.timers.tick(61_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove, stillAtStove] });
  assert.strictEqual(s.eps.length, 1);
  assert.deepStrictEqual([s.eps[0].kind, s.eps[0].persons, s.eps[0].rule], ['cooking', 2, 'Stove']);
  assert.deepStrictEqual(s.calls, [['fan', 'switch_1', true]]);
  assert.match(s.logs.find((l) => l.action === 'Cooking detected').detail, /Gate, Stove: 2 persons in the area for 2 min 1 s/);
  t.mock.timers.tick(121_000);
  await s.auto.tick();
  assert.deepStrictEqual(s.auto.cookingNow(), []);
  assert.match(s.eps[0].actions.at(-1), /Cooking ended/);
});

test('cooking: a still person alone does not start it; a long gap starts again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = cookSetup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [stillAtStove, atDoor] });
  assert.deepStrictEqual(s.auto.cookingNow(), []);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  t.mock.timers.tick(150_000); // more than 2 min without anyone: starts again
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.strictEqual(s.eps.length, 0);
  assert.strictEqual(s.auto.cookingNow()[0].since, Date.now());
});

test('person rules record how many people the event saw', async () => {
  const s = setup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.8, persons: [atStove, atDoor, stillAtStove] });
  assert.strictEqual(s.eps[0].persons, 3);
  assert.match(s.logs[0].detail, /3 persons, 80%/);
});
