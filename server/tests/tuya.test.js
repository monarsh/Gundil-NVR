'use strict';
// Tuya request signing, checked against the worked examples in Tuya's
// documentation ("Sign Requests for Cloud Authorization", new signature).
const test = require('node:test');
const assert = require('node:assert');
const { sign, stringToSign, canonicalUrl, REGIONS } = require('../tuya');

const base = {
  clientId: '1KAD46OrT9HafiKdsXeg',
  secret: '4OHBOnWOqaEC1mWXOpVL3yV50s0qGSRC',
  t: '1588925778000',
  nonce: '5138cc3a9033d69856923fd07b491173',
  method: 'GET',
  signedHeaders: [['area_id', '29a33e8796834b1efa6'], ['call_id', '8afdb70ab2ed11eb85290242ac130003']],
};

test('token API sign matches Tuya example', () => {
  assert.strictEqual(sign({ ...base, pathWithQuery: '/v1.0/token?grant_type=1' }),
    '9E48A3E93B302EEECC803C7241985D0A34EB944F40FB573C7B5C2A82158AF13E');
});

test('business API sign matches Tuya example', () => {
  assert.strictEqual(sign({ ...base, accessToken: '3f4eda2bdec17232f67c0b188af3eec1', pathWithQuery: '/v2.0/apps/schema/users?page_no=1&page_size=50' }),
    'AE4481C692AA80B25F3A7E12C3A5FD9BBF6251539DD78E565A1A72A508A88784');
});

test('query is sorted by key', () => {
  assert.strictEqual(canonicalUrl('/x?start_time=1&event_types=1&end_time=2'), '/x?end_time=2&event_types=1&start_time=1');
});

test('no signed headers gives an empty line before the URL', () => {
  assert.strictEqual(stringToSign('get', '/v1.0/token?grant_type=1', ''),
    'GET\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n\n/v1.0/token?grant_type=1');
});

test('all seven Tuya data centres, Singapore included', () => {
  assert.strictEqual(Object.keys(REGIONS).length, 7);
  assert.strictEqual(REGIONS.sg.host, 'https://openapi-sg.iotbing.com');
});

test('device list: the app name, not the product name; switch names from the app', async () => {
  const http = require('http');
  const { createClient } = require('../tuya');
  const ok = (res, result) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ success: true, result })); };
  const server = http.createServer((req, res) => {
    const u = req.url;
    if (u.startsWith('/v1.0/token')) return ok(res, { access_token: 'tok', expire_time: 7200 });
    if (u.startsWith('/v2.0/cloud/thing/device')) {
      return ok(res, [
        { id: 'lamp1', name: 'Smart Bulb-x1', customName: 'Porch lamp', productName: 'Smart Bulb', isOnline: true, status: [{ code: 'switch_led', value: false }] },
        { id: 'gang2', name: '2 Gang Switch', customName: 'Hall switch', isOnline: true, status: [{ code: 'switch_1', value: false }, { code: 'switch_2', value: true }] },
        { id: 'gang3', name: '3 Gang Switch', isOnline: true, status: [{ code: 'switch_1', value: false }, { code: 'switch_2', value: false }, { code: 'switch_3', value: false }] },
      ]);
    }
    if (u === '/v1.0/devices/gang2/multiple-names') return ok(res, [{ identifier: 'switch_1', name: 'Ceiling' }, { identifier: '2', name: 'Stairs' }]);
    if (u === '/v1.0/devices/gang3/multiple-names') return ok(res, []);
    if (u === '/v1.0/iot-03/devices/gang3/functions') return ok(res, { functions: [{ code: 'switch_1', name: 'Switch 1' }, { code: 'switch_2', name: 'Switch 2' }] });
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.TUYA_BASE = `http://127.0.0.1:${server.address().port}`;
  try {
    const list = await createClient({ region: 'eu', accessId: 'id', accessSecret: 'secret', uid: '' }).devices();
    const byId = Object.fromEntries(list.map((d) => [d.id, d]));
    assert.strictEqual(byId.lamp1.name, 'Porch lamp');
    assert.deepStrictEqual(byId.lamp1.switches, [{ code: 'switch_led', name: '' }]);
    assert.strictEqual(byId.gang2.name, 'Hall switch');
    assert.deepStrictEqual(byId.gang2.switches, [{ code: 'switch_1', name: 'Ceiling' }, { code: 'switch_2', name: 'Stairs' }]);
    assert.strictEqual(byId.gang3.name, '3 Gang Switch'); // no custom name: the name field
    assert.deepStrictEqual(byId.gang3.switches.map((s) => s.name), ['Switch 1', 'Switch 2', 'switch_3']);
  } finally {
    delete process.env.TUYA_BASE;
    server.close();
  }
});

