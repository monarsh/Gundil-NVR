'use strict';
// Every setting that docker compose or the deploy scripts read from .env must be
// in .env.example (the deploy copies new ones into the server's .env) and in
// the README's Configuration table.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const used = new Set();
for (const f of fs.readdirSync(ROOT).filter((n) => /^docker-compose.*\.yml$/.test(n))) {
  for (const m of read(f).matchAll(/\$\{([A-Z_]+)/g)) used.add(m[1]);
}
for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter((n) => n.endsWith('.sh'))) {
  for (const m of read(`scripts/${f}`).matchAll(/(?:env_value|set_env) ([A-Z][A-Z_]+)/g)) if (m[1] !== 'KEY') used.add(m[1]);
}
const example = new Set([...read('.env.example').matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]));

test('every setting read from .env is in .env.example', () => {
  assert.deepStrictEqual([...used].filter((v) => !example.has(v)), []);
});

test('every setting in .env.example is in the README Configuration table', () => {
  const rows = read('README.md').split('\n').filter((l) => l.startsWith('| `'));
  assert.deepStrictEqual([...example].filter((v) => !rows.some((l) => l.includes(`\`${v}\``))), []);
});
