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
  const alarms = [];
  const auto = create({ db, store: { save() {} }, activity: { add: (e) => logs.push(e) }, detections, tuya: () => client, alarm: (x) => alarms.push(x) });
  return { db, calls, logs, eps, auto, alarms };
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

test('switch off after 0: the device goes on once and stays on', async () => {
  const s = setup();
  s.db.automations[0].offAfterSec = 0;
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.deepStrictEqual(s.calls, [['dev1', 'switch_led', true]]);
  assert.deepStrictEqual(s.eps[0].actions, ['Gate lamp switched on (stays on)']);
  assert.deepStrictEqual(s.db.meta.devicesOn || {}, {});
  await s.auto.tick();
  await s.auto.allOff('detection off');
  assert.strictEqual(s.calls.length, 1, 'never switched off');
});

test('store defaults: invalid switch-off time becomes 300 s', () => {
  const { withDefaults } = require('../store');
  const d = withDefaults({ automations: [{ id: 'a', offAfterMin: 5 }, { id: 'b', offAfterSec: 45 }, { id: 'c', offAfterSec: 0 }, { id: 'd', offAfterSec: 5 }] });
  assert.deepStrictEqual(d.automations.map((a) => a.offAfterSec), [300, 45, 0, 300]);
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

// Area automations: a moving person (cooking at the stove) or a vehicle
// (parked) in the area for stayAfterSec.
function areaSetup({ actions = [], object = 'person', activity = 'Cooking', ...more } = {}) {
  const s = setup();
  s.db.automations = [{ id: 'k1', name: 'Stove', cameraId: 'cam1', trigger: 'area', object, activity, zone: { x: 0.5, y: 0.2, w: 0.4, h: 0.6 }, stayAfterSec: 120, actions, from: '00:00', to: '00:00', offAfterSec: 300, minConfidence: 0.5, enabled: true, ...more }];
  return s;
}
const atStove = [0.6, 0.3, 0.8, 0.9, 0.9, 1];
const stillAtStove = [0.55, 0.25, 0.7, 0.9, 0.8, 0];
const atDoor = [0.0, 0.1, 0.2, 0.9, 0.9, 1];
const car = [0.55, 0.4, 0.85, 0.75, 0.85, 2];

test('area: inArea counts boxes mostly in the area', () => {
  const { inArea } = require('../automations');
  const zone = { x: 0.5, y: 0.2, w: 0.4, h: 0.6 };
  assert.deepStrictEqual(inArea([atStove, stillAtStove, atDoor], zone, 0.5), [atStove, stillAtStove]);
  assert.deepStrictEqual(inArea([atStove], zone, 0.95), [], 'below the minimum confidence');
  assert.deepStrictEqual(inArea([[0.45, 0.2, 0.55, 0.8, 0.9, 1]], zone, 0.5).length, 1, 'half in the area');
  assert.deepStrictEqual(inArea([[0.4, 0.2, 0.52, 0.8, 0.9, 1]], zone, 0.5).length, 0, 'a sixth in the area');
});

test('area: a person counts for a small area they cover (a stove top)', () => {
  const { inArea } = require('../automations');
  const stove = { x: 0.6, y: 0.55, w: 0.1, h: 0.1 }; // a twentieth of the person box
  assert.strictEqual(inArea([atStove], stove, 0.5).length, 1);
  assert.strictEqual(inArea([atDoor], stove, 0.5).length, 0);
});

test('area: a person who stands still keeps it going; Settings sees the last check', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(30_000);
    await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [stillAtStove] });
  }
  assert.strictEqual(s.eps.length, 1, 'counted after 2 min with a still person');
  assert.deepStrictEqual(s.auto.areaCheck('k1'), { at: Date.now(), seen: 1, inside: 1, moving: false, best: 85, low: 0 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atDoor, [0.6, 0.3, 0.8, 0.9, 0.3, 1]] });
  assert.deepStrictEqual(s.auto.areaCheck('k1'), { at: Date.now(), seen: 2, inside: 0, moving: false, best: 83, low: 1 });
});

