'use strict';
// Passkeys: a software authenticator (P-256 and Ed25519 keys) makes the
// answers a browser would send; the portal side checks them.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const w = require('../webauthn');

// Minimal CBOR encoder for the test (maps, byte and text strings, ints).
function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: ' + typeof v);
}
const sha = (d) => crypto.createHash('sha256').update(d).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');

function authenticator(kind = 'ec') {
  const { privateKey, publicKey } = kind === 'ec'
    ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = kind === 'ec'
    ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
    : new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]);
  const credId = crypto.randomBytes(16);
  let counter = 0;
  const authData = (rpId, flags, extra = Buffer.alloc(0)) => {
    const c = Buffer.alloc(4); c.writeUInt32BE(counter);
    return Buffer.concat([sha(rpId), Buffer.from([flags]), c, extra]);
  };
  const clientData = (type, challenge, origin) => b64u(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64u(credId),
    setCounter(n) { counter = n; },
    create({ challenge, origin, rpId, flags = 0x45 }) {
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const ad = authData(rpId, flags, Buffer.concat([Buffer.alloc(16), len, credId, cbor(cose)]));
      return { clientDataJSON: clientData('webauthn.create', challenge, origin), attestationObject: b64u(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', ad]]))) };
    },
    get({ challenge, origin, rpId, flags = 0x05 }) {
      const ad = authData(rpId, flags);
      const cd = clientData('webauthn.get', challenge, origin);
      const signed = Buffer.concat([ad, sha(Buffer.from(cd, 'base64url'))]);
      const sig = kind === 'ec' ? crypto.sign('sha256', signed, privateKey) : crypto.sign(null, signed, privateKey);
      return { id: b64u(credId), clientDataJSON: cd, authenticatorData: b64u(ad), signature: b64u(sig) };
    },
  };
}

const RP = { origin: 'https://nvr.lan', rpId: 'nvr.lan' };

for (const kind of ['ec', 'ed25519']) {
  test(`passkey (${kind}): add, then sign in`, () => {
    const a = authenticator(kind);
    const reg = w.verifyRegistration(a.create({ challenge: 'c1', ...RP }), { challenge: 'c1', ...RP });
    assert.strictEqual(reg.id, a.id);
    assert.strictEqual(reg.alg, kind === 'ec' ? -7 : -8);
    const r = w.verifyAssertion(a.get({ challenge: 'c2', ...RP }), { challenge: 'c2', ...RP }, reg);
    assert.strictEqual(r.counter, 0);
  });
}

test('passkey: refuses wrong challenge, origin, address, signature, missing fingerprint check', () => {
  const a = authenticator();
  const reg = w.verifyRegistration(a.create({ challenge: 'c1', ...RP }), { challenge: 'c1', ...RP });
  const check = (answer, want) => assert.throws(() => w.verifyAssertion(answer, { challenge: 'c2', ...RP }, reg), want);
  check(a.get({ challenge: 'old', ...RP }), /expired/);
  check(a.get({ challenge: 'c2', origin: 'https://evil.example', rpId: 'nvr.lan' }), /came from https:\/\/evil.example/);
  check(a.get({ challenge: 'c2', origin: 'https://nvr.lan', rpId: 'evil.example' }), /another address/);
  check(a.get({ challenge: 'c2', ...RP, flags: 0x01 }), /did not check the fingerprint/);
  const bad = a.get({ challenge: 'c2', ...RP });
  bad.signature = authenticator().get({ challenge: 'c2', ...RP }).signature;
  check(bad, /signature is wrong/);
  assert.throws(() => w.verifyRegistration(a.create({ challenge: 'c1', ...RP, flags: 0x41 }), { challenge: 'c1', ...RP }), /did not check/);
});

test('passkey: a counter that goes back means a copied key', () => {
  const a = authenticator();
  const reg = w.verifyRegistration(a.create({ challenge: 'c1', ...RP }), { challenge: 'c1', ...RP });
  a.setCounter(5);
  reg.counter = w.verifyAssertion(a.get({ challenge: 'c2', ...RP }), { challenge: 'c2', ...RP }, reg).counter;
  assert.strictEqual(reg.counter, 5);
  assert.throws(() => w.verifyAssertion(a.get({ challenge: 'c3', ...RP }), { challenge: 'c3', ...RP }, reg), /copied/);
});

test('relying party: https only (except localhost)', () => {
  assert.deepStrictEqual(w.relyingParty('NVR.lan', true), { rpId: 'nvr.lan', origin: 'https://nvr.lan' });
  assert.deepStrictEqual(w.relyingParty('localhost:3000', false), { rpId: 'localhost', origin: 'http://localhost:3000' });
  // IP addresses: browsers refuse them, the Android app does not.
  assert.deepStrictEqual(w.relyingParty('192.168.70.2', true), { rpId: '192.168.70.2', origin: 'https://192.168.70.2' });
  assert.throws(() => w.relyingParty('nvr.lan', false), /needs https/);
});

test('challenges: one use each, and they expire', async () => {
  const c = new w.Challenges(50);
  const a = c.make({ purpose: 'login' });
  assert.strictEqual(c.take(a).purpose, 'login');
  assert.strictEqual(c.take(a), null);
  const b = c.make({});
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(c.take(b), null);
});

module.exports = { authenticator };
