'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const { checkPng, image, publicInfo } = require('../branding');

// A real PNG of w×h pixels (one color), as a data URL.
function png(w, hgt) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * hgt, 0x80);
  const buf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + buf.toString('base64');
}

test('logo: PNG up to 1024×256 is kept', () => {
  assert.deepStrictEqual([checkPng('logo', png(800, 200)).w, checkPng('logo', png(800, 200)).h], [800, 200]);
  assert.throws(() => checkPng('logo', png(1100, 200)), /at most 1024×256/);
  assert.throws(() => checkPng('logo', png(400, 300)), /at most 1024×256/);
});

test('icons must have their exact square size', () => {
  checkPng('icon', png(256, 256));
  checkPng('touch', png(180, 180));
  assert.throws(() => checkPng('icon', png(128, 128)), /256×256/);
  assert.throws(() => checkPng('touch', png(256, 256)), /180×180/);
});

test('anything that is not a PNG is refused', () => {
  assert.throws(() => checkPng('logo', 'data:image/svg+xml;base64,PHN2Zz4='), /must be a PNG/);
  assert.throws(() => checkPng('logo', 'data:image/png;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64')), /not a valid PNG/);
  assert.throws(() => checkPng('logo', 'https://example.com/logo.png'), /must be a PNG/);
  assert.throws(() => checkPng('logo', null), /must be a PNG/);
});

test('served image: custom PNG, else the Gundil image', () => {
  const custom = { logo: checkPng('logo', png(100, 40)).buf.toString('base64'), updatedAt: 5 };
  const a = image(custom, 'logo');
  assert.strictEqual(a.type, 'image/png');
  assert.strictEqual(a.etag, '"logo-5"');
  const d = image(custom, 'icon');
  assert.strictEqual(d.type, 'image/svg+xml');
  assert.match(d.body.toString(), /<svg/);
  assert.strictEqual(image({}, 'touch').type, 'image/png');
  assert.deepStrictEqual(publicInfo(custom), { custom: true, customIcon: false, showName: true, v: 5 });
  assert.deepStrictEqual(publicInfo(undefined), { custom: false, customIcon: false, showName: true, v: 0 });
});