test('area: counts after the time, with the activity and the number of people, then ends', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ actions: [{ deviceId: 'fan', deviceName: 'Hood fan', switchCode: 'switch_1', action: 'on' }] });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove, atDoor] });
  assert.strictEqual(s.eps.length, 0, 'not yet');
  assert.strictEqual(s.auto.areasNow()[0].counted, false);
  t.mock.timers.tick(60_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atDoor] }); // nobody in the area: no change
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  t.mock.timers.tick(61_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove, stillAtStove] });
  assert.strictEqual(s.eps.length, 1);
  assert.deepStrictEqual([s.eps[0].kind, s.eps[0].activity, s.eps[0].object, s.eps[0].count, s.eps[0].rule], ['area', 'Cooking', 'person', 2, 'Stove']);
  assert.deepStrictEqual(s.calls, [['fan', 'switch_1', true]]);
  const l = s.logs.find((x) => x.action === 'Cooking detected');
  assert.match(l.detail, /Gate, Stove: 2 persons in the area for 2 min 1 s/);
  t.mock.timers.tick(121_000);
  await s.auto.tick();
  assert.deepStrictEqual(s.auto.areasNow(), []);
  assert.match(s.eps[0].actions.at(-1), /Cooking ended: no one in the area/);
});

test('area: a still person alone does not start it; a long gap starts again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [stillAtStove, atDoor] });
  assert.deepStrictEqual(s.auto.areasNow(), []);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  t.mock.timers.tick(150_000); // more than 2 min without anyone: starts again
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.strictEqual(s.eps.length, 0);
  assert.strictEqual(s.auto.areasNow()[0].since, Date.now());
});

test('area: a parked vehicle counts without moving; people do not count for it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ object: 'vehicle', activity: 'Parked' });
  // A person-only event (and a person rule's confidence) does nothing here.
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove], vehicles: [] });
  assert.deepStrictEqual(s.auto.areasNow(), []);
  // The detector reports vehicles with confidence 0 (no moving person).
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  t.mock.timers.tick(60_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  t.mock.timers.tick(61_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  assert.deepStrictEqual([s.eps[0].activity, s.eps[0].object, s.eps[0].count, s.eps[0].confidence], ['Parked', 'vehicle', 1, 0.85]);
  assert.match(s.logs.find((x) => x.action === 'Parked detected').detail, /1 vehicle in the area/);
  t.mock.timers.tick(121_000);
  await s.auto.tick();
  assert.match(s.eps[0].actions.at(-1), /Parked ended: no vehicle in the area/);
});

test('area: Ends after of the rule ends the detection sooner', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ object: 'vehicle', activity: 'Car passing', motion: 'move', stayAfterSec: 0, endAfterSec: 20 });
  const moving = [...car.slice(0, 6), 1];
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moving] });
  assert.strictEqual(s.eps.length, 1);
  t.mock.timers.tick(15_000);
  await s.auto.tick();
  assert.strictEqual(s.auto.areasNow().length, 1, 'not yet: 15 s');
  t.mock.timers.tick(6_000);
  await s.auto.tick();
  assert.deepStrictEqual(s.auto.areasNow(), []);
  assert.match(s.eps[0].actions.at(-1), /Car passing ended: no vehicle in the area for 20 s/);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moving] });
  assert.strictEqual(s.eps.length, 2, 'the next passage is a new detection');
});

test('area: Stays for of a few seconds counts at the next check', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ object: 'vehicle', activity: 'Parked', stayAfterSec: 3 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  assert.strictEqual(s.eps.length, 0);
  t.mock.timers.tick(2_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  assert.strictEqual(s.eps.length, 0, 'not yet: 2 s');
  t.mock.timers.tick(2_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  assert.strictEqual(s.eps.length, 1);
});

test('a person detection names its enabled rules only', async () => {
  const s = setup();
  s.db.automations.push({ ...s.db.automations[0], id: 'a2', name: 'Old rule', enabled: false });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.strictEqual(s.eps[0].rule, s.db.automations[0].name);
});

test('a disabled rule: its running area ends, and it makes no detection', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ object: 'vehicle', activity: 'Car passing', motion: 'move', stayAfterSec: 0 });
  const moving = [...car.slice(0, 6), 1];
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moving] });
  assert.strictEqual(s.auto.areasNow().length, 1);
  s.db.automations[0].enabled = false;
  await s.auto.tick();
  assert.deepStrictEqual(s.auto.areasNow(), []);
  assert.match(s.eps[0].actions.at(-1), /Car passing ended: rule disabled/);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moving] });
  assert.strictEqual(s.eps.length, 1, 'no new detection');
});

