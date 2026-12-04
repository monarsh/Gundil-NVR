'use strict';
// Activity log: who did what, and when. One JSON object per line in
// data/activity.log, with the newest MAX entries also held in memory.
// Passwords and RTSP URLs are never written here.
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'activity.log');
const MAX = 5000;

let entries = [];
let sinceTrim = 0;

function write() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  sinceTrim = 0;
}

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(FILE)) return;
  const all = [];
  for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line); delete e.ip; all.push(e); } catch { /* skip a damaged line */ }
  }
  entries = all.slice(-MAX);
  if (all.length > MAX) write();
}

function add(entry) {
  entries.push({ t: Date.now(), ...entry });
  if (entries.length > MAX) entries = entries.slice(-MAX);
  try {
    // Rewrite the file now and then so it never grows far past MAX lines.
    if (++sinceTrim >= 1000) write();
    else fs.appendFileSync(FILE, JSON.stringify(entries[entries.length - 1]) + '\n', { mode: 0o600 });
  } catch (e) { console.error('activity log:', e.message); }
}

// Newest first.
function list({ user, limit = 100, offset = 0 } = {}) {
  const rows = (user ? entries.filter((e) => e.user === user) : entries).slice().reverse();
  return { total: rows.length, entries: rows.slice(offset, offset + limit) };
}
function clear() {
  entries = [];
  write();
}
// Restore from a backup: replaces all entries.
function replace(list) {
  entries = (Array.isArray(list) ? list : []).filter((e) => e && typeof e === 'object').slice(-MAX);
  write();
}
const all = () => entries.slice();
const users = () => [...new Set(entries.map((e) => e.user).filter(Boolean))].sort();

module.exports = { load, add, list, users, clear, replace, all };
