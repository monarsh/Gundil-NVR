'use strict';
// Tiny JSON-file store. The data set is small (users, sites, <=64 cameras per site),
// so the whole thing lives in memory and is written atomically on every change.
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');

const DEFAULT_SETTINGS = {
  appName: 'NVR',
  defaultLayout: '2x2',
  rotateSeconds: 0,      // auto-advance pages on the live wall, 0 = off
  rtspTransport: 'tcp',  // tcp | udp | automatic
  onDemand: true,        // only pull a camera while someone is watching it
  sessionHours: 12,
  idleMinutes: 30,       // sign out after this long without mouse/keyboard input, 0 = never
};

const db = { users: [], groups: [], cameras: [], sessions: [], recorders: [], settings: { ...DEFAULT_SETTINGS }, meta: {} };

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(FILE)) return;
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  for (const k of ['users', 'groups', 'cameras', 'sessions', 'recorders']) if (Array.isArray(raw[k])) db[k] = raw[k];
  db.settings = { ...DEFAULT_SETTINGS, ...(raw.settings || {}) };
  db.meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
}

function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

module.exports = { db, load, save, DEFAULT_SETTINGS, DATA_DIR };