test('area of any shape: the overlap is exact for a polygon and a rectangle', () => {
  const { overlap, inArea, polyArea } = require('../automations');
  // An L-shape: the bottom-left square is missing.
  const L = { points: [[0, 0], [1, 0], [1, 1], [0.5, 1], [0.5, 0.5], [0, 0.5]] };
  assert.strictEqual(polyArea(L.points), 0.75);
  const o = overlap([0, 0.5, 0.5, 1, 0.9, 1], L); // the missing square
  assert.deepStrictEqual([o.box, o.area], [0, 0]);
  const o2 = overlap([0.25, 0.25, 0.75, 0.75, 0.9, 1], L); // three quarters inside
  assert.ok(Math.abs(o2.box - 0.75) < 1e-9 && Math.abs(o2.area - 0.25) < 1e-9);
  const tri = { points: [[0.5, 0.1], [0.9, 0.9], [0.1, 0.9]] };
  assert.strictEqual(inArea([[0.45, 0.5, 0.55, 0.8, 0.9, 1], [0.0, 0.0, 0.1, 0.1, 0.9, 1]], tri, 0.5).length, 1);
  // A rectangle zone gives the same as its 4 points.
  const r = overlap(atStove, { x: 0.5, y: 0.2, w: 0.4, h: 0.6 });
  const p = overlap(atStove, { points: [[0.5, 0.2], [0.9, 0.2], [0.9, 0.8], [0.5, 0.8]] });
  assert.ok(Math.abs(r.box - p.box) < 1e-9 && Math.abs(r.area - p.area) < 1e-9);
});

test('area: a car rule ignores motorcycles, a motorcycle rule ignores cars', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const moto = [0.6, 0.5, 0.7, 0.75, 0.8, 3, 0];
  const s = areaSetup({ object: 'motorcycle', activity: 'Motorcycle parked' });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  assert.deepStrictEqual(s.auto.areasNow(), [], 'a car is not a motorcycle');
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moto] });
  t.mock.timers.tick(60_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moto] });
  t.mock.timers.tick(61_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moto, car] });
  assert.deepStrictEqual([s.eps[0].object, s.eps[0].count], ['motorcycle', 1]);
  assert.match(s.logs.find((x) => x.action === 'Motorcycle parked detected').detail, /1 motorcycle in the area/);
  const c = areaSetup({ object: 'car', activity: 'Parked' });
  await c.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [moto] });
  assert.deepStrictEqual(c.auto.areasNow(), []);
});

test('area: a cat counts moving or resting; vehicles and people do not', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const cat = [0.6, 0.6, 0.7, 0.75, 0.7, 15, 0];
  const s = areaSetup({ object: 'cat', activity: 'Cat resting' });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove], vehicles: [car] });
  assert.deepStrictEqual(s.auto.areasNow(), []);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [cat] });
  t.mock.timers.tick(60_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [cat] });
  t.mock.timers.tick(61_000);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [cat, car] });
  assert.deepStrictEqual([s.eps[0].object, s.eps[0].count], ['cat', 1]);
  assert.match(s.logs.find((x) => x.action === 'Cat resting detected').detail, /1 cat in the area/);
  const anyVehicle = areaSetup({ object: 'vehicle' });
  await anyVehicle.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [cat] });
  assert.deepStrictEqual(anyVehicle.auto.areasNow(), [], 'a cat is not a vehicle');
  const moving = areaSetup({ object: 'cat', activity: 'Cat passing' });
  moving.db.automations[0].motion = 'move';
  await moving.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [cat] });
  assert.strictEqual(moving.eps.length, 0);
  await moving.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [[...cat.slice(0, 6), 1]] });
  assert.strictEqual(moving.eps.length, 1);
});

