'use strict';
// "Remember this device": the portal runs on a temporary data folder; the test
// signs in like a browser (cookies by hand) and checks the remembered key.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 39000 + Math.floor(Math.random() * 500);
const B = `http://127.0.0.1:${PORT}`;

function client() {
  const jar = {};
  const call = async (method, url, body, query = '') => {
    const r = await fetch(B + url + query, {
      method,
      headers: { 'x-requested-with': 'camwall', 'content-type': 'application/json', cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body && JSON.stringify(body),
    });
    for (const c of r.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(';');
      const [k, v] = kv.split('=');
      if (/max-age=0/i.test(attrs.join(';')) || !v) delete jar[k]; else jar[k] = v;
    }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { call, jar };
}

test('remember this device', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gundil-remember-'));
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env: { ...process.env, PORT: String(PORT), DATA_DIR: dir, ADMIN_PASSWORD: 'firstpass1', HTTP_BIND: '127.0.0.1' }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 50; i++) { try { await fetch(B + '/api/login/info'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  assert.strictEqual((await client().call('GET', '/api/login/info')).body.rememberDays, 30);
  const a = client();
  assert.strictEqual((await a.call('POST', '/api/login', { username: 'admin', password: 'firstpass1', remember: true, deviceName: 'Car' })).status, 200);
  assert.ok(a.jar.rid, 'the device got a key');
  // The first password change keeps this device (it forgets the others).
  assert.strictEqual((await a.call('PUT', '/api/me/password', { password: 'secondpass2' })).status, 200);
  const dev = (await a.call('GET', '/api/me/devices')).body.devices;
  assert.deepStrictEqual(dev.map((d) => [d.name, d.current]), [['Car', true]]);

  // The session ends: the key signs in again, and is replaced.
  delete a.jar.sid;
  const key1 = a.jar.rid;
  assert.strictEqual((await a.call('GET', '/api/me')).status, 401);
  const r = await a.call('POST', '/api/login/remembered');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.user.username, 'admin');
  assert.notStrictEqual(a.jar.rid, key1, 'a new key');
  assert.strictEqual((await a.call('GET', '/api/me')).status, 200);

  // The old key still works for a minute (a second tab), a made-up one never.
  const tab = client(); tab.jar.rid = key1;
  assert.strictEqual((await tab.call('POST', '/api/login/remembered')).status, 200);
  const bad = client(); bad.jar.rid = key1.split('.')[0] + '.' + 'x'.repeat(43);
  assert.strictEqual((await bad.call('POST', '/api/login/remembered')).status, 401);
  assert.strictEqual(bad.jar.rid, undefined, 'the cookie is removed');
  assert.strictEqual((await client().call('POST', '/api/login/remembered')).status, 401, 'no key');

  // Idle sign-out keeps the device; logout forgets it.
  await a.call('POST', '/api/logout', null, '?idle=1');
  assert.ok(a.jar.rid);
  assert.strictEqual((await a.call('POST', '/api/login/remembered')).status, 200);
  const users = (await a.call('GET', '/api/users')).body;
  assert.strictEqual(users.find((u) => u.username === 'admin').devices, 1);
  await a.call('POST', '/api/logout');
  assert.strictEqual(a.jar.rid, undefined);
  const b = client(); b.jar.rid = tab.jar.rid;
  assert.strictEqual((await b.call('POST', '/api/login/remembered')).status, 401, 'forgotten on the portal too');

  // Off in Settings: no key at sign-in.
  const c = client();
  await c.call('POST', '/api/login', { username: 'admin', password: 'secondpass2' });
  const st = (await c.call('GET', '/api/me')).body.settings;
  assert.strictEqual((await c.call('PUT', '/api/settings', { ...st, rememberDays: 0 })).status, 200);
  const d = client();
  await d.call('POST', '/api/login', { username: 'admin', password: 'secondpass2', remember: true, deviceName: 'X' });
  assert.strictEqual(d.jar.rid, undefined);
  assert.strictEqual((await d.call('GET', '/api/login/info')).body.rememberDays, 0);
});
