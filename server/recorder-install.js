'use strict';
// Installing Gundil Recorder at a new site from the portal. Runs
// recorder/deploy.sh on this server, which signs in to the site machine over
// SSH with the password the admin typed. The password lives only in memory:
// it is handed to deploy.sh in an environment variable, is never written to
// disk or the database, and is forgotten when the job ends. deploy.sh creates
// a portal access key on the new recorder and prints it (PORTAL_KEY=...),
// which the caller then saves like a key pasted by hand.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RECORDER_DIR = process.env.RECORDER_SRC || path.join(__dirname, '..', 'recorder');
const MAX_LOG = 200 * 1024;
const TIMEOUT_MS = 30 * 60 * 1000;
const KEEP_MS = 60 * 60 * 1000;
const jobs = new Map();

// user@host, host: a name or IPv4 address. No leading "-" (ssh options).
const TARGET_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

function available() {
  if (!fs.existsSync(path.join(RECORDER_DIR, 'deploy.sh'))) return 'The recorder installer is not included with this portal. Deploy the portal with scripts/deploy.sh.';
  return '';
}

// Removes terminal colour codes and anything that could show the password.
function clean(text, secrets) {
  let out = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n');
  for (const s of secrets) if (s) out = out.split(s).join('********');
  return out;
}

// opts: { target, password, sshPort, port, recordingsDir, siteName, knownHosts, onDone(job, key) }
function start(opts) {
  const id = crypto.randomBytes(8).toString('hex');
  const args = [path.join(RECORDER_DIR, 'deploy.sh'), opts.target, '--password-env', '--create-portal-key',
    '--no-windows', '--known-hosts', opts.knownHosts];
  if (opts.sshPort) args.push('--ssh-port', String(opts.sshPort));
  if (opts.port) args.push('--port', String(opts.port));
  if (opts.recordingsDir) args.push('--recordings-dir', opts.recordingsDir);
  if (opts.siteName) args.push('--site-name', opts.siteName);
  // OpenWrt: static ffmpeg builds downloaded by the portal, kept for later
  // installs (the router itself needs no internet access).
  if (opts.ffmpegCache) args.push('--ffmpeg-cache', opts.ffmpegCache);
  const job = { id, target: opts.target, state: 'running', log: '', started: Date.now(), result: null, error: null };
  jobs.set(id, job);
  let password = opts.password;
  let raw = '';
  const child = spawn('bash', args, {
    cwd: RECORDER_DIR,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8', SPREC_SSH_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  opts.password = null;
  const add = (chunk) => {
    raw += chunk.toString('utf8');
    if (raw.length > MAX_LOG * 2) raw = raw.slice(-MAX_LOG * 2);
    // The key is shown to nobody: drop its line from the visible log.
    // Nor the recorder's first admin password: the portal opens the recorder
    // with its key and sets that password itself (Settings → Recorders).
    job.log = clean(raw, [password]).replace(/^PORTAL_KEY=.*$/gm, '')
      .replace(/^ *First sign-in.*\n?(?: *\(?you will be asked.*\n?| *You will be asked.*\n?)?/gim, '')
      .slice(-MAX_LOG);
  };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  const timer = setTimeout(() => { job.error = 'The installation took longer than 30 minutes and was stopped.'; child.kill('SIGTERM'); }, TIMEOUT_MS);
  child.on('error', (e) => { job.error = `Could not run the installer: ${e.message}`; });
  child.on('close', async (code) => {
    clearTimeout(timer);
    const m = raw.match(/^PORTAL_KEY=(sprk_[A-Za-z0-9_-]+)\s*$/m);
    password = null;
    raw = '';
    if (code !== 0 || !m) {
      job.state = 'failed';
      job.error = job.error || (code === 0 ? 'The recorder was installed, but no portal access key was created.' : 'The installation failed; see the output.');
    } else {
      try {
        job.result = await opts.onDone(job, m[1]);
        job.state = 'done';
      } catch (e) {
        job.state = 'failed';
        job.error = e.message;
      }
    }
    job.finished = Date.now();
    setTimeout(() => jobs.delete(id), KEEP_MS).unref();
  });
  return job;
}

const get = (id) => jobs.get(id) || null;
const running = (target) => [...jobs.values()].some((j) => j.state === 'running' && j.target.split('@')[1] === target.split('@')[1]);
const view = (j) => ({ id: j.id, target: j.target, state: j.state, log: j.log, error: j.error, result: j.result, started: j.started, finished: j.finished || null });

module.exports = { start, get, view, running, available, TARGET_RE };