test('off when empty: the air conditioner goes off once when no one is in the room', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ actions: [{ deviceId: 'ac', deviceName: 'Aircond', switchCode: 'switch', action: 'offEmpty' }] });
  s.db.automations[0].offAfterSec = 600;
  const scenes = [];
  s.db.automations[0].actions.push({ type: 'scene', sceneId: 'acoff', homeId: '1', api: 'v2', sceneName: 'AC off', when: 'empty' });
  const auto = create({ db: s.db, store: { save() {} }, activity: { add: (e) => s.logs.push(e) }, detections: { add: (e) => { const x = { id: 'e0', ...e, actions: [] }; s.eps.push(x); return x; }, touch() {}, addAction() {} },
    tuya: () => ({ setSwitch: async (...c) => s.calls.push(c), runScene: async (x) => scenes.push(x.sceneId) }) });
  await auto.tick(); // the timer starts now
  // A person who sits still keeps the room "not empty", and it does not switch anything on.
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(200_000); await auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [stillAtStove] }); await auto.tick(); }
  assert.deepStrictEqual(s.calls, []);
  t.mock.timers.tick(599_000); await auto.tick();
  assert.deepStrictEqual(s.calls, [], 'not yet');
  t.mock.timers.tick(2_000); await auto.tick();
  assert.deepStrictEqual(s.calls, [['ac', 'switch', false]]);
  assert.deepStrictEqual(scenes, ['acoff']);
  assert.match(s.logs.find((l) => l.action === 'Device switched off').detail, /Aircond: no one in Stove \(Gate\) for 10 min/);
  t.mock.timers.tick(3_600_000); await auto.tick();
  assert.strictEqual(s.calls.length, 1, 'once per empty period');
  assert.strictEqual(auto.areaCheck('k1').switchedOff, true);
  // Someone comes back: armed again.
  await auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  t.mock.timers.tick(601_000); await auto.tick();
  assert.strictEqual(s.calls.length, 2);
});

test('off when empty: not while the camera is not watched, nor outside the hours', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let watched = false;
  const s = areaSetup();
  s.db.automations[0].actions = [{ deviceId: 'ac', deviceName: 'Aircond', switchCode: 'switch', action: 'offEmpty' }];
  const auto = create({ db: s.db, store: { save() {} }, activity: { add: (e) => s.logs.push(e) }, detections: { add() {}, touch() {}, addAction() {} }, tuya: () => ({ setSwitch: async (...c) => s.calls.push(c) }), watching: () => watched });
  await auto.tick();
  t.mock.timers.tick(3_600_000); await auto.tick();
  assert.deepStrictEqual(s.calls, [], 'detector down: the room is not known to be empty');
  watched = true;
  t.mock.timers.tick(299_000); await auto.tick();
  assert.deepStrictEqual(s.calls, [], 'the time starts when watching starts');
  s.db.automations[0].from = '00:00'; s.db.automations[0].to = '00:01';
  t.mock.timers.tick(2_000); await auto.tick();
  assert.deepStrictEqual(s.calls, [], 'outside the hours');
});

test('area: moves counts at once, only something moving', async () => {
  const s = areaSetup({ object: 'car', activity: 'Car at the gate' });
  Object.assign(s.db.automations[0], { motion: 'move', stayAfterSec: 0 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [[...car, 0]] });
  assert.strictEqual(s.eps.length, 0, 'a parked car does not count');
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [[...car, 1]] });
  assert.deepStrictEqual([s.eps.length, s.eps[0].activity, s.eps[0].object], [1, 'Car at the gate', 'car']);
  assert.match(s.logs.find((x) => x.action === 'Car at the gate detected').detail, /1 car moving in the area/);
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [[...car, 1]] });
  assert.strictEqual(s.eps.length, 1, 'one detection per passage');
  // A still person does not count for a person "moves" rule.
  const p = areaSetup();
  p.db.automations[0].motion = 'move';
  await p.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [stillAtStove] });
  assert.strictEqual(p.eps.length, 0);
  await p.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.strictEqual(p.eps.length, 1);
});

test('a vehicle-only event (confidence 0) starts no person rule', async () => {
  const s = setup();
  const r = await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0, persons: [], vehicles: [car] });
  assert.match(r.ignored, /no automation/);
  assert.strictEqual(s.eps.length, 0);
});

test('person rules record how many people the event saw', async () => {
  const s = setup();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.8, persons: [atStove, atDoor, stillAtStove] });
  assert.strictEqual(s.eps[0].count, 3);
  assert.match(s.logs[0].detail, /3 persons, 80%/);
});

