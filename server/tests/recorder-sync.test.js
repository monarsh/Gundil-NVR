'use strict';
const test = require('node:test');
const assert = require('node:assert');
const makeSync = require('../recorder-sync');

// A fake recorder: keeps its camera list in memory.
function fakeRecorders() {
  const cams = [];
  let n = 0;
  return {
    cams,
    async getJson() { return { can_cameras: true, build: 'x' }; },
    async callJson(r, method, path, body) {
      if (method === 'GET') return cams.map((c) => ({ ...c }));
      if (method === 'POST') { const c = { id: 'r' + ++n, ...body }; cams.push(c); return c; }
      if (method === 'PUT') { Object.assign(cams.find((c) => path.endsWith('/' + c.id)), body); return {}; }
      if (method === 'DELETE') { cams.splice(cams.findIndex((c) => path.endsWith('/' + c.id)), 1); return {}; }
      throw new Error('unexpected ' + method);
    },
  };
}

test('the recorder records the stream chosen for the camera', async () => {
  const cam = { id: 'a1', groupId: 'g', name: 'Gate', order: 1, enabled: true, url: 'rtsp://cam/main', subUrl: 'rtsp://cam/sub' };
  const db = { settings: {}, cameras: [cam], recorders: [{ id: 'r', groupId: 'g' }] };
  const recorders = fakeRecorders();
  const sync = makeSync({ db, store: { save() {} }, recorders, hasSite: () => true, onChange() {} });
  const r = db.recorders[0];
  assert.ok((await sync.syncNow(r)).ok);
  assert.strictEqual(recorders.cams[0].url, 'rtsp://cam/main');
  cam.recordStream = 'sub';
  const out = await sync.syncNow(r);
  assert.strictEqual(out.updated, 1);
  assert.strictEqual(recorders.cams[0].url, 'rtsp://cam/sub');
  // No sub-stream URL: the main stream.
  cam.subUrl = '';
  await sync.syncNow(r);
  assert.strictEqual(recorders.cams[0].url, 'rtsp://cam/main');
});
