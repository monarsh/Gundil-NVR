'use strict';
// The alarm feed for phones (server/alarms.js): numbered alarms, long poll.
const test = require('node:test');
const assert = require('node:assert');
const { create, MAX_ALARMS } = require('../alarms');

const all = () => true;

test('alarms: a phone without after gets the current number only', async () => {
  const al = create();
  al.add({ camera: 'Gate', groupId: 'g1' });
  assert.deepStrictEqual(await al.wait(-1, all), { seq: 1, alarms: [] });
  assert.deepStrictEqual(await al.wait(99, all), { seq: 1, alarms: [] }, 'a number from the future: start again');
});

test('alarms: newer alarms at once, then a wait for the next one', async () => {
  const al = create();
  al.add({ camera: 'Gate', groupId: 'g1' });
  al.add({ camera: 'Door', groupId: 'g2' });
  const r = await al.wait(0, all);
  assert.deepStrictEqual([r.seq, r.alarms.map((a) => a.camera)], [2, ['Gate', 'Door']]);
  const onlyG1 = (a) => a.groupId === 'g1';
  assert.deepStrictEqual((await al.wait(0, onlyG1)).alarms.map((a) => a.seq), [1], 'only the sites of the account');

  const waiting = al.wait(2, onlyG1, 5000);
  assert.strictEqual(al.waiting(), 1);
  al.add({ camera: 'Door', groupId: 'g2' }); // not for this phone: it keeps waiting
  assert.strictEqual(al.waiting(), 1);
  al.add({ camera: 'Gate', groupId: 'g1' });
  const got = await waiting;
  assert.deepStrictEqual([got.seq, got.alarms.map((a) => a.seq)], [4, [4]]);
  assert.strictEqual(al.waiting(), 0);
});

test('alarms: the wait ends empty after its time; old alarms are dropped', async () => {
  const al = create();
  assert.deepStrictEqual(await al.wait(0, all, 20), { seq: 0, alarms: [] });
  for (let i = 0; i < MAX_ALARMS + 5; i++) al.add({ camera: `C${i}`, groupId: 'g1' });
  const r = await al.wait(0, all);
  assert.strictEqual(r.alarms.length, MAX_ALARMS);
  assert.strictEqual(r.alarms[0].seq, 6);
  assert.strictEqual(al.find(1), null);
  assert.strictEqual(al.find(6).camera, 'C5');
  assert.match(al.boot, /^[0-9a-f]{12}$/);
});

test('alarms: a phone that goes away stops waiting', async () => {
  const al = create();
  const p = al.wait(0, all, 60_000);
  assert.strictEqual(al.waiting(), 1);
  p.cancel();
  assert.deepStrictEqual(await p, { seq: 0, alarms: [] });
  assert.strictEqual(al.waiting(), 0);
  al.wait(-1, all).cancel(); // an answer at once: cancel does nothing
});