test('a scene runs once per detection', async () => {
  const s = setup();
  const runs = [];
  s.db.automations[0].actions = [{ type: 'scene', sceneId: 'r1', homeId: '111', api: 'v2', sceneName: 'Kitchen mode' }];
  const auto = create({ db: s.db, store: { save() {} }, activity: { add: (e) => s.logs.push(e) }, detections: { add: (e) => { const x = { id: 'e0', ...e, actions: [] }; s.eps.push(x); return x; }, touch() {}, addAction: (id, t) => s.eps[0].actions.push(t) }, tuya: () => ({ runScene: async (x) => runs.push(x.sceneId) }) });
  await auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  await auto.handleEvent({ cameraId: 'cam1', confidence: 0.9 });
  assert.deepStrictEqual(runs, ['r1']);
  assert.deepStrictEqual(s.eps[0].actions, ['Scene Kitchen mode ran']);
  assert.ok(s.logs.some((l) => l.action === 'Scene run'));
});

test('days: weekdays, weekend, every day and overnight hours', () => {
  const { inSchedule, daysText } = require('../automations');
  const at = (y, m, d, hh, mm = 0) => new Date(y, m - 1, d, hh, mm);
  // 2026-12-04 is a Friday, 12-05 Saturday, 12-07 Monday.
  const weekdays = { days: [1, 2, 3, 4, 5], from: '00:00', to: '00:00' };
  assert.equal(inSchedule(weekdays, at(2026, 12, 4, 12)), true);
  assert.equal(inSchedule(weekdays, at(2026, 12, 5, 12)), false);
  const weekend = { days: [0, 6], from: '08:00', to: '18:00' };
  assert.equal(inSchedule(weekend, at(2026, 12, 5, 9)), true);
  assert.equal(inSchedule(weekend, at(2026, 12, 5, 19)), false);
  assert.equal(inSchedule(weekend, at(2026, 12, 7, 9)), false);
  // Friday night 19:00-07:00: Saturday 02:00 belongs to Friday.
  const fridayNight = { days: [5], from: '19:00', to: '07:00' };
  assert.equal(inSchedule(fridayNight, at(2026, 12, 4, 20)), true);
  assert.equal(inSchedule(fridayNight, at(2026, 12, 5, 2)), true);
  assert.equal(inSchedule(fridayNight, at(2026, 12, 5, 20)), false);
  assert.equal(inSchedule(fridayNight, at(2026, 12, 4, 2)), false);
  // Old rules without days: every day.
  assert.equal(inSchedule({ from: '00:00', to: '00:00' }, at(2026, 12, 6, 3)), true);
  assert.equal(daysText(undefined), 'Every day');
  assert.equal(daysText([5, 1, 2, 3, 4]), 'Weekdays');
  assert.equal(daysText([6, 0]), 'Weekend');
  assert.equal(daysText([0, 1, 3]), 'Mon, Wed, Sun');
});

test('day and night hours', () => {
  const { inSchedule, scheduleText } = require('../automations');
  const at = (hh) => new Date(2026, 11, 8, hh, 0); // a Tuesday
  const day = { days: [0, 1, 2, 3, 4, 5, 6], from: '07:00', to: '19:00' };
  const night = { days: [0, 1, 2, 3, 4, 5, 6], from: '19:00', to: '07:00' };
  assert.equal(inSchedule(day, at(12)), true);
  assert.equal(inSchedule(day, at(22)), false);
  assert.equal(inSchedule(night, at(22)), true);
  assert.equal(inSchedule(night, at(3)), true);
  assert.equal(inSchedule(night, at(12)), false);
  assert.equal(scheduleText(night), 'Every day, night 19:00-07:00');
  assert.equal(scheduleText({ days: [1, 2, 3, 4, 5], from: '07:00', to: '19:00' }), 'Weekdays, day 07:00-19:00');
});

