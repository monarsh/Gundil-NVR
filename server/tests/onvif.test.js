'use strict';
// The ONVIF client against a fake camera that behaves like a Tapo C200:
// LAN addresses in its answers, password digest login, no RelativeMove.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { Camera, withLogin, fromRtsp } = require('../onvif');

const USER = 'camuser';
const PASS = 'cam pass&1';

// zoom: 'none' (no lens, like a Tapo C200), 'continuous' or 'relative'.
function fakeCamera({ relative = false, zoom = 'none' } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const op = (body.match(/<s:Body><(\w+:\w+)/) || [])[1];
      calls.push({ op, path: req.url, chunked: !!req.headers['transfer-encoding'], body });
      const reply = (status, inner) => {
        res.writeHead(status, { 'content-type': 'application/soap+xml' });
        res.end(`<?xml version="1.0"?><env:Envelope xmlns:env="http://www.w3.org/2003/05/soap-envelope"><env:Body>${inner}</env:Body></env:Envelope>`);
      };
      if (op === 'tds:GetSystemDateAndTime') {
        // The camera's clock is 1 hour ahead.
        const d = new Date(Date.now() + 3600e3);
        return reply(200, `<tds:GetSystemDateAndTimeResponse><tt:UTCDateTime><tt:Time><tt:Hour>${d.getUTCHours()}</tt:Hour><tt:Minute>${d.getUTCMinutes()}</tt:Minute><tt:Second>${d.getUTCSeconds()}</tt:Second></tt:Time><tt:Date><tt:Year>${d.getUTCFullYear()}</tt:Year><tt:Month>${d.getUTCMonth() + 1}</tt:Month><tt:Day>${d.getUTCDate()}</tt:Day></tt:Date></tt:UTCDateTime></tds:GetSystemDateAndTimeResponse>`);
      }
      // Login check: digest = base64(sha1(nonce + created + password)).
      const nonce = Buffer.from((body.match(/<Nonce[^>]*>([^<]+)</) || [])[1] || '', 'base64');
      const created = (body.match(/<Created[^>]*>([^<]+)</) || [])[1] || '';
      const digest = (body.match(/<Password[^>]*>([^<]+)</) || [])[1];
      const user = (body.match(/<Username>([^<]*)</) || [])[1];
      const want = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(PASS)])).digest('base64');
      const skew = Math.abs(new Date(created).getTime() - (Date.now() + 3600e3));
      if (user !== USER || digest !== want || skew > 10e3) {
        return reply(400, '<env:Fault><env:Code><env:Value>env:Sender</env:Value><env:Subcode><env:Value>ter:NotAuthorized</env:Value></env:Subcode></env:Code><env:Reason><env:Text xml:lang="en">Sender not Authorized</env:Text></env:Reason></env:Fault>');
      }
      switch (op) {
        case 'tds:GetCapabilities':
          return reply(200, '<tds:GetCapabilitiesResponse><tds:Capabilities><tt:Media><tt:XAddr>http://192.168.1.20:2020/onvif/service</tt:XAddr></tt:Media><tt:PTZ><tt:XAddr>http://192.168.1.20:2020/onvif/service</tt:XAddr></tt:PTZ></tds:Capabilities></tds:GetCapabilitiesResponse>');
        case 'trt:GetProfiles':
          return reply(200, '<trt:GetProfilesResponse>'
            + '<trt:Profiles fixed="true" token="profile_2"><tt:Name>minorStream</tt:Name><tt:VideoEncoderConfiguration><tt:Resolution><tt:Width>640</tt:Width><tt:Height>360</tt:Height></tt:Resolution></tt:VideoEncoderConfiguration><tt:AudioEncoderConfiguration token="a"/></trt:Profiles>'
            + '<trt:Profiles fixed="true" token="profile_1"><tt:Name>mainStream</tt:Name><tt:VideoEncoderConfiguration><tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution></tt:VideoEncoderConfiguration><tt:AudioEncoderConfiguration token="a"/><tt:PTZConfiguration token="ptz"/></trt:Profiles>'
            + '</trt:GetProfilesResponse>');
        case 'trt:GetStreamUri': {
          const n = body.includes('profile_1') ? 1 : 2;
          return reply(200, `<trt:GetStreamUriResponse><trt:MediaUri><tt:Uri>rtsp://192.168.1.20:554/stream${n}</tt:Uri></trt:MediaUri></trt:GetStreamUriResponse>`);
        }
        case 'tptz:RelativeMove':
          if (body.includes('<tt:Zoom') && zoom === 'relative') return reply(200, '<tptz:RelativeMoveResponse/>');
          if (relative && !body.includes('<tt:Zoom')) return reply(200, '<tptz:RelativeMoveResponse/>');
          return reply(500, '<env:Fault><env:Reason><env:Text xml:lang="en">Optional Action Not Implemented</env:Text></env:Reason></env:Fault>');
        case 'tds:GetDeviceInformation':
          return reply(200, '<tds:GetDeviceInformationResponse><tds:Manufacturer>tp-link</tds:Manufacturer><tds:Model>C200</tds:Model></tds:GetDeviceInformationResponse>');
        case 'tptz:ContinuousMove':
          if (body.includes('<tt:Zoom') && zoom === 'none') return reply(500, '<env:Fault><env:Reason><env:Text xml:lang="en">No zoom</env:Text></env:Reason></env:Fault>');
          return reply(200, '<tptz:ContinuousMoveResponse/>');
        case 'tptz:Stop':
          return reply(200, '<tptz:StopResponse/>');
        default:
          return reply(500, '<env:Fault><env:Reason><env:Text>Unknown</env:Text></env:Reason></env:Fault>');
      }
    });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, calls, port: server.address().port })));
}

