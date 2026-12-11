'use strict';
// scripts/self-update.sh against a local git repository in place of GitHub:
// installs a newer portal-v* release, rolls back one whose deploy fails, and
// does not try the failed version again. remote-deploy.sh is a stub here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'self-update.sh');
const has = (cmd) => { try { execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('git') && has('flock')) && 'needs git and flock';

function sh(cwd, script) { return execFileSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: cwd } }); }
const pkg = (v) => JSON.stringify({ name: 'gundil-nvr', version: v }, null, 2) + '\n';
const deployStub = (ok) => `#!/usr/bin/env bash\necho "deploy $(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' package.json)" >> ../deployed.txt\n${ok ? 'exit 0' : 'echo broken >&2; exit 1'}\n`;

function release(repo, work, version, ok) {
  fs.writeFileSync(path.join(work, 'package.json'), pkg(version));
  fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(work, 'scripts', 'remote-deploy.sh'), deployStub(ok));
  fs.copyFileSync(SCRIPT, path.join(work, 'scripts', 'self-update.sh'));
  fs.writeFileSync(path.join(work, `file-${version}.txt`), version);
  sh(work, `git add -A && git -c user.name=t -c user.email=t@t commit -qm v${version} && git tag portal-v${version} && git push -q '${repo}' HEAD:refs/heads/main 'refs/tags/portal-v${version}'`);
}

test('self update: installs a newer release, rolls back a broken one', { skip }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gundil-update-'));
  try {
    const repo = path.join(tmp, 'repo.git');
    const work = path.join(tmp, 'work');
    const srv = path.join(tmp, 'server');
    sh(tmp, `git init -q --bare repo.git && git init -q work && mkdir -p server/scripts`);
    // The server runs 1.0.0.
    fs.writeFileSync(path.join(srv, 'package.json'), pkg('1.0.0'));
    fs.writeFileSync(path.join(srv, 'scripts', 'remote-deploy.sh'), deployStub(true));
    fs.copyFileSync(SCRIPT, path.join(srv, 'scripts', 'self-update.sh'));
    fs.writeFileSync(path.join(srv, '.env'), `UPDATE_REPO=${repo}\nSECRET=keep\n`);
    const run = (args = '') => { try { sh(srv, `bash scripts/self-update.sh ${args}`); } catch { /* exit 1 on failure */ } return JSON.parse(fs.readFileSync(path.join(srv, '.update', 'status.json'), 'utf8')); };

    // No release yet.
    release(repo, work, '0.9.0', true);
    assert.strictEqual(run().state, 'ok');

    // A newer release: --check only reports it; a run installs it.
    release(repo, work, '1.1.0', true);
    const check = run('--check');
    assert.deepStrictEqual([check.state, check.latest, check.current], ['available', '1.1.0', '1.0.0']);
    const st = run();
    assert.deepStrictEqual([st.state, st.current], ['ok', '1.1.0']);
    assert.match(st.message, /Updated from 1.0.0 to 1.1.0/);
    assert.ok(fs.existsSync(path.join(srv, 'file-1.1.0.txt')));
    assert.match(fs.readFileSync(path.join(srv, '.env'), 'utf8'), /SECRET=keep/, '.env is kept');

    // A release whose deploy fails: back on 1.1.0, and not tried again.
    release(repo, work, '1.2.0', false);
    const bad = run();
    assert.deepStrictEqual([bad.state, bad.current, bad.latest], ['failed', '1.1.0', '1.2.0']);
    assert.match(bad.message, /did not start; back on 1.1.0/);
    assert.deepStrictEqual(fs.readFileSync(path.join(tmp, 'deployed.txt'), 'utf8').trim().split('\n'), ['deploy 1.1.0', 'deploy 1.2.0', 'deploy 1.1.0']);
    const again = run();
    assert.strictEqual(again.state, 'failed');
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'deployed.txt'), 'utf8').trim().split('\n').length, 3, 'no new attempt');

    // From cron: nothing within the hour; a click in Settings (request file)
    // checks at once and tries the failed version again.
    const before = fs.readFileSync(path.join(srv, '.update', 'status.json'), 'utf8');
    run('--cron');
    assert.strictEqual(fs.readFileSync(path.join(srv, '.update', 'status.json'), 'utf8'), before, 'no check within the hour');
    fs.mkdirSync(path.join(srv, '.update', 'request'), { recursive: true });
    fs.writeFileSync(path.join(srv, '.update', 'request', 'now'), 'admin 2026-12-06T05:00:00Z');
    const asked = run('--cron');
    assert.strictEqual(asked.state, 'failed', '1.2.0 is tried again and fails again');
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'deployed.txt'), 'utf8').trim().split('\n').length, 5);
    assert.ok(!fs.existsSync(path.join(srv, '.update', 'request', 'now')), 'the request is taken');

    // A newer fixed release goes in.
    release(repo, work, '1.2.1', true);
    assert.deepStrictEqual([run().state, run().current], ['ok', '1.2.1']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('self update: pre-releases only with UPDATE_CHANNEL=pre', { skip }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gundil-update-'));
  try {
    const repo = path.join(tmp, 'repo.git');
    const work = path.join(tmp, 'work');
    const srv = path.join(tmp, 'server');
    sh(tmp, `git init -q --bare repo.git && git init -q work && mkdir -p server/scripts`);
    fs.writeFileSync(path.join(srv, 'package.json'), pkg('1.0.0'));
    fs.writeFileSync(path.join(srv, 'scripts', 'remote-deploy.sh'), deployStub(true));
    fs.copyFileSync(SCRIPT, path.join(srv, 'scripts', 'self-update.sh'));
    const env = (channel) => fs.writeFileSync(path.join(srv, '.env'), `UPDATE_REPO=${repo}\n${channel ? `UPDATE_CHANNEL=${channel}\n` : ''}`);
    const run = () => { sh(srv, 'bash scripts/self-update.sh'); return JSON.parse(fs.readFileSync(path.join(srv, '.update', 'status.json'), 'utf8')); };

    // Production only (default): the pre-release is not installed.
    env('');
    release(repo, work, '1.1.0-rc.1', true);
    assert.deepStrictEqual([run().state, run().current], ['ok', '1.0.0']);

    // UPDATE_CHANNEL=pre: the newest pre-release, rc.10 after rc.2.
    env('pre');
    release(repo, work, '1.1.0-rc.10', true);
    release(repo, work, '1.1.0-rc.2', true);
    assert.strictEqual(run().current, '1.1.0-rc.10');

    // The production version comes after its pre-releases.
    release(repo, work, '1.1.0', true);
    assert.strictEqual(run().current, '1.1.0');

    // Production only again: a newer pre-release is not installed.
    env('');
    release(repo, work, '1.2.0-rc.1', true);
    assert.strictEqual(run().current, '1.1.0');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('self update: off without UPDATE_REPO', { skip }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gundil-update-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'));
    fs.copyFileSync(SCRIPT, path.join(tmp, 'scripts', 'self-update.sh'));
    fs.writeFileSync(path.join(tmp, 'package.json'), pkg('1.0.0'));
    fs.writeFileSync(path.join(tmp, '.env'), 'UPDATE_REPO=off\n');
    sh(tmp, 'bash scripts/self-update.sh');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmp, '.update', 'status.json'), 'utf8')).state, 'off');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