test('area: alarm notification once per activity, person rules with alarm on, inside the hours', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12, 0).getTime() });
  const s = areaSetup({ motion: 'move', alarm: true, activity: 'Intruder' });
  s.db.cameras[0].groupId = 'g1';
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.deepStrictEqual(s.alarms, [{ cameraId: 'cam1', groupId: 'g1', camera: 'Gate', activity: 'Intruder', rule: 'Stove', count: 1, detectionId: 'e0' }]);
  assert.ok(s.eps[0].actions.includes('Alarm notification sent'));
  // After the activity ends, the next one alarms again.
  t.mock.timers.tick(121_000);
  await s.auto.tick();
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.strictEqual(s.alarms.length, 2);

  // Alarm off: no alarm.
  const off = areaSetup({ motion: 'move', alarm: false });
  await off.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.deepStrictEqual([off.eps.length, off.alarms.length], [1, 0]);
  // Outside the rule's hours: the detection, no alarm.
  const night = areaSetup({ motion: 'move', alarm: true, from: '19:00', to: '07:00' });
  await night.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  assert.deepStrictEqual([night.eps.length, night.alarms.length], [1, 0]);
  // A vehicle rule never alarms.
  const cars = areaSetup({ motion: 'move', alarm: true, object: 'car' });
  await cars.auto.handleEvent({ cameraId: 'cam1', confidence: 0, vehicles: [[...car.slice(0, 5), 2, 1]] });
  assert.deepStrictEqual([cars.eps.length, cars.alarms.length], [1, 0]);
});

test('area: Ends after 1 s ends the activity 1 s after the area is empty', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = areaSetup({ motion: 'move', endAfterSec: 1 });
  await s.auto.handleEvent({ cameraId: 'cam1', confidence: 0.9, persons: [atStove] });
  t.mock.timers.tick(1000);
  await s.auto.tick();
  assert.strictEqual(s.auto.areasNow().length, 1, 'still running at 1 s');
  t.mock.timers.tick(1000);
  await s.auto.tick();
  assert.strictEqual(s.auto.areasNow().length, 0);
  assert.match(s.eps[0].actions.at(-1), /ended: no one in the area for 1 s/);
});

test('alarm phones: quiet time until a rule is in its hours', () => {
  const { quietSeconds } = require('../automations');
  const night = { from: '19:00', to: '07:00', days: [0, 1, 2, 3, 4, 5, 6] };
  const allDay = { from: '00:00', to: '00:00' };
  const t = (hh, mm) => new Date(2026, 0, 1, hh, mm, 30).getTime();
  assert.strictEqual(quietSeconds([], t(12, 0)), 3600, 'no rule: back in an hour');
  assert.strictEqual(quietSeconds([allDay], t(12, 0)), 0);
  assert.strictEqual(quietSeconds([night], t(23, 0)), 0, 'in its hours');
  assert.strictEqual(quietSeconds([night], t(12, 0)), 3600, 'far away: an hour');
  assert.strictEqual(quietSeconds([night], t(18, 30)), 28 * 60, 'back at 18:58:30');
  assert.strictEqual(quietSeconds([night], t(18, 58)), 0, 'within 2 minutes');
  assert.strictEqual(quietSeconds([night], t(7, 0)), 3600);
});

test('camera turn: points follow the picture, mirror first, then clockwise', () => {
  const { shownPoint, rawPoint, turnZone } = require('../automations');
  // The camera's top-left corner, as shown (same cases as the detector's orient test).
  assert.deepStrictEqual(shownPoint([0, 0], { rotation: 90 }), [1, 0]);
  assert.deepStrictEqual(shownPoint([0, 0], { rotation: 180 }), [1, 1]);
  assert.deepStrictEqual(shownPoint([0, 0], { rotation: 270 }), [0, 1]);
  assert.deepStrictEqual(shownPoint([0, 0], { mirror: true }), [1, 0]);
  assert.deepStrictEqual(shownPoint([0, 0], { rotation: 90, mirror: true }), [1, 1]);
  for (const o of [{}, { rotation: 90 }, { rotation: 180, mirror: true }, { rotation: 270, mirror: true }]) {
    assert.deepStrictEqual(rawPoint(shownPoint([0.2, 0.7], o), o).map((n) => Math.round(n * 1000) / 1000), [0.2, 0.7]);
  }
  // An area drawn upright moves with a new turn to the same place in the scene.
  const z = turnZone({ points: [[0.1, 0.2], [0.3, 0.2], [0.3, 0.4]] }, { rotation: 0 }, { rotation: 90 });
  assert.deepStrictEqual(z.points, [[0.8, 0.1], [0.8, 0.3], [0.6, 0.3]]);
  assert.deepStrictEqual(turnZone(z, { rotation: 90 }, { rotation: 0 }).points, [[0.1, 0.2], [0.3, 0.2], [0.3, 0.4]]);
});
