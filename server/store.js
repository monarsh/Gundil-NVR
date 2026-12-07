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
  rememberDays: 30,      // "Remember this device": sign in again without the password for this long after the last use, 0 = off
  autoUpdateRecorders: true,  // push the portal's recorder program to recorders by itself
};

// Person detection (owner's defaults): off, and AI on the CPU, not the GPU.
const DEFAULT_DETECTION = { enabled: false, processor: 'cpu', fps: 2, stream: 'sub', model: 'standard' };

const db = {
  users: [], groups: [], cameras: [], sessions: [], recorders: [], settings: { ...DEFAULT_SETTINGS }, meta: {},
  // Admin-only data, never sent to other users (db.settings goes to everyone).
  integrations: { tuya: {} }, branding: {}, detection: { ...DEFAULT_DETECTION }, automations: [],
};

// Fills in what a file or backup made before these features lacks.
function withDefaults(raw) {
  const tuya = raw.integrations && raw.integrations.tuya && typeof raw.integrations.tuya === 'object' ? raw.integrations.tuya : {};
  return {
    integrations: { tuya },
    // Custom logo and icons (PNG, base64); empty = the Gundil images.
    branding: raw.branding && typeof raw.branding === 'object' ? raw.branding : {},
    detection: { ...DEFAULT_DETECTION, ...(raw.detection && typeof raw.detection === 'object' ? raw.detection : {}) },
    // An automation without a valid switch-off time gets the default (300 s); 0 = never.
    automations: (Array.isArray(raw.automations) ? raw.automations : []).filter((a) => a && typeof a === 'object')
      .map((a) => (Number.isInteger(a.offAfterSec) && (a.offAfterSec === 0 || (a.offAfterSec >= 10 && a.offAfterSec <= 14400)) ? a : { ...a, offAfterSec: 300 })),
  };
}

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(FILE)) return;
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  for (const k of ['users', 'groups', 'cameras', 'sessions', 'recorders']) if (Array.isArray(raw[k])) db[k] = raw[k];
  db.settings = { ...DEFAULT_SETTINGS, ...(raw.settings || {}) };
  db.meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  Object.assign(db, withDefaults(raw));
}

function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

module.exports = { db, load, save, withDefaults, DEFAULT_SETTINGS, DEFAULT_DETECTION, DATA_DIR };