test('streams: biggest first, with sound flag, reached at the typed address', async () => {
  const f = await fakeCamera();
  try {
    const cam = new Camera({ host: '127.0.0.1', port: f.port, username: USER, password: PASS });
    const streams = await cam.streams();
    assert.deepStrictEqual(streams.map((s) => [s.name, s.width, s.height, s.audio, s.uri]), [
      ['mainStream', 1920, 1080, true, 'rtsp://192.168.1.20:554/stream1'],
      ['minorStream', 640, 360, true, 'rtsp://192.168.1.20:554/stream2'],
    ]);
    assert.strictEqual(await cam.hasPtz(), true);
    assert.deepStrictEqual(await cam.info(), { manufacturer: 'tp-link', model: 'C200' });
    // The LAN address in the answers was replaced by the address the portal reaches.
    assert.ok(f.calls.every((c) => c.path === '/onvif/service' || c.path === '/onvif/device_service'));
    assert.ok(f.calls.every((c) => !c.chunked), 'requests have a fixed length');
  } finally { f.server.close(); }
});

test('pan & tilt: falls back to ContinuousMove + Stop; reverse pan', async () => {
  const f = await fakeCamera();
  try {
    const cam = new Camera({ host: '127.0.0.1', port: f.port, username: USER, password: PASS, reversePan: true });
    await cam.move(1, 0);
    await cam.move(0, -1);
    const ops = f.calls.map((c) => c.op).filter((o) => o.startsWith('tptz:'));
    assert.deepStrictEqual(ops, ['tptz:RelativeMove', 'tptz:ContinuousMove', 'tptz:Stop', 'tptz:ContinuousMove', 'tptz:Stop']);
    const moves = f.calls.filter((c) => c.op === 'tptz:ContinuousMove').map((c) => c.body.match(/PanTilt x="([^"]+)" y="([^"]+)"/).slice(1));
    assert.deepStrictEqual(moves, [['-0.5', '0'], ['0', '-0.5']]);
    assert.ok(f.calls.filter((c) => c.op.startsWith('tptz:')).every((c) => c.body.includes('profile_1')), 'uses the profile with pan & tilt');
  } finally { f.server.close(); }
});

test('pan & tilt: RelativeMove when the camera has it', async () => {
  const f = await fakeCamera({ relative: true });
  try {
    const cam = new Camera({ host: '127.0.0.1', port: f.port, username: USER, password: PASS });
    await cam.move(-1, 1);
    const rel = f.calls.filter((c) => c.op.startsWith('tptz:'));
    assert.deepStrictEqual(rel.map((c) => c.op), ['tptz:RelativeMove']);
    assert.match(rel[0].body, /PanTilt x="-0.1" y="0.1"/);
  } finally { f.server.close(); }
});

