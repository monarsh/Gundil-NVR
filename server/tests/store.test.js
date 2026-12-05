'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = path.join(os.tmpdir(), `gundil-store-test-${process.pid}`);
const { withDefaults } = require('../store');

test('detection defaults: off, CPU, sub-stream, standard model', () => {
  const d = withDefaults({}).detection;
  assert.deepStrictEqual(d, { enabled: false, processor: 'cpu', fps: 2, stream: 'sub', model: 'standard' });
});

test('stored detection settings without stream or model get the defaults', () => {
  const d = withDefaults({ detection: { enabled: true, processor: 'gpu', fps: 4 } }).detection;
  assert.strictEqual(d.stream, 'sub');
  assert.strictEqual(d.model, 'standard');
  assert.strictEqual(d.processor, 'gpu');
});

test('stored main stream and large model are kept', () => {
  const d = withDefaults({ detection: { stream: 'main', model: 'large' } }).detection;
  assert.strictEqual(d.stream, 'main');
  assert.strictEqual(d.model, 'large');
});
