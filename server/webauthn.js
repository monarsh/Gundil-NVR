'use strict';
// Passkeys (WebAuthn): sign in with the fingerprint, face or PIN of the
// device. The device keeps the private key; the portal keeps the public key
// and checks a signature over a one-time challenge. No attestation: the
// portal trusts the signed-in account that adds the passkey, not the maker.
const crypto = require('crypto');

class WebAuthnError extends Error {}
const fail = (msg) => { throw new WebAuthnError(msg); };
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (d) => crypto.createHash('sha256').update(d).digest();

// Minimal CBOR decoder (RFC 8949): what attestation objects and COSE keys use.
function decodeCbor(buf, pos = 0) {
  function item() {
    if (pos >= buf.length) fail('Bad passkey data');
    const first = buf[pos++];
    const major = first >> 5;
    let n = first & 31;
    if (n === 24) n = buf[pos++];
    else if (n === 25) { n = buf.readUInt16BE(pos); pos += 2; }
    else if (n === 26) { n = buf.readUInt32BE(pos); pos += 4; }
    else if (n === 27) { n = Number(buf.readBigUInt64BE(pos)); pos += 8; }
    else if (n > 27) fail('Bad passkey data');
    switch (major) {
      case 0: return n;
      case 1: return -1 - n;
      case 2: case 3: {
        if (pos + n > buf.length) fail('Bad passkey data');
        const s = buf.subarray(pos, pos + n); pos += n;
        return major === 2 ? Buffer.from(s) : s.toString('utf8');
      }
      case 4: { const a = []; for (let i = 0; i < n; i++) a.push(item()); return a; }
      case 5: { const m = new Map(); for (let i = 0; i < n; i++) { const k = item(); m.set(k, item()); } return m; }
      case 7: return n === 20 ? false : n === 21 ? true : null;
      default: return fail('Bad passkey data');
    }
  }
  const value = item();
  return { value, end: pos };
}

// Authenticator data: rpIdHash, flags, counter, and (when adding) the key.
const UP = 0x01, UV = 0x04, AT = 0x40;
function parseAuthData(data) {
  if (data.length < 37) fail('Bad passkey data');
  const out = { rpIdHash: data.subarray(0, 32), flags: data[32], counter: data.readUInt32BE(33) };
  if (out.flags & AT) {
    if (data.length < 55) fail('Bad passkey data');
    const len = data.readUInt16BE(53);
    out.credId = data.subarray(55, 55 + len);
    const { value } = decodeCbor(data, 55 + len);
    out.cose = value;
  }
  return out;
}

// COSE key → public key (DER) and algorithm. ES256, EdDSA and RS256.
function coseToKey(cose) {
  if (!(cose instanceof Map)) fail('Bad passkey key');
  const kty = cose.get(1), alg = cose.get(3);
  let jwk;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) jwk = { kty: 'EC', crv: 'P-256', x: b64u(cose.get(-2)), y: b64u(cose.get(-3)) };
  else if (kty === 1 && alg === -8 && cose.get(-1) === 6) jwk = { kty: 'OKP', crv: 'Ed25519', x: b64u(cose.get(-2)) };
  else if (kty === 3 && alg === -257) jwk = { kty: 'RSA', n: b64u(cose.get(-1)), e: b64u(cose.get(-2)) };
  else fail('This passkey uses a key type the portal does not know');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  return { publicKey: key.export({ type: 'spki', format: 'der' }).toString('base64'), alg };
}

