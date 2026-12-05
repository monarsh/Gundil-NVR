'use strict';
// The compose files must be valid YAML for Docker Compose. A broken file made
// the deploy's checks fail in a misleading way (2026-12-05: a "volumes:" list
// in the middle of an "environment:" map). No YAML library here: this checks
// the block structure - under each "key:" header, the children at one indent
// are all list items ("- ...") or all map keys ("name: ...").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const files = fs.readdirSync(ROOT).filter((n) => /^docker-compose.*\.yml$/.test(n));

function problems(text) {
  const lines = text.split('\n')
    .map((raw, i) => ({ raw, n: i + 1, indent: raw.search(/\S/), body: raw.trim() }))
    .filter((l) => l.body && !l.body.startsWith('#'));
  const out = [];
  if (lines.some((l) => /\t/.test(l.raw.slice(0, Math.max(l.indent, 0))))) out.push('tab in indentation');
  lines.forEach((head, i) => {
    if (!/^[\w.-]+:\s*(#.*)?$/.test(head.body.replace(/^- /, ''))) return; // only "key:" headers
    const kids = [];
    let childIndent = null;
    for (const l of lines.slice(i + 1)) {
      if (l.indent <= head.indent) break;
      if (childIndent === null) childIndent = l.indent;
      if (l.indent < childIndent) { out.push(`line ${l.n}: indentation goes back inside "${head.body}"`); break; }
      if (l.indent === childIndent) kids.push(l);
    }
    const kinds = new Set(kids.map((k) => (k.body.startsWith('- ') ? 'list' : 'map')));
    if (kinds.size > 1) out.push(`under "${head.body}" (line ${head.n}): list items and map keys mixed`);
    for (const k of kids) {
      if (!k.body.startsWith('- ') && !/^[\w.-]+:(\s|$)/.test(k.body)) out.push(`line ${k.n}: not "key: value"`);
    }
  });
  return out;
}

test('the checker finds the mistake that broke the deploy', () => {
  const broken = ['services:', '  app:', '    environment:', '      A: "1"', '    volumes:', '      - data:/data', '      B: "1"', ''].join('\n');
  assert.ok(problems(broken).some((p) => /mixed/.test(p)));
  assert.deepStrictEqual(problems(broken.replace('      B: "1"\n', '')), []);
});

for (const f of files) {
  test(`${f} has a valid block structure`, () => {
    assert.deepStrictEqual(problems(fs.readFileSync(path.join(ROOT, f), 'utf8')), []);
  });
}
