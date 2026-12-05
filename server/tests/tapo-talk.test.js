'use strict';
// Two-way audio: the Tapo talk client against a fake camera that checks the
// digest login and reads the speaker audio back out of the MPEG-TS parts.
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const crypto = require('node:crypto');
const { TapoTalk, hashPassword } = require('../tapo-talk');

const CLOUD = 'Cloud pass 1!';
const md5Hex = (s) => crypto.createHash('md5').update(s).digest('hex');

function fakeTapo({ sha256 = true, encryptAnswer = false, refuseTalk = false } = {}) {
  const got = { parts: [], logins: 0, badLogin: 0, sockets: [] };
  const server = net.createServer((sock) => {
    got.sockets.push(sock);
    let buf = Buffer.alloc(0);
    let stage = 0;
    const nonce = crypto.randomBytes(8).toString('hex');
    const keyNonce = crypto.randomBytes(8).toString('hex');
    const challenge = `Digest realm="TP-LINK Streaming Media", nonce="${nonce}", qop="auth"${sha256 ? ', encrypt_type="3"' : ''}`;
    const key = crypto.createHash('md5').update(`${keyNonce}:${hashPassword(CLOUD, challenge)}`).digest();
    const iv = crypto.createHash('md5').update(`admin:${keyNonce}`).digest();
    const part = (type, body, extra = '') => sock.write(Buffer.concat([Buffer.from(`----device-stream-boundary--\r\nContent-Type: ${type}\r\n${extra}Content-Length: ${body.length}\r\n\r\n`), body, Buffer.from('\r\n')]));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (stage < 2) {
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          const head = buf.toString('latin1', 0, end);
          buf = buf.subarray(end + 4);
          if (stage === 0) {
            sock.write(`HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: ${challenge}\r\nContent-Length: 0\r\n\r\n`);
            stage = 1;
            continue;
          }
          // Check the digest as the camera would.
          got.logins++;
          const auth = (head.match(/Authorization: (.*)/) || [])[1] || '';
          const f = (k) => (auth.match(new RegExp(`${k}="?([^",]+)"?`)) || [])[1];
          const ha1 = md5Hex(`admin:TP-LINK Streaming Media:${hashPassword(CLOUD, challenge)}`);
          const want = md5Hex(`${ha1}:${nonce}:${f('nc')}:${f('cnonce')}:${f('qop')}:${md5Hex('POST:/stream')}`);
          if (f('response') !== want) {
            got.badLogin++;
            sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          sock.write(`HTTP/1.1 200 OK\r\nContent-Type: multipart/mixed; boundary=--device-stream-boundary--\r\nKey-Exchange: Digest username="admin" nonce="${keyNonce}"${sha256 ? ' encrypt_type="3"' : ''}\r\n\r\n`);
          stage = 2;
          continue;
        }
        // Client parts.
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.toString('latin1', 0, end);
        const len = Number((head.match(/Content-Length: (\d+)/) || [])[1]);
        const type = (head.match(/Content-Type: (\S+)/) || [])[1];
        const crlf = type === 'application/json' ? 2 : 0;
        if (buf.length < end + 4 + len + crlf) return;
        const body = buf.subarray(end + 4, end + 4 + len);
        buf = buf.subarray(end + 4 + len + crlf);
        got.parts.push({ type, head, body: Buffer.from(body) });
        if (type === 'application/json') {
          const answer = Buffer.from(JSON.stringify(refuseTalk
            ? { type: 'response', seq: 3, params: { error_code: -40401 } }
            : { type: 'response', seq: 3, params: { error_code: 0, session_id: '42' } }));
          if (encryptAnswer) {
            const c = crypto.createCipheriv('aes-128-cbc', key, iv);
            part('application/json', Buffer.concat([c.update(answer), c.final()]), 'X-If-Encrypt: 1\r\n');
          } else part('application/json', answer);
        }
      }
    });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, got, port: server.address().port })));
}

// The A-law payload out of the TS packets, and the PMT stream type.
function demux(ts) {
  let streamType = null;
  const audio = [];
  for (let i = 0; i + 188 <= ts.length; i += 188) {
    const p = ts.subarray(i, i + 188);
    assert.strictEqual(p[0], 0x47);
    const pid = ((p[1] & 0x1f) << 8) | p[2];
    let off = 4;
    if (p[3] & 0x20) off += 1 + p[4];
    if (pid === 0x1000) streamType = p[off + 1 + 12];
    if (pid === 0x100) {
      let payload = p.subarray(off);
      if (p[1] & 0x40) payload = payload.subarray(9 + payload[8]); // PES header
      audio.push(payload);
    }
  }
  return { streamType, audio: Buffer.concat(audio) };
}

for (const variant of [{ sha256: true }, { sha256: false, encryptAnswer: true }]) {
  test(`talk: login (${variant.sha256 ? 'SHA-256' : 'MD5'} password), speaker session, A-law in MPEG-TS`, async () => {
    const f = await fakeTapo(variant);
    try {
      const talk = new TapoTalk({ host: '127.0.0.1', port: f.port, cloudPassword: CLOUD });
      await talk.start();
      const a = crypto.randomBytes(320), b = crypto.randomBytes(1280);
      talk.send(a);
      talk.send(b);
      await new Promise((r) => setTimeout(r, 200));
      talk.close();
      assert.strictEqual(f.got.badLogin, 0);
      const [req, ...media] = f.got.parts;
      assert.match(req.body.toString(), /"talk":\{"mode":"aec"\}/);
      assert.ok(media.length === 3 && media.every((m) => m.type === 'audio/mp2t' && /X-Session-Id: 42/.test(m.head) && /X-If-Encrypt: 0/.test(m.head)));
      const out = demux(Buffer.concat(media.map((m) => m.body)));
      assert.strictEqual(out.streamType, 0x90, 'PMT says G.711 A-law (Tapo)');
      assert.ok(out.audio.equals(Buffer.concat([a, b])), 'the camera gets exactly the audio sent');
    } finally { f.server.close(); }
  });
}

test('talk: wrong password gives a clear message', async () => {
  const f = await fakeTapo();
  try {
    const talk = new TapoTalk({ host: '127.0.0.1', port: f.port, cloudPassword: 'wrong' });
    await assert.rejects(talk.start(), /refused the TP-Link account password/);
  } finally { f.server.close(); }
});

test('talk: the camera refuses the speaker', async () => {
  const f = await fakeTapo({ refuseTalk: true });
  try {
    const talk = new TapoTalk({ host: '127.0.0.1', port: f.port, cloudPassword: CLOUD });
    await assert.rejects(talk.start(), /refused to open its speaker \(error -40401\)/);
  } finally { f.server.close(); }
});

test('talk: the camera hangs up', async () => {
  const f = await fakeTapo();
  try {
    const talk = new TapoTalk({ host: '127.0.0.1', port: f.port, cloudPassword: CLOUD });
    const ended = new Promise((r) => { talk.onClose = r; });
    await talk.start();
    f.got.sockets.forEach((s) => s.destroy()); // the camera side hangs up
    const err = await ended;
    assert.match(String(err && err.message), /closed the connection/);
    assert.strictEqual(talk.closed, true);
  } finally { f.server.close(); }
});
