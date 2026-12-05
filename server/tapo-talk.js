'use strict';
// Talking through a TP-Link Tapo camera's speaker (two-way audio).
//
// Tapo cameras take the speaker audio on their stream port (8800), after a
// login with the TP-Link account ("cloud") password. TP-Link does not document
// this protocol; it was worked out by the go2rtc project
// (https://github.com/AlexxIT/go2rtc, MIT licence, pkg/tapo). This follows the
// Gundil Intercom app, which follows go2rtc.
//
// The audio: G.711 A-law, 8 kHz, mono, in MPEG-TS packets (stream type 0x90),
// sent as multipart parts with "X-If-Encrypt: 0".
const net = require('node:net');
const crypto = require('node:crypto');

class TapoError extends Error {}

const CLIENT_BOUNDARY = '--client-stream-boundary--';
const DEVICE_BOUNDARY = '--device-stream-boundary--';
const CONNECT_MS = 5000;
const ANSWER_MS = 8000;

const md5 = (s) => crypto.createHash('md5').update(s).digest();
const md5Hex = (parts) => md5(parts.join(':')).toString('hex');
const between = (s, a, b) => {
  const i = s.indexOf(a);
  if (i < 0) return '';
  const j = s.indexOf(b, i + a.length);
  return j < 0 ? '' : s.slice(i + a.length, j);
};
// Upper-case hex MD5 of the cloud password, or SHA-256 when the camera asks.
const hashPassword = (pw, header) => crypto.createHash(header.includes('encrypt_type="3"') ? 'sha256' : 'md5').update(pw, 'utf8').digest('hex').toUpperCase();