test('scenes: homes from the project spaces, current scene API, older API as fallback; run', async () => {
  const http = require('http');
  const { createClient } = require('../tuya');
  const calls = [];
  const ok = (res, result) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ success: true, result })); };
  const no = (res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ success: false, code: 1106, msg: 'permission deny' })); };
  const server = http.createServer((req, res) => {
    const u = req.url;
    calls.push(`${req.method} ${u}`);
    if (u.startsWith('/v1.0/token')) return ok(res, { access_token: 'tok', expire_time: 7200 });
    if (u === '/v2.0/cloud/space/child') return ok(res, { data: [111, 222], page_size: 20 });
    if (u.startsWith('/v2.0/cloud/scene/rule?') && u.includes('space_id=111')) {
      return ok(res, { list: [{ id: 'r1', name: 'Kitchen mode', status: 'enable', type: 'scene' }, { id: 'r2', name: 'Away', status: 'disable', type: 'scene' }], has_more: false });
    }
    if (u.startsWith('/v2.0/cloud/scene/rule?')) return no(res); // space 222: only the older API
    if (u === '/v1.1/homes/222/scenes') return ok(res, [{ scene_id: 'old1', name: 'Garage', enabled: true }]);
    if (u === '/v2.0/cloud/scene/rule/r1/actions/trigger') return ok(res, true);
    if (u === '/v1.0/homes/222/scenes/old1/trigger') return ok(res, true);
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.TUYA_BASE = `http://127.0.0.1:${server.address().port}`;
  try {
    const c = createClient({ region: 'eu', accessId: 'id', accessSecret: 'secret', uid: '' });
    const list = await c.scenes();
    assert.deepStrictEqual(list.map((x) => [x.name, x.homeId, x.api, x.enabled]), [['Away', '111', 'v2', false], ['Garage', '222', 'v1', true], ['Kitchen mode', '111', 'v2', true]]);
    await c.runScene({ api: 'v2', homeId: '111', sceneId: 'r1' });
    await c.runScene({ api: 'v1', homeId: '222', sceneId: 'old1' });
    assert.ok(calls.includes('POST /v2.0/cloud/scene/rule/r1/actions/trigger'));
    assert.ok(calls.includes('POST /v1.0/homes/222/scenes/old1/trigger'));
  } finally {
    delete process.env.TUYA_BASE;
    server.close();
  }
});

test('scenes: no permission gives a hint about the Tuya services', async () => {
  const http = require('http');
  const { createClient } = require('../tuya');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/v1.0/token')) return res.end(JSON.stringify({ success: true, result: { access_token: 'tok', expire_time: 7200 } }));
    if (req.url === '/v2.0/cloud/space/child') return res.end(JSON.stringify({ success: true, result: { data: [111] } }));
    res.end(JSON.stringify({ success: false, code: 1106, msg: 'permission deny' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.TUYA_BASE = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(createClient({ region: 'eu', accessId: 'id', accessSecret: 'secret' }).scenes(), /permission deny.*Smart Home Scene Linkage/);
  } finally {
    delete process.env.TUYA_BASE;
    server.close();
  }
});