test('wrong password: a clear message, and no fallback move', async () => {
  const f = await fakeCamera();
  try {
    const cam = new Camera({ host: '127.0.0.1', port: f.port, username: USER, password: 'wrong' });
    await assert.rejects(cam.streams(), /refused the username or password/);
    await assert.rejects(cam.move(1, 0), /refused the username or password/);
    assert.ok(!f.calls.some((c) => c.op === 'tptz:ContinuousMove'));
  } finally { f.server.close(); }
});

test('no camera on the port: a clear message', async () => {
  const f = await fakeCamera();
  const port = f.port;
  await new Promise((r) => f.server.close(r));
  const cam = new Camera({ host: '127.0.0.1', port, username: USER, password: PASS });
  await assert.rejects(cam.streams(), /refused the connection/);
});

test('login put into the stream URL, and taken from the RTSP URL', () => {
  const login = { host: '10.0.0.5', username: 'cam user', password: 'p@ss:w/rd' };
  const url = withLogin('rtsp://192.168.1.20:554/stream1', login);
  assert.strictEqual(new URL(url).hostname, '10.0.0.5');
  assert.deepStrictEqual(fromRtsp(url), login);
});

test('optical zoom: RelativeMove, ContinuousMove + Stop, or no zoom lens', async () => {
  const rel = await fakeCamera({ zoom: 'relative' });
  try {
    const cam = new Camera({ host: '127.0.0.1', port: rel.port, username: USER, password: PASS });
    await cam.zoom(1);
    const z = rel.calls.filter((c) => c.op.startsWith('tptz:'));
    assert.deepStrictEqual(z.map((c) => c.op), ['tptz:RelativeMove']);
    assert.match(z[0].body, /<tt:Zoom x="0.1"\/>/);
  } finally { rel.server.close(); }
  const cont = await fakeCamera({ zoom: 'continuous' });
  try {
    const cam = new Camera({ host: '127.0.0.1', port: cont.port, username: USER, password: PASS });
    await cam.zoom(-1);
    const z = cont.calls.filter((c) => c.op.startsWith('tptz:'));
    assert.deepStrictEqual(z.map((c) => c.op), ['tptz:RelativeMove', 'tptz:ContinuousMove', 'tptz:Stop']);
    assert.match(z[1].body, /<tt:Zoom x="-0.5"\/>/);
    assert.match(z[2].body, /<tptz:Zoom>true<\/tptz:Zoom>/);
  } finally { cont.server.close(); }
  const none = await fakeCamera();
  try {
    const cam = new Camera({ host: '127.0.0.1', port: none.port, username: USER, password: PASS });
    await assert.rejects(cam.zoom(1), /no optical zoom/);
    const n = none.calls.length;
    await assert.rejects(cam.zoom(1), /no optical zoom/);
    assert.strictEqual(none.calls.length, n, 'not asked again');
    await cam.move(1, 0); // pan & tilt still works
  } finally { none.server.close(); }
});

test('pan & tilt follow the picture turn: up on the screen moves the view up', () => {
  const { cameraDirection: d } = require('../onvif');
  const up = [0, 1]; const right = [1, 0];
  assert.deepStrictEqual(d(...up), [0, 1]);
  // Turned 90° right: the camera's left edge is at the top of the screen.
  assert.deepStrictEqual(d(...up, { rotation: 90 }), [-1, 0]);
  assert.deepStrictEqual(d(...right, { rotation: 90 }), [0, 1]);
  assert.deepStrictEqual(d(...up, { rotation: 180 }), [0, -1]);
  assert.deepStrictEqual(d(...right, { rotation: 180 }), [-1, 0]);
  assert.deepStrictEqual(d(...up, { rotation: 270 }), [1, 0]);
  assert.deepStrictEqual(d(...right, { rotation: 270 }), [0, -1]);
  assert.deepStrictEqual(d(...right, { mirror: true }), [-1, 0]);
  assert.deepStrictEqual(d(...up, { rotation: 90, mirror: true }), [1, 0]);
});