function checkClientData(clientDataJSON, type, challenge, origin) {
  let c;
  try { c = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')); } catch { fail('Bad passkey data'); }
  if (c.type !== type) fail('Bad passkey data');
  if (c.challenge !== challenge) fail('The passkey request expired. Try again.');
  if (c.origin !== origin) fail(`The passkey answer came from ${c.origin}, not ${origin}`);
}
function checkFlags(auth, rpId) {
  if (!auth.rpIdHash.equals(sha256(rpId))) fail('This passkey is for another address');
  if (!(auth.flags & UP)) fail('The device did not confirm the user');
  if (!(auth.flags & UV)) fail('The device did not check the fingerprint, face or PIN');
}

// Adding a passkey. Input is the browser's answer (base64url fields).
function verifyRegistration({ clientDataJSON, attestationObject }, { challenge, origin, rpId }) {
  checkClientData(clientDataJSON, 'webauthn.create', challenge, origin);
  const att = decodeCbor(Buffer.from(String(attestationObject || ''), 'base64url')).value;
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) fail('Bad passkey data');
  const auth = parseAuthData(att.get('authData'));
  checkFlags(auth, rpId);
  if (!auth.credId || !auth.credId.length || auth.credId.length > 1023) fail('Bad passkey data');
  return { id: b64u(auth.credId), ...coseToKey(auth.cose), counter: auth.counter };
}

// Signing in. `passkey` is the stored { publicKey, alg, counter }.
function verifyAssertion({ clientDataJSON, authenticatorData, signature }, { challenge, origin, rpId }, passkey) {
  checkClientData(clientDataJSON, 'webauthn.get', challenge, origin);
  const data = Buffer.from(String(authenticatorData || ''), 'base64url');
  const auth = parseAuthData(data);
  checkFlags(auth, rpId);
  const signed = Buffer.concat([data, sha256(Buffer.from(String(clientDataJSON), 'base64url'))]);
  const key = crypto.createPublicKey({ key: Buffer.from(passkey.publicKey, 'base64'), format: 'der', type: 'spki' });
  const sig = Buffer.from(String(signature || ''), 'base64url');
  const ok = passkey.alg === -8 ? crypto.verify(null, signed, key, sig)
    : passkey.alg === -7 ? crypto.verify('sha256', signed, { key, dsaEncoding: 'der' }, sig)
      : crypto.verify('sha256', signed, key, sig);
  if (!ok) fail('The passkey signature is wrong');
  // A counter that goes back means a copied key. Synced passkeys always send 0.
  if (auth.counter && passkey.counter && auth.counter <= passkey.counter) fail('This passkey looks copied: remove it and add it again');
  return { counter: auth.counter };
}

// The address the browser used: the passkey's "relying party". Browsers allow
// passkeys on https:// names (and http://localhost), never on IP addresses.
function relyingParty(host, secure) {
  const h = String(host || '').toLowerCase();
  const rpId = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.replace(/:\d+$/, '');
  if (!rpId) fail('No address in the request');
  if (/^[\d.]+$/.test(rpId) || rpId.includes(':')) {
    fail('Fingerprint sign-in needs a name for this portal, not an IP address. Open it by its name (for example https://nvr.lan).');
  }
  if (!secure && rpId !== 'localhost') fail('Fingerprint sign-in needs https://');
  return { rpId, origin: `${secure ? 'https' : 'http'}://${h}` };
}

// One-time challenges, 2 minutes each.
class Challenges {
  constructor(ms = 120e3, max = 2000) { this.ms = ms; this.max = max; this.map = new Map(); }
  make(data) {
    const now = Date.now();
    for (const [k, v] of this.map) if (v.exp < now || this.map.size >= this.max) this.map.delete(k); else break;
    const challenge = b64u(crypto.randomBytes(32));
    this.map.set(challenge, { ...data, exp: now + this.ms });
    return challenge;
  }
  take(challenge) {
    const v = this.map.get(challenge);
    this.map.delete(challenge);
    return v && v.exp >= Date.now() ? v : null;
  }
}
// The challenge out of clientDataJSON, to look it up.
function challengeOf(clientDataJSON) {
  try { return String(JSON.parse(Buffer.from(String(clientDataJSON || ''), 'base64url').toString('utf8')).challenge || ''); } catch { return ''; }
}

module.exports = { WebAuthnError, decodeCbor, parseAuthData, verifyRegistration, verifyAssertion, relyingParty, Challenges, challengeOf };
