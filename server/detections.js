'use strict';
// Detections: one entry per episode (a person seen on a camera, until no
// person is seen for a minute; or one area activity, see automations.js), with the first snapshot of the episode and
// what the automations did. Kept in DATA_DIR/detections.json (newest 500) and
// DATA_DIR/snapshots/<id>.jpg.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./store');

const FILE = path.join(DATA_DIR, 'detections.json');
const SNAP_DIR = path.join(DATA_DIR, 'snapshots');
const MAX = 500;
const MAX_ACTIONS = 20;

let list = []; // newest first

function load() {
  try {
    const v = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(v)) list = v;
  } catch { list = []; }
}

function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

const snapFile = (id) => path.join(SNAP_DIR, `${id}.jpg`);

// A new episode. jpeg: Buffer or null. kind: 'person' or 'area' (with the
// activity, the object 'person' or 'vehicle' and the automation's name in rule);
// count: the most people (or vehicles) seen at once.
function add({ cameraId, camera, confidence, jpeg, kind = 'person', activity, object = 'person', rule, count = 1 }) {
  const id = crypto.randomBytes(6).toString('hex');
  let snapshot = false;
  if (jpeg && jpeg.length) {
    fs.mkdirSync(SNAP_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(snapFile(id), jpeg, { mode: 0o600 });
    snapshot = true;
  }
  const e = { id, t: new Date().toISOString(), last: new Date().toISOString(), cameraId, camera, kind, ...(kind === 'area' ? { activity } : {}), ...(rule ? { rule } : {}), object, count, confidence: Math.round(confidence * 100) / 100, snapshot, actions: [] };
  list.unshift(e);
  for (const old of list.splice(MAX)) if (old.snapshot) fs.rm(snapFile(old.id), { force: true }, () => {});
  save();
  return e;
}

function touch(id, confidence, count) {
  const e = list.find((x) => x.id === id);
  if (!e) return;
  e.last = new Date().toISOString();
  if (confidence > e.confidence) e.confidence = Math.round(confidence * 100) / 100;
  if (count > (e.count || 1)) e.count = count;
  save();
}

function addAction(id, text) {
  const e = list.find((x) => x.id === id);
  if (!e || e.actions.length >= MAX_ACTIONS) return;
  e.actions.push({ t: new Date().toISOString(), text });
  save();
}

function recent(limit = 100) { return list.slice(0, limit); }

function snapshot(id) {
  const e = list.find((x) => x.id === id);
  if (!e || !e.snapshot || !/^[0-9a-f]{12}$/.test(id)) return null;
  try { return fs.readFileSync(snapFile(id)); } catch { return null; }
}

function clear() {
  for (const e of list) if (e.snapshot) fs.rm(snapFile(e.id), { force: true }, () => {});
  list = [];
  save();
}

module.exports = { load, add, touch, addAction, recent, snapshot, clear };
