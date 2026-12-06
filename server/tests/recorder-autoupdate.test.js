'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeAutoUpdate } = require('../recorder-autoupdate');

function setup(recs, { enabled = true } = {}) {
  let t = 1000;
  const pushed = [];
  const logs = [];
  const p = { version: '1.1.0', build: 'b2' };
  const u = makeAutoUpdate({
    recordersList: () => recs,
    enabled: () => enabled,
    pkg: () => p,
    info: async (r) => { if (r.offline) throw new Error('timed out'); return r.info; },
    push: async (r) => { if (r.refuse) throw new Error('refused'); pushed.push(r.id); r.info = { ...r.info, build: 'b2' }; return { restarting: true }; },
    log: (r, msg, ok) => logs.push([ok, msg]),
    now: () => t,
  });
  return { u, pushed, logs, p, advance: (ms) => { t += ms; } };
}
const ok = (build) => ({ build, can_update: true, self_update: true, update: {} });

test('auto update: pushes to recorders on another build, once', async () => {
  const recs = [{ id: 'a', name: 'A', info: ok('b1') }, { id: 'b', name: 'B', info: ok('b2') }];
  const s = setup(recs);
  await s.u.tick();
  assert.deepStrictEqual(s.pushed, ['a']);
  assert.match(s.logs[0][1], /A: version 1.1.0 \(build b2\), automatic/);
  assert.strictEqual(s.u.state('b').result, 'up to date');
  await s.u.tick();   // within 10 minutes: nothing
  s.advance(11 * 60e3);
  await s.u.tick();   // A is now up to date
  assert.deepStrictEqual(s.pushed, ['a']);
});

test('auto update: off, offline, cannot update, rolled back', async () => {
  const off = setup([{ id: 'a', name: 'A', info: ok('b1') }], { enabled: false });
  await off.u.tick();
  assert.deepStrictEqual(off.pushed, []);

  const recs = [
    { id: 'o', name: 'Off', offline: true },
    { id: 'k', name: 'Key', info: { ...ok('b1'), can_update: false } },
    { id: 'r', name: 'Rolled', info: { ...ok('b1'), update: { state: 'rolled_back', build: 'b2', error: 'crashed' } } },
  ];
  const s = setup(recs);
  await s.u.tick();
  assert.deepStrictEqual(s.pushed, []);
  assert.match(s.u.state('o').result, /offline/);
  assert.match(s.u.state('k').result, /cannot be updated/);
  assert.match(s.u.state('r').result, /failed on the recorder: crashed/);
  // The offline one comes back after an hour; the rolled-back one waits for a new build.
  recs[0].offline = false; recs[0].info = ok('b1');
  s.advance(61 * 60e3);
  await s.u.tick();
  assert.deepStrictEqual(s.pushed, ['o']);
  s.p.build = 'b3';
  await s.u.tick();
  assert.ok(s.pushed.includes('r'), 'a new portal build is tried again');
});

test('auto update: a refused push is logged and retried later', async () => {
  const s = setup([{ id: 'a', name: 'A', info: ok('b1'), refuse: true }]);
  await s.u.tick();
  assert.deepStrictEqual(s.logs, [[false, 'A: refused']]);
  s.advance(30 * 60e3);
  await s.u.tick();
  assert.strictEqual(s.logs.length, 1, 'waits an hour');
});
