'use strict';
// Automatic recorder updates. The portal ships a recorder program
// (recorder-package.js). Every 10 minutes this checks each recorder and, when
// it runs another build, pushes the portal's build (the same as the admin's
// Update button). A recorder rolls back a build that crashes; that build is
// then not pushed again to it (until the portal ships another one).
// Settings: db.settings.autoUpdateRecorders (default on).

const EVERY_MS = 10 * 60 * 1000;
const AFTER_ERROR_MS = 60 * 60 * 1000;      // offline or refused: try again in an hour
const AFTER_PROBLEM_MS = 6 * 3600 * 1000;   // cannot be updated from the portal (old version, key)

function makeAutoUpdate({ recordersList, enabled, pkg, info, push, log, now = Date.now, everyMs = EVERY_MS }) {
  const state = new Map();    // recorder id -> { next, build, result, at }
  let timer = null;
  let running = false;

  function note(r, s, result, waitMs) {
    s.result = result;
    s.at = new Date(now()).toISOString();
    s.next = now() + waitMs;
    state.set(r.id, s);
  }

  async function one(r, p) {
    const s = state.get(r.id) || {};
    if (s.build !== p.build) { s.build = p.build; s.next = 0; }   // a new portal build: look again at once
    if (s.next && s.next > now()) return;
    let i;
    try { i = await info(r); } catch (e) { return note(r, s, `offline: ${e.message}`, AFTER_ERROR_MS); }
    if (i.build === p.build) return note(r, s, 'up to date', everyMs);
    if (!i.build || !i.can_update || !i.self_update) return note(r, s, 'cannot be updated from the portal', AFTER_PROBLEM_MS);
    const up = i.update || {};
    if (['failed', 'rolled_back'].includes(up.state) && up.build === p.build) {
      // Tried and rolled back: wait for the next portal build.
      return note(r, s, `this build failed on the recorder: ${up.error || up.state}`, Infinity);
    }
    try {
      const out = await push(r, p);
      log(r, `${r.name}: version ${p.version} (build ${p.build}), automatic`, true);
      note(r, s, out && out.restarting ? 'updating' : 'sent', everyMs);
    } catch (e) {
      log(r, `${r.name}: ${e.message}`.slice(0, 300), false);
      note(r, s, `update failed: ${e.message}`, AFTER_ERROR_MS);
    }
  }

  async function tick() {
    if (running || !enabled()) return;
    const p = pkg();
    if (!p || p.error || !p.build) return;
    running = true;
    try {
      for (const r of recordersList()) await one(r, p);   // one at a time: sites share links
    } finally { running = false; }
  }

  return {
    tick,
    start(firstMs = 60 * 1000) {
      if (timer) return;
      setTimeout(() => { tick().catch(() => {}); }, firstMs).unref();
      timer = setInterval(() => { tick().catch(() => {}); }, everyMs);
      timer.unref();
    },
    state: (id) => state.get(id) || null,
    forget: (id) => state.delete(id),
  };
}

module.exports = { makeAutoUpdate };
