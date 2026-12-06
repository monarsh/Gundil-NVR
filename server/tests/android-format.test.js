'use strict';
// The Android app's passkey answers (android/.../WebAuthnFormat.java), made on
// this computer with a normal key, pass the portal's checks. Needs javac.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const w = require('../webauthn');

const ROOT = path.join(__dirname, '..', '..', 'android');
let javac = true;
try { execFileSync('javac', ['-version'], { stdio: 'ignore' }); } catch { javac = false; }

test('android app: passkey answers pass the portal checks (also on an IP address)', { skip: !javac && 'no javac' }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gundil-apk-'));
  try {
    execFileSync('javac', ['-d', out,
      path.join(ROOT, 'app/src/main/java/com/gundil/nvr/WebAuthnFormat.java'),
      path.join(ROOT, 'test/FormatCheck.java')], { stdio: 'pipe' });
    const rp = { rpId: '192.168.70.2', origin: 'https://192.168.70.2' };
    const r = JSON.parse(execFileSync('java', ['-cp', out, 'com.gundil.nvr.FormatCheck', rp.rpId, rp.origin, 'add-1', 'sign-2'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const key = w.verifyRegistration(r.add, { challenge: 'add-1', ...rp });
    assert.strictEqual(key.id, r.signIn.id);
    assert.strictEqual(key.alg, -7);
    assert.deepStrictEqual(w.verifyAssertion(r.signIn, { challenge: 'sign-2', ...rp }, key), { counter: 0 });
    assert.throws(() => w.verifyAssertion(r.signIn, { challenge: 'other', ...rp }, key), /expired/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
