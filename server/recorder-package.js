'use strict';
// The Gundil Recorder program this portal ships (recorder/sprec and
// recorder/bin), packed as .tar.gz for portal-pushed updates. The build id is
// the same hash the recorder computes over its own files (sprec/update.py
// build_id), so the portal can tell which recorders run another version.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = process.env.RECORDER_SRC || path.join(__dirname, '..', 'recorder');
const PARTS = ['sprec', 'bin'];

const skip = (name) => name === '__pycache__' || name.endsWith('.pyc') || name.endsWith('.pyo') || name.startsWith('.');

function programFiles() {
  const out = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const r = `${rel}/${ent.name}`;
      if (ent.isDirectory()) walk(full, r);
      else if (ent.isFile()) out.push({ rel: r, full });
    }
  };
  for (const p of PARTS) walk(path.join(ROOT, p), p);
  out.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  return out;
}

// CRLF -> LF, as the recorder does, so a checkout made on Windows hashes the same.
const normalise = (buf) => Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');

function tarHeader(name, size, mode, type) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, 'utf8');
  b.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  b.write('0000000\0', 108, 8, 'ascii');
  b.write('0000000\0', 116, 8, 'ascii');
  b.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  b.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  b.fill(' ', 148, 156);
  b.write(type, 156, 1, 'ascii');
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const x of b) sum += x;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return b;
}

let cached = null;

// { version, build, tgz } or { error } when the recorder files are missing.
function get() {
  if (cached) return cached;
  try {
    const files = programFiles();
    if (!files.some((f) => f.rel === 'sprec/__init__.py')) throw new Error('recorder/sprec not found');
    const hash = crypto.createHash('sha256');
    const blocks = [];
    for (const f of files) {
      if (Buffer.byteLength(f.rel) > 99) throw new Error(`path too long: ${f.rel}`);
      const data = normalise(fs.readFileSync(f.full));
      hash.update(Buffer.concat([Buffer.from(f.rel), Buffer.from([0]), data, Buffer.from([0])]));
      blocks.push(tarHeader(f.rel, data.length, f.rel.startsWith('bin/') ? 0o755 : 0o644, '0'), data);
      if (data.length % 512) blocks.push(Buffer.alloc(512 - (data.length % 512)));
    }
    blocks.push(Buffer.alloc(1024));
    const init = fs.readFileSync(path.join(ROOT, 'sprec', '__init__.py'), 'utf8');
    const m = init.match(/__version__\s*=\s*["']([^"']+)["']/);
    cached = { version: m ? m[1] : '?', build: hash.digest('hex').slice(0, 12), tgz: zlib.gzipSync(Buffer.concat(blocks), { level: 9 }) };
  } catch (e) {
    cached = { error: `The recorder program is not included with this portal (${e.message}). Deploy the portal with scripts/deploy.sh.` };
  }
  return cached;
}

module.exports = { get };
