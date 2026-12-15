'use strict';
// A recorder records the cameras of its portal site: name and RTSP address
// (main stream) come from the portal's Cameras page. This keeps each
// recorder's camera list in step with the portal. Needs a recorder key with
// "Allow managing cameras".
//
// Each recorder keeps r.cameraMap: portal camera id -> recorder camera id.
// A recorder camera with the same name as a portal camera is taken over the
// first time (so existing setups are not duplicated). Cameras added on the
// recorder itself, under other names, are left alone.

module.exports = function makeSync({ db, store, recorders, hasSite, onChange }) {
  const state = new Map();     // recorder id -> last result
  const timers = new Map();    // recorder id -> pending debounce
  const running = new Map();   // recorder id -> promise of the sync in progress

  // The sub-stream when chosen and the camera has one; else the main stream.
  const recordUrl = (c) => (c.recordStream === 'sub' && c.subUrl ? c.subUrl : c.url);
  const transport = () => (db.settings.rtspTransport === 'udp' ? 'udp' : 'tcp');
  const wanted = (r) => db.cameras
    .filter((c) => c.groupId === r.groupId && c.record !== false)
    .sort((a, b) => a.order - b.order);

  async function run(r) {
    const result = { at: Date.now(), ok: false, added: 0, updated: 0, removed: 0, errors: [], error: '' };
    try {
      if (!hasSite(r)) throw new Error('The recorder has no site: choose its site (Edit) to take that site\'s cameras.');
      const info = await recorders.getJson(r, '/api/info');
      if (!info.can_cameras) {
        throw new Error(info.build
          ? 'Its access key may not manage cameras: on the recorder, open Portal access and tick "Can manage cameras" for this key.'
          : 'It runs a version that cannot take cameras from the portal: update it first (Update on its row).');
      }
      const recCams = await recorders.callJson(r, 'GET', '/api/cameras');
      const map = { ...(r.cameraMap || {}) };
      const byId = new Map(recCams.map((c) => [c.id, c]));
      // Forget mappings to cameras that are gone from the recorder.
      for (const [pid, rid] of Object.entries(map)) if (!byId.has(rid)) delete map[pid];
      const mappedRec = () => new Set(Object.values(map));
      const want = wanted(r);
      const wantIds = new Set(want.map((c) => c.id));
      // 1. Cameras no longer recorded (removed, moved to another site, or
      //    "record" turned off): remove them from the recorder. Their
      //    recordings stay until the storage rules delete them.
      for (const [pid, rid] of Object.entries(map)) {
        if (wantIds.has(pid)) continue;
        try {
          await recorders.callJson(r, 'DELETE', `/api/cameras/${rid}`);
          result.removed++;
        } catch (e) { result.errors.push(`remove: ${e.message}`); }
        delete map[pid];
      }
      // 2. Add or update the site's cameras.
      for (const cam of want) {
        const body = { name: cam.name.slice(0, 60), url: recordUrl(cam), transport: transport(), enabled: cam.enabled !== false };
        let rc = map[cam.id] ? byId.get(map[cam.id]) : null;
        if (!rc) {
          const taken = mappedRec();
          rc = recCams.find((c) => !taken.has(c.id) && c.name.trim().toLowerCase() === body.name.trim().toLowerCase()) || null;
        }
        try {
          if (rc) {
            map[cam.id] = rc.id;
            if (rc.name !== body.name || rc.url !== body.url || (rc.transport || 'tcp') !== body.transport || rc.enabled !== body.enabled) {
              await recorders.callJson(r, 'PUT', `/api/cameras/${rc.id}`, body);
              result.updated++;
            }
          } else {
            const out = await recorders.callJson(r, 'POST', '/api/cameras', body);
            map[cam.id] = out.id;
            result.added++;
          }
        } catch (e) { result.errors.push(`${cam.name}: ${e.message}`); }
      }
      if (JSON.stringify(map) !== JSON.stringify(r.cameraMap || {})) {
        r.cameraMap = map;
        store.save();
      }
      result.ok = result.errors.length === 0;
      if (!result.ok) result.error = result.errors.join('; ');
    } catch (e) {
      result.error = e.message;
    }
    result.at = Date.now();
    state.set(r.id, result);
    return result;
  }

  // One sync at a time per recorder; a request during a sync runs after it.
  function syncNow(r) {
    const prev = running.get(r.id) || Promise.resolve();
    const p = prev.catch(() => {}).then(() => run(r));
    running.set(r.id, p);
    p.finally(() => { if (running.get(r.id) === p) running.delete(r.id); }).catch(() => {});
    return p;
  }

  // After portal changes: sync the recorders of these sites (all when
  // groupIds is null) a moment later, so several edits go together.
  function schedule(groupIds, why) {
    const ids = groupIds ? new Set(groupIds.filter(Boolean)) : null;
    for (const r of db.recorders) {
      if (ids && !ids.has(r.groupId)) continue;
      clearTimeout(timers.get(r.id));
      timers.set(r.id, setTimeout(async () => {
        timers.delete(r.id);
        const rec = db.recorders.find((x) => x.id === r.id);
        if (!rec) return;
        const prevError = (state.get(rec.id) || {}).error || '';
        const res = await syncNow(rec);
        // Changes are logged; an error only when it is new (not every 15 minutes).
        if (onChange && (res.added || res.updated || res.removed || (res.error && res.error !== prevError))) onChange(rec, res, why);
      }, 1500));
    }
  }

  return { syncNow, schedule, state: (id) => state.get(id) || null, wanted };
};
