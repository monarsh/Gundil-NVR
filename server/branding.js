'use strict';
// Custom logo and icon. The browser turns the chosen image into PNG files;
// the portal checks them and keeps them in db.branding (so a backup has them).
const fs = require('fs');
const path = require('path');

const IMG = path.join(__dirname, '..', 'public', 'img');
// What each image must be: size limits in pixels and bytes.
const KINDS = {
  logo: { maxW: 1024, maxH: 256, maxBytes: 400 * 1024 },
  icon: { square: 256, maxBytes: 200 * 1024 },
  touch: { square: 180, maxBytes: 150 * 1024 },
};
// The Gundil images, used when there is no custom one.
const DEFAULTS = {
  logo: { file: 'gundil-logo.svg', type: 'image/svg+xml' },
  icon: { file: 'gundil-icon.svg', type: 'image/svg+xml' },
  touch: { file: 'gundil-touch-icon.png', type: 'image/png' },
};
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A PNG data URL → its bytes, or an Error with a message for the admin.
function checkPng(kind, dataUrl) {
  const k = KINDS[kind];
  const m = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) throw new Error(`The ${kind} must be a PNG image`);
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > k.maxBytes) throw new Error(`The ${kind} is too big (max ${Math.round(k.maxBytes / 1024)} KB)`);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG) || buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error(`The ${kind} is not a valid PNG image`);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  if (k.square ? w !== k.square || h !== k.square : !w || !h || w > k.maxW || h > k.maxH) {
    throw new Error(k.square ? `The ${kind} must be ${k.square}×${k.square} pixels` : `The logo must be at most ${k.maxW}×${k.maxH} pixels`);
  }
  return { buf, w, h };
}

// The image to send: { type, body, etag }.
function image(branding, kind) {
  const b = branding || {};
  if (b[kind]) {
    const body = Buffer.from(b[kind], 'base64');
    return { type: 'image/png', body, etag: `"${kind}-${b.updatedAt || 0}"` };
  }
  const d = DEFAULTS[kind];
  return { type: d.type, body: fs.readFileSync(path.join(IMG, d.file)), etag: `"${kind}-default"` };
}

// What every page may know (also before sign-in).
const publicInfo = (b) => ({
  custom: !!(b && b.logo),
  customIcon: !!(b && b.icon),
  showName: !b || b.showName !== false,
  v: (b && b.updatedAt) || 0,
});

module.exports = { checkPng, image, publicInfo, KINDS };
