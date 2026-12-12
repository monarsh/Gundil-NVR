'use strict';
// Alarm notifications through the portal API: a phone key from a signed-in
// account, a long poll that gets the alarm of a person area rule, its picture,
// the account's sites only, and the phone turning its alarms off.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 39500 + Math.floor(Math.random() * 400);
const B = `http://127.0.0.1:${PORT}`;
const TOKEN = 'detector-token-for-the-test-1234';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

async function call(method, url, { body, cookie, key } = {}) {
  const r = await fetch(B + url, {
    method,
    headers: { 'x-requested-with': 'camwall', 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body && JSON.stringify(body),
  });
  const sid = (r.headers.getSetCookie().find((c) => c.startsWith('sid=')) || '').split(';')[0];
  const type = r.headers.get('content-type') || '';
  return { status: r.status, sid, body: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}

test('alarm notifications: phone key, long poll, picture, sites, turn off', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gundil-alarm-'));
  const zone = { points: [[0.5, 0.2], [0.9, 0.2], [0.9, 0.8], [0.5, 0.8]] };
  const rule = (id, cameraId, alarm) => ({ id, name: `Intruder ${id}`, cameraId, trigger: 'area', object: 'person', motion: 'move', activity: 'Intruder', zone, stayAfterSec: 0, endAfterSec: 120, actions: [], days: [0, 1, 2, 3, 4, 5, 6], from: '00:00', to: '00:00', offAfterSec: 300, minConfidence: 0.5, enabled: true, alarm });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
    groups: [{ id: 'g1', name: 'Home' }, { id: 'g2', name: 'Shop' }],
    cameras: [{ id: 'c1', groupId: 'g1', name: 'Gate', url: 'rtsp://cam/1' }, { id: 'c2', groupId: 'g2', name: 'Door', url: 'rtsp://cam/2' }, { id: 'c3', groupId: 'g1', name: 'Garage', url: 'rtsp://cam/3' }],
    detection: { enabled: true },
    automations: [rule('r1', 'c1', true), rule('r2', 'c2', true), rule('r3', 'c3', true)],
  }));
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env: { ...process.env, PORT: String(PORT), DATA_DIR: dir, ADMIN_PASSWORD: 'firstpass1', HTTP_BIND: '127.0.0.1', DETECTOR_TOKEN: TOKEN, ALARM_BEAT_MS: '100' }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 50; i++) { try { await fetch(B + '/api/login/info'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  const login = await call('POST', '/api/login', { body: { username: 'admin', password: 'firstpass1' } });
  const cookie = login.sid;
  assert.strictEqual((await call('PUT', '/api/me/password', { cookie, body: { password: 'secondpass2' } })).status, 200);
  // A viewer of the Home site only.
  assert.strictEqual((await call('POST', '/api/users', { cookie, body: { username: 'homeview', password: 'viewerpass3', role: 'viewer', groupIds: ['g1'], access: 'live' } })).status, 201);
  const v = await call('POST', '/api/login', { body: { username: 'homeview', password: 'viewerpass3' } });
  assert.strictEqual(v.status, 200);

  // Keys: no session, no key; a session gets one.
  assert.strictEqual((await call('POST', '/api/alarm-phones', { body: { name: 'x' } })).status, 401);
  const phone = await call('POST', '/api/alarm-phones', { cookie, body: { name: 'Pixel' } });
  assert.strictEqual(phone.status, 201);
  assert.match(phone.body.key, /^[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
  const vphone = await call('POST', '/api/alarm-phones', { cookie: v.sid, body: { name: 'Viewer phone' } });
  assert.deepStrictEqual((await call('GET', '/api/alarm-phones', { cookie })).body.map((p) => p.name), ['Pixel']);
  assert.strictEqual((await call('GET', '/api/alarms')).status, 401);
  assert.strictEqual((await call('GET', '/api/alarms', { key: phone.body.key.slice(0, 17) + 'x'.repeat(43) })).status, 401);

  // First ask: the current number.
  const first = await call('GET', '/api/alarms', { key: phone.body.key });
  assert.deepStrictEqual([first.status, first.body.seq, first.body.alarms], [200, 0, []]);
  const boot = first.body.boot;

  // Both phones wait; a person moves in the Gate area (Home), then at the Door (Shop).
  const adminWait = call('GET', `/api/alarms?after=0&boot=${boot}`, { key: phone.body.key });
  const viewerWait = call('GET', `/api/alarms?after=0&boot=${boot}`, { key: vphone.body.key });
  await new Promise((r) => setTimeout(r, 200));
  const event = (cameraId) => fetch(`${B}/api/internal/detector/events`, { method: 'POST', headers: { 'x-requested-with': 'camwall', 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cameraId, confidence: 0.9, jpeg: JPEG.toString('base64'), persons: [[0.6, 0.3, 0.8, 0.9, 0.9, 1]] }) });
  assert.strictEqual((await event('c1')).status, 200);
  const got = (await adminWait).body;
  assert.deepStrictEqual(got.alarms.map((a) => [a.seq, a.camera, a.activity, a.count, a.snapshot]), [[1, 'Gate', 'Intruder', 1, true]]);
  assert.strictEqual((await viewerWait).body.alarms[0].camera, 'Gate');
  const pic = await call('GET', '/api/alarms/1/snapshot', { key: phone.body.key });
  assert.deepStrictEqual([pic.status, pic.body.equals(JPEG)], [200, true]);

  assert.strictEqual((await event('c2')).status, 200);
  assert.deepStrictEqual((await call('GET', `/api/alarms?after=1&boot=${boot}`, { key: phone.body.key })).body.alarms.map((a) => a.camera), ['Door']);
  // The viewer does not see the Shop alarm or its picture.
  assert.strictEqual((await call('GET', '/api/alarms/2/snapshot', { key: vphone.body.key })).status, 404);
  // Another boot (the portal restarted): every alarm of this start.
  assert.strictEqual((await call('GET', '/api/alarms?after=7&boot=old', { key: phone.body.key })).body.alarms.length, 2);

  // A long wait (app 1.6.0+): spaces while it waits, then the JSON.
  const longWait = fetch(`${B}/api/alarms?after=2&boot=${boot}&wait=600`, { headers: { authorization: `Bearer ${phone.body.key}` } });
  await new Promise((r) => setTimeout(r, 350));
  assert.strictEqual((await event('c1')).status, 200); // the Gate activity still runs: no new alarm
  const third = await fetch(`${B}/api/internal/detector/events`, { method: 'POST', headers: { 'x-requested-with': 'camwall', 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cameraId: 'c3', confidence: 0.9, persons: [[0.6, 0.3, 0.8, 0.9, 0.9, 1]] }) });
  assert.strictEqual(third.status, 200);
  const lw = await longWait;
  const text = await lw.text();
  assert.match(text, /^ {2,}\{/, 'spaces before the JSON');
  assert.deepStrictEqual(JSON.parse(text).alarms.map((a) => a.camera), ['Garage']);

  // No alarm rule in its hours (here: all disabled): the phone may go offline for an hour.
  for (const id of ['r1', 'r2', 'r3']) assert.strictEqual((await call('POST', `/api/automations/${id}/enabled`, { cookie, body: { enabled: false } })).status, 200);
  const quiet = await call('GET', `/api/alarms?after=3&boot=${boot}&wait=600&quiet=1`, { key: phone.body.key });
  assert.deepStrictEqual([quiet.status, quiet.body.quietSec, quiet.body.alarms], [200, 3600, []]);
  // An alarm still waiting comes first, without quietSec.
  const first2 = await call('GET', `/api/alarms?after=2&boot=${boot}&wait=600&quiet=1`, { key: phone.body.key });
  assert.deepStrictEqual([first2.body.quietSec, first2.body.alarms.map((a) => a.camera)], [undefined, ['Garage']]);

  // The phone turns its alarms off: its key stops working.
  assert.strictEqual((await call('DELETE', '/api/alarms/phone', { key: phone.body.key })).status, 200);
  assert.strictEqual((await call('GET', '/api/alarms', { key: phone.body.key })).status, 401);
  assert.deepStrictEqual((await call('GET', '/api/alarm-phones', { cookie })).body, []);
  // The viewer turns it off from the page.
  assert.strictEqual((await call('DELETE', `/api/alarm-phones/${vphone.body.id}`, { cookie: v.sid })).status, 200);
  assert.strictEqual((await call('GET', '/api/alarms', { key: vphone.body.key })).status, 401);
});