// Reads lines and fixed-size blocks from a socket.
class Reader {
  constructor(socket) {
    this.buf = Buffer.alloc(0);
    this.waiter = null;
    this.error = null;
    socket.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.wake(); });
    socket.on('error', (e) => { this.error = this.error || new TapoError(['ECONNRESET', 'EPIPE'].includes(e.code) ? 'The camera closed the connection' : e.message); this.wake(); });
    socket.on('close', () => { this.error = this.error || new TapoError('The camera closed the connection'); this.wake(); });
  }
  wake() { const w = this.waiter; this.waiter = null; if (w) w(); }
  async need(test, timeoutMs) {
    for (;;) {
      const r = test();
      if (r !== undefined) return r;
      if (this.error) throw this.error;
      await new Promise((resolve, reject) => {
        this.waiter = resolve;
        if (timeoutMs) setTimeout(() => reject(new TapoError('The camera did not answer')), timeoutMs).unref();
      });
    }
  }
  readLine(max = 64 * 1024, timeoutMs = ANSWER_MS) {
    return this.need(() => {
      const i = this.buf.indexOf('\r\n');
      if (i < 0) {
        if (this.buf.length > max) throw new TapoError('Unexpected data from the camera');
        return undefined;
      }
      const line = this.buf.toString('latin1', 0, i);
      this.buf = this.buf.subarray(i + 2);
      return line;
    }, timeoutMs);
  }
  async readHeaders(timeoutMs) {
    const headers = {};
    for (;;) {
      const line = await this.readLine(64 * 1024, timeoutMs);
      if (!line) return headers;
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  read(n, timeoutMs = ANSWER_MS) {
    return this.need(() => {
      if (this.buf.length < n) return undefined;
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return out;
    }, timeoutMs);
  }
}

// MPEG-TS for A-law audio, as the Tapo takes it.
const TS = 188;
const PMT_PID = 0x1000;
const AUDIO_PID = 0x100;
const STREAM_PCMA = 0x90;
function crc32mpeg(data) {
  let crc = 0xffffffff;
  for (const b of data) {
    crc ^= b << 24;
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
  }
  return crc >>> 0;
}
function table(pid, tableId, content) {
  const p = Buffer.alloc(TS, 0xff);
  p[0] = 0x47; p[1] = 0x40 | (pid >> 8); p[2] = pid & 0xff; p[3] = 0x10; p[4] = 0;
  const sectionLength = 5 + content.length + 4;
  const section = [tableId, 0xb0 | (sectionLength >> 8), sectionLength & 0xff, 0x00, 0x01, 0xc1, 0x00, 0x00, ...content];
  const crc = crc32mpeg(section);
  section.push(crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff);
  Buffer.from(section).copy(p, 5);
  return p;
}
class TsMuxer {
  constructor() { this.counter = 0; this.pts = 0; }
  header() {
    return Buffer.concat([
      table(0, 0, [0x00, 0x01, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]),
      table(PMT_PID, 2, [0xff, 0xff, 0xf0, 0x00, STREAM_PCMA, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0x00]),
    ]);
  }
  audio(alaw) {
    const size = 3 + 5 + alaw.length;
    const pes = Buffer.alloc(14 + alaw.length);
    pes[2] = 1; pes[3] = 0xc0;
    if (size <= 0xffff) { pes[4] = size >> 8; pes[5] = size & 0xff; }
    pes[6] = 0x80; pes[7] = 0x80; pes[8] = 5;
    const t = this.pts;
    pes[9] = 0x20 | (Math.floor(t / 2 ** 29) & 0x0e) | 1;
    pes[10] = (t >>> 22) & 0xff;
    pes[11] = ((t >>> 14) & 0xfe) | 1;
    pes[12] = (t >>> 7) & 0xff;
    pes[13] = ((t << 1) & 0xfe) | 1;
    alaw.copy(pes, 14);
    this.pts = (this.pts + alaw.length) % 2 ** 32;
    const out = [];
    let off = 0;
    let first = true;
    while (off < pes.length) {
      const p = Buffer.alloc(TS);
      p[0] = 0x47;
      p[1] = (first ? 0x40 : 0) | (AUDIO_PID >> 8);
      p[2] = AUDIO_PID & 0xff;
      const counter = this.counter++ & 0x0f;
      const left = pes.length - off;
      if (left < TS - 4) {
        p[3] = 0x30 | counter;
        const pad = TS - 4 - 1 - left;
        p[4] = pad;
        if (pad > 0) { p[5] = 0x00; p.fill(0xff, 6, 5 + pad); }
        pes.copy(p, 5 + pad, off);
        off += left;
      } else {
        p[3] = 0x10 | counter;
        pes.copy(p, 4, off, off + TS - 4);
        off += TS - 4;
      }
      first = false;
      out.push(p);
    }
    return Buffer.concat(out);
  }
}

// One logged-in connection to the camera's stream port.
async function open(host, port, cloudPassword) {
  const socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); reject(new TapoError('The camera did not answer on the talk port')); }, CONNECT_MS);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => {
      clearTimeout(t);
      reject(new TapoError(e.code === 'ECONNREFUSED' ? 'The camera refused the connection on the talk port' : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? 'The camera is not reachable from the portal' : e.message));
    });
  });
  socket.setNoDelay(true);
  const reader = new Reader(socket);
  try {
    const request = (auth) => 'POST /stream HTTP/1.1\r\n'
      + `Host: ${host}:${port}\r\n`
      + 'User-Agent: Go-http-client/1.1\r\n'
      + 'Content-Length: 0\r\n'
      + `Content-Type: multipart/mixed; boundary=${CLIENT_BOUNDARY}\r\n`
      + (auth ? `Authorization: ${auth}\r\n` : '')
      + '\r\n';
    socket.write(request());
    let status = await reader.readLine();
    let headers = await reader.readHeaders();
    await reader.read(Number(headers['content-length']) || 0);
    const challenge = headers['www-authenticate'] || '';
    if (!/ 401/.test(status) || !challenge.startsWith('Digest')) throw new TapoError(`Unexpected answer from the camera: ${status}`);

    const realm = between(challenge, 'realm="', '"');
    const nonce = between(challenge, 'nonce="', '"');
    const qop = between(challenge, 'qop="', '"');
    const ha1 = md5Hex(['admin', realm, hashPassword(cloudPassword, challenge)]);
    const ha2 = md5Hex(['POST', '/stream']);
    const nc = '00000001';
    const cnonce = crypto.randomBytes(16).toString('hex');
    const response = md5Hex([ha1, nonce, nc, cnonce, qop, ha2]);
    let auth = `Digest username="admin", realm="${realm}", nonce="${nonce}", uri="/stream", qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
    const opaque = between(challenge, 'opaque="', '"');
    if (opaque) auth += `, opaque="${opaque}", algorithm=MD5`;
    socket.write(request(auth));
    status = await reader.readLine();
    headers = await reader.readHeaders();
    if (/ 401/.test(status)) throw new TapoError('The camera refused the TP-Link account password');
    if (!/ 200/.test(status)) throw new TapoError(`The camera answered: ${status}`);

    const exchange = headers['key-exchange'] || '';
    const keyNonce = between(exchange, 'nonce="', '"');
    let username = 'admin';
    let password = hashPassword(cloudPassword, exchange);
    if (exchange.includes('username="none"')) { username = 'none'; password = 'TPL075526460603'; }
    return { socket, reader, key: md5(`${keyNonce}:${password}`), iv: md5(`${username}:${keyNonce}`) };
  } catch (e) {
    socket.destroy();
    throw e;
  }
}

function writePart(conn, contentType, body, extra = '', crlf = true) {
  conn.socket.write(Buffer.concat([
    Buffer.from(`--${CLIENT_BOUNDARY}\r\nContent-Type: ${contentType}\r\n${extra}Content-Length: ${body.length}\r\n\r\n`, 'latin1'),
    body,
    crlf ? Buffer.from('\r\n') : Buffer.alloc(0),
  ]));
}

async function readPart(conn, timeoutMs) {
  for (;;) {
    const line = await conn.reader.readLine(1 << 20, timeoutMs);
    if (line.startsWith(`--${DEVICE_BOUNDARY}`)) break;
  }
  const headers = await conn.reader.readHeaders(timeoutMs);
  const length = Number(headers['content-length']);
  if (!Number.isInteger(length) || length < 0 || length > 8 << 20) throw new TapoError('Unexpected data from the camera');
  return { headers, body: await conn.reader.read(length, timeoutMs) };
}

// AES-128-CBC with the same IV for every part, PKCS#7 padded.
function decrypt(conn, body) {
  if (!body.length || body.length % 16) return body;
  const d = crypto.createDecipheriv('aes-128-cbc', conn.key, conn.iv);
  d.setAutoPadding(false);
  const out = Buffer.concat([d.update(body), d.final()]);
  const pad = out[out.length - 1];
  return pad >= 1 && pad <= 16 ? out.subarray(0, out.length - pad) : out;
}

// A JSON request; returns the session id of the answer.
async function jsonRequest(conn, json) {
  writePart(conn, 'application/json', Buffer.from(json, 'utf8'));
  for (;;) {
    const { headers, body } = await readPart(conn, ANSWER_MS);
    if (!(headers['content-type'] || '').includes('json')) continue;
    let v;
    try { v = JSON.parse((headers['x-if-encrypt'] === '1' ? decrypt(conn, body) : body).toString('utf8')); } catch { throw new TapoError('The camera sent an answer the portal cannot read'); }
    const params = v && v.params;
    if (!params || typeof params !== 'object') throw new TapoError('The camera refused to open its speaker');
    if (Number.isInteger(params.error_code) && params.error_code !== 0) throw new TapoError(`The camera refused to open its speaker (error ${params.error_code})`);
    return String(params.session_id ?? '');
  }
}

// An open line to a camera's speaker. send() takes A-law, 8 kHz.
class TapoTalk {
  constructor({ host, port = 8800, cloudPassword }) {
    Object.assign(this, { host, port, cloudPassword });
    this.closed = false;
    this.onClose = null; // (error | null) when the line ends
    this.sentBytes = 0;
  }

  async start() {
    const conn = await open(this.host, this.port, this.cloudPassword);
    if (this.closed) { conn.socket.destroy(); return; }
    this.conn = conn;
    try {
      this.session = await jsonRequest(conn, '{"params":{"talk":{"mode":"aec"},"method":"get"},"seq":3,"type":"request"}');
    } catch (e) {
      this.close();
      throw e;
    }
    this.muxer = new TsMuxer();
    this.write(this.muxer.header());
    // Read what the camera sends, to notice when it hangs up.
    (async () => {
      try { for (;;) await readPart(conn, 0); } catch (e) { if (!this.closed) this.close(e); }
    })();
  }

  write(ts) {
    writePart(this.conn, 'audio/mp2t', ts, `X-If-Encrypt: 0\r\nX-Session-Id: ${this.session}\r\n`, false);
  }

  send(alaw) {
    if (this.closed || !this.conn || !alaw.length) return;
    this.write(this.muxer.audio(alaw));
    this.sentBytes += alaw.length;
  }

  close(error = null) {
    if (this.closed) return;
    this.closed = true;
    if (this.conn) this.conn.socket.destroy();
    if (this.onClose) this.onClose(error);
  }
}

module.exports = { TapoTalk, TapoError, TsMuxer, hashPassword };
