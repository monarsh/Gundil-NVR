'use strict';
/* Gundil Recorder web front-end: plain JS, no build step. */

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

// replaceChildren() would print false/null as text; h() skips them, and so does this.
const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));

const state = { me: null };
const root = document.getElementById('root');
let timer = null;

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'X-Requested-With': 'sprec', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.me) { state.me = null; render(); }
  if (res.status === 403 && data.error === 'Password change required' && state.me) {
    state.me.user.must_change_password = true; render();
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, type = 'info', ms = 3500) {
  const el = h('div', { class: 'toast ' + type, role: type === 'err' ? 'alert' : 'status' }, msg);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

const bytes = (n) => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const STATE_CHIP = { recording: 'ok', connecting: 'warn', starting: 'warn', error: 'err', disabled: '', stopped: '' };
const stateChip = (s) => h('span', { class: 'chip ' + (STATE_CHIP[s] || '') }, s);

function formDialog(title, fields, values, onSubmit, submitLabel = 'Save') {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const inputs = {};
  const rows = fields.map((f) => {
    const v = values[f.name];
    let input;
    if (f.type === 'select') input = h('select', {}, f.options.map(([val, label]) => h('option', { value: val, selected: val === v }, label)));
    else if (f.type === 'checkbox') {
      input = h('input', { type: 'checkbox', checked: !!v });
      inputs[f.name] = input;
      return h('label', { class: 'check' }, input, h('span', {}, f.label));
    } else input = h('input', { type: f.type || 'text', value: v == null ? '' : v, required: !!f.required, autocomplete: f.type === 'password' ? 'new-password' : 'off', spellcheck: false, placeholder: f.placeholder || '' });
    inputs[f.name] = input;
    return h('label', { class: 'field' }, h('span', {}, f.label), input, f.hint && h('small', {}, f.hint));
  });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, submitLabel);
  const dlg = h('dialog', {}, h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const out = {};
      for (const f of fields) out[f.name] = f.type === 'checkbox' ? inputs[f.name].checked : inputs[f.name].value;
      submit.disabled = true; error.textContent = '';
      try { await onSubmit(out); dlg.close(); } catch (err) { error.textContent = err.message; } finally { submit.disabled = false; }
    },
  }, h('h2', {}, title), rows, error,
  h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'), submit)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return { inputs, dlg };
}
const confirmDialog = (title, message, label, fn) => {
  const { dlg } = formDialog(title, [], {}, fn, label);
  dlg.querySelector('h2').after(h('p', { class: 'muted' }, message));
};

function checkNewPassword(pw, repeat, username) {
  if (pw.length < 8) throw new Error('Password must be at least 8 characters');
  if (pw.trim().toLowerCase() === username.toLowerCase()) throw new Error('Password cannot be the same as the username');
  if (pw !== repeat) throw new Error('The two passwords do not match');
}

// ---------------------------------------------------------------- shell
const PAGES = [
  ['#/status', 'Status', statusView],
  ['#/recordings', 'Recordings', recordingsView],
  ['#/cameras', 'Cameras', camerasView],
  ['#/storage', 'Storage', storageView],
  ['#/keys', 'Portal access', keysView],
];

function render() {
  clearInterval(timer); timer = null;
  document.querySelectorAll('dialog').forEach((d) => d.close());
  if (!state.me) return loginView();
  if (state.me.user.must_change_password) return forcedView();
  const page = PAGES.find((p) => p[0] === location.hash) || PAGES[0];
  const main = h('main', { class: 'main' });
  root.replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' },
      h('div', { class: 'brand' }, h('img', { class: 'brand-logo', src: '/gundil-logo.svg', alt: '' }), h('div', {}, h('strong', {}, 'Gundil Recorder'), h('span', {}, state.me.site_name))),
      h('nav', { class: 'nav' }, PAGES.map(([hash, label]) => h('a', { href: hash, class: hash === page[0] ? 'active' : '' }, label))),
      h('div', { class: 'side-foot' },
        h('div', {}, 'Signed in as ', h('strong', {}, state.me.user.username)),
        h('div', { class: 'actions' },
          !state.me.user.via_portal && h('button', { class: 'btn small', onclick: changePassword }, 'Change password'),
          h('button', { class: 'btn small danger', onclick: async () => { await api('POST', '/api/logout').catch(() => {}); state.me = null; render(); } }, 'Logout')))),
    main));
  page[2](main).catch((e) => main.replaceChildren(h('div', { class: 'banner' }, e.message)));
}

function head(title, sub, ...actions) {
  return h('div', { class: 'head' }, h('div', {}, h('h1', {}, title), sub && h('p', {}, sub)), h('div', { class: 'actions' }, actions));
}

function loginView() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const user = h('input', { type: 'text', required: true, autocomplete: 'username', autocapitalize: 'none', spellcheck: false });
  const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
  const siteLine = h('div', { class: 'login-site' });
  fetch('/api/site').then((r) => r.json()).then((d) => { siteLine.textContent = d.site_name || ''; }).catch(() => {});
  root.replaceChildren(h('div', { class: 'login' }, h('div', { class: 'card' },
    h('img', { class: 'login-logo', src: '/gundil-logo.svg', alt: '' }),
    h('h1', {}, 'Gundil Recorder'), siteLine, h('p', { class: 'muted' }, 'Sign in to manage recording'),
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); error.textContent = '';
        try { await api('POST', '/api/login', { username: user.value, password: pass.value }); await boot(); } catch (err) { error.textContent = err.message; }
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'Username'), user),
    h('label', { class: 'field' }, h('span', {}, 'Password'), pass),
    error, h('button', { class: 'btn primary wide', type: 'submit' }, 'Sign in')))));
  user.focus();
}

function forcedView() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const pass = h('input', { type: 'password', required: true, autocomplete: 'new-password' });
  const repeat = h('input', { type: 'password', required: true, autocomplete: 'new-password' });
  const name = state.me.user.username;
  root.replaceChildren(h('div', { class: 'login' }, h('div', { class: 'card' },
    h('h1', {}, 'Choose a new password'),
    h('p', { class: 'muted' }, 'Signed in as ', h('strong', {}, name), '. This account still uses its initial password. Choose a new one to continue.'),
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); error.textContent = '';
        try {
          checkNewPassword(pass.value, repeat.value, name);
          await api('PUT', '/api/me/password', { password: pass.value });
          state.me.user.must_change_password = false; render(); toast('Password changed.', 'ok');
        } catch (err) { error.textContent = err.message; }
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'New password'), pass, h('small', {}, 'At least 8 characters, not your username')),
    h('label', { class: 'field' }, h('span', {}, 'Repeat new password'), repeat),
    error, h('button', { class: 'btn primary wide', type: 'submit' }, 'Save password'),
    h('p', {}, h('button', { class: 'btn wide', type: 'button', onclick: async () => { await api('POST', '/api/logout').catch(() => {}); state.me = null; render(); } }, 'Logout'))))));
  pass.focus();
}

function changePassword() {
  formDialog('Change password', [
    { name: 'current', label: 'Current password', type: 'password', required: true },
    { name: 'password', label: 'New password', type: 'password', required: true, hint: 'At least 8 characters, not your username' },
    { name: 'repeat', label: 'Repeat new password', type: 'password', required: true },
  ], {}, async (v) => {
    checkNewPassword(v.password, v.repeat, state.me.user.username);
    await api('PUT', '/api/me/password', { current: v.current, password: v.password });
    toast('Password changed. Your other sessions were signed out.', 'ok');
  });
}

// ---------------------------------------------------------------- status
async function statusView(main) {
  const body = h('div', {});
  fill(main, head('Status', 'Recording and storage at this site'), body);
  const load = async () => {
    const st = await api('GET', '/api/status');
    const d = st.disk;
    const used = d ? 100 - d.free_percent : 0;
    fill(body, 
      !st.ffmpeg && h('div', { class: 'banner' }, 'ffmpeg is not installed. Install it, then restart the recorder service.'),
      st.storage_error && h('div', { class: 'banner' }, st.storage_error, ' ', h('a', { href: '#/storage' }, 'Storage settings')),
      moveCard(st.move),
      h('div', { class: 'grid' },
        h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Cameras recording'),
          h('div', { class: 'value' }, `${st.cameras.filter((c) => c.status.state === 'recording').length} / ${st.cameras.filter((c) => c.enabled).length}`)),
        h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Disk free'),
          h('div', { class: 'value' }, d ? `${d.free_percent}%` : '-'),
          d && h('div', { class: 'muted small' }, `${bytes(d.free)} free of ${bytes(d.total)}`),
          d && h('div', { class: 'bar' }, h('div', { style: `width:${used}%` }))),
        h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Storage rule'),
          h('div', { class: 'small' }, `Delete oldest files when free space < ${st.min_free_percent}%`),
          h('div', { class: 'small' }, st.max_files_per_camera ? `or more than ${st.max_files_per_camera} files for one camera` : 'No per-camera file limit'),
          st.last_cleanup.at && h('div', { class: 'muted small' }, `Last check deleted ${st.last_cleanup.deleted} file(s)`))),
      h('div', { class: 'card' }, h('h2', {}, 'Cameras'), h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, ['Camera', 'State', 'Current file'].map((t) => h('th', {}, t)))),
        h('tbody', {}, st.cameras.length ? st.cameras.map((c) => h('tr', {},
          h('td', {}, c.name), h('td', {}, stateChip(c.status.state)),
          h('td', { class: 'mono' }, c.status.file || ''))) : h('tr', {}, h('td', { colspan: 3, class: 'muted' }, 'No cameras yet. ', h('a', { href: '#/cameras' }, 'Add one'))))))),
      st.update && ['failed', 'rolled_back'].includes(st.update.state) && h('div', { class: 'banner' }, `Software update failed: ${st.update.error || ''}`),
      st.system && h('p', { class: 'muted small' }, `System: ${[st.system.os, st.system.model, st.system.arch].filter(Boolean).join(' · ')} · computer ${st.system.hostname || '?'} · Python ${st.system.python}`),
      h('p', { class: 'muted small' }, `Recorder ${st.version} (build ${st.build || '?'}) · site time ${st.time.replace('T', ' ')}${st.recordings_dir ? ' · ' + st.recordings_dir : ''}`));
  };
  await load();
  timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 5000);
}

function moveCard(m) {
  if (!m || m.state === 'idle') return null;
  const pct = m.bytes ? Math.round((m.done_bytes * 100) / m.bytes) : 100;
  const text = m.state === 'running'
    ? `Moving recordings to ${m.to}: ${m.moved} of ${m.files} files (${pct}%). New recordings already go there.`
    : m.state === 'done'
      ? `Recordings moved to ${m.to}: ${m.moved} files${m.skipped ? `, ${m.skipped} were already there` : ''}.`
      : `Moving recordings stopped: ${m.moved} moved, ${m.failed || 0} failed${m.error ? ' (' + m.error + ')' : ''}. The rest are still in ${m.from}.`;
  return h('div', { class: 'card' }, h('h2', {}, 'Moving recordings'), h('div', {}, text),
    m.state === 'running' && h('div', { class: 'bar' }, h('div', { style: `width:${pct}%` })));
}

// ---------------------------------------------------------------- cameras
async function camerasView(main) {
  const cams = await api('GET', '/api/cameras');
  const edit = (cam) => formDialog(cam ? `Edit ${cam.name}` : 'Add camera', [
    { name: 'name', label: 'Name', required: true },
    { name: 'url', label: 'RTSP address', required: true, placeholder: 'rtsp://user:password@192.168.1.64:554/stream1', hint: 'Video and audio are copied as they are (no re-encoding) into 5-minute MP4 files.' },
    { name: 'transport', label: 'RTSP transport', type: 'select', options: [['tcp', 'TCP (most reliable)'], ['udp', 'UDP']] },
    { name: 'enabled', label: 'Record this camera', type: 'checkbox' },
  ], cam || { transport: 'tcp', enabled: true }, async (v) => {
    await api(cam ? 'PUT' : 'POST', cam ? `/api/cameras/${cam.id}` : '/api/cameras', v);
    toast(cam ? 'Camera saved.' : 'Camera added.', 'ok'); render();
  }, cam ? 'Save' : 'Add camera');
  fill(main, head('Cameras', 'RTSP cameras recorded at this site', h('button', { class: 'btn primary', onclick: () => edit(null) }, 'Add camera')),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Name', 'Address', 'Transport', 'State', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, cams.length ? cams.map((c) => h('tr', {},
        h('td', {}, c.name, h('div', { class: 'muted small', title: 'Recordings folder' }, `Folder: ${c.folder}`)),
        h('td', { class: 'mono' }, c.url.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:•••@')),
        h('td', {}, c.transport.toUpperCase()),
        h('td', {}, stateChip(c.status.state)),
        h('td', { class: 'actions' },
          h('button', { class: 'btn small', onclick: () => edit(c) }, 'Edit'),
          h('button', { class: 'btn small danger', onclick: () => removeCamera(c) }, 'Remove')))) : h('tr', {}, h('td', { colspan: 5, class: 'muted' }, 'No cameras yet.'))))));
}

function removeCamera(c) {
  const { inputs } = formDialog(`Remove ${c.name}`, [{ name: 'wipe', label: 'Also delete its recordings now', type: 'checkbox' }], {}, async (v) => {
    await api('DELETE', `/api/cameras/${c.id}${v.wipe ? '?delete_recordings=1' : ''}`);
    toast('Camera removed.', 'ok'); render();
  }, 'Remove');
  inputs.wipe.closest('form').querySelector('h2').after(h('p', { class: 'muted' }, 'Recording stops. Without the box ticked, existing files stay until storage management deletes them.'));
}

// ---------------------------------------------------------------- recordings
async function recordingsView(main) {
  const info = await api('GET', '/api/info');
  const camSel = h('select', {}, info.cameras.map((c) => h('option', { value: c.folder }, c.name)));
  const cam = () => encodeURIComponent(camSel.value);
  const daySel = h('select', {});
  const list = h('div', { class: 'list' });
  const video = h('video', { controls: true, playsInline: true, preload: 'metadata' });
  const title = h('div', { class: 'muted small' }, 'Pick a recording');
  const dl = h('a', { class: 'btn small', hidden: true }, 'Download');
  let files = []; let current = -1;
  const play = (i) => {
    current = i; const f = files[i];
    video.src = `/api/recordings/${cam()}/${encodeURIComponent(f.file)}`;
    video.play().catch(() => {});
    title.textContent = `${f.start.replace('T', ' ')} - ${f.end.slice(11)}${f.in_progress ? ' (still recording)' : ''}`;
    dl.href = `${video.src}?download=1`; dl.hidden = false;
    list.querySelectorAll('button').forEach((b, j) => b.classList.toggle('active', j === i));
  };
  video.addEventListener('ended', () => { if (current + 1 < files.length) play(current + 1); });
  const loadFiles = async () => {
    files = daySel.value ? await api('GET', `/api/recordings/${cam()}?date=${daySel.value}`) : [];
    list.replaceChildren(...(files.length ? files.map((f, i) => h('button', { onclick: () => play(i) },
      h('span', {}, `${f.start.slice(11)} - ${f.end.slice(11)}`), h('span', { class: 'muted small' }, f.in_progress ? 'recording' : bytes(f.size)))) : [h('p', { class: 'muted' }, 'No recordings.')]));
  };
  const loadDays = async () => {
    if (!camSel.value) return;
    const days = await api('GET', `/api/recordings/${cam()}/days`);
    daySel.replaceChildren(...days.map((d) => h('option', { value: d.date }, `${d.date} (${d.count})`)));
    await loadFiles();
  };
  camSel.onchange = () => loadDays().catch((e) => toast(e.message, 'err'));
  daySel.onchange = () => loadFiles().catch((e) => toast(e.message, 'err'));
  const deleteDialog = () => {
    const { inputs, dlg } = formDialog('Delete recordings', [
      { name: 'scope', label: 'Delete', type: 'select', options: [['', 'All recordings of all cameras'], ...info.cameras.map((c) => [c.folder, `All recordings of ${c.name}`])] },
      { name: 'confirm', label: 'Type DELETE to confirm', required: true },
    ], { scope: '' }, async (v) => {
      if (v.confirm.trim() !== 'DELETE') throw new Error('Type DELETE to confirm');
      video.pause(); video.removeAttribute('src'); video.load();
      const r = await api('DELETE', `/api/recordings${v.scope ? `?camera=${encodeURIComponent(v.scope)}` : ''}`);
      toast(`Deleted ${r.deleted} recording(s), ${bytes(r.bytes)}.`, 'ok');
      render();
    }, 'Delete');
    const form = inputs.scope.closest('form');
    form.querySelector('h2').after(h('p', { class: 'muted' }, 'This cannot be undone. Files being recorded right now are kept, and recording continues.'));
    form.querySelector('button[type=submit]').className = 'btn danger';
    return dlg;
  };
  fill(main, head('Recordings', '5-minute MP4 files, site local time'),
    info.cameras.length ? h('div', { class: 'player' },
      h('div', {}, video, h('div', { class: 'actions', style: 'justify-content:space-between;margin-top:8px' }, title, dl)),
      h('div', { class: 'card' }, h('div', { class: 'filters' }, h('button', { class: 'btn danger', onclick: deleteDialog }, 'Delete recordings'), camSel, daySel), list))
      : h('div', { class: 'card muted' }, 'No cameras yet.'));
  await loadDays();
}

// ---------------------------------------------------------------- storage
async function storageView(main) {
  const s = await api('GET', '/api/settings');
  const st = await api('GET', '/api/status');
  const f = {
    site_name: h('input', { type: 'text', value: s.site_name, required: true, maxLength: 60 }),
    recordings_dir: h('input', { type: 'text', value: s.recordings_dir, placeholder: st.recordings_dir || '/mnt/usb/recordings', spellcheck: false }),
    move_recordings: h('input', { type: 'checkbox' }),
    min_free_percent: h('input', { type: 'number', min: 0, max: 90, step: 0.5, value: s.min_free_percent }),
    max_files_per_camera: h('input', { type: 'number', min: 0, value: s.max_files_per_camera || 0 }),
    session_hours: h('input', { type: 'number', min: 1, max: 720, value: s.session_hours }),
    idle_minutes: h('input', { type: 'number', min: 0, max: 1440, value: s.idle_minutes }),
  };
  const msg = h('div', { class: 'form-error' });
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
  fill(main, head('Storage', 'Where recordings go and when old ones are deleted',
    h('button', { class: 'btn', onclick: async () => { const r = await api('POST', '/api/storage/cleanup'); toast(`Checked storage: deleted ${r.deleted} file(s).`, 'ok'); } }, 'Run cleanup now')),
  st.storage_error && h('div', { class: 'banner' }, st.storage_error),
  h('form', {
    class: 'card', style: 'max-width:640px',
    onsubmit: async (e) => {
      e.preventDefault(); msg.textContent = '';
      try {
        await api('PUT', '/api/settings', {
          site_name: f.site_name.value, recordings_dir: f.recordings_dir.value, move_recordings: f.move_recordings.checked,
          min_free_percent: Number(f.min_free_percent.value), max_files_per_camera: Number(f.max_files_per_camera.value),
          session_hours: Number(f.session_hours.value), idle_minutes: Number(f.idle_minutes.value),
        });
        state.me.site_name = f.site_name.value; state.me.idle_minutes = Number(f.idle_minutes.value); toast('Settings saved.', 'ok'); render();
      } catch (err) { msg.textContent = err.message; }
    },
  },
  field('Site name', f.site_name, 'Shown in the portal.'),
  field('Recordings folder', f.recordings_dir, 'Absolute path on a USB disk, SD card or hard disk. Leave empty for the default. Must exist and be writable.'),
  h('label', { class: 'check' }, f.move_recordings, h('span', {}, 'When changing the folder, move the existing recordings to the new one')),
  h('small', { class: 'muted', style: 'display:block;margin:-6px 0 12px' }, 'Moves in the background; progress shows on the Status page. Without this, existing recordings stay in the old folder and are no longer shown.'),
  field('Keep this much disk free (%)', f.min_free_percent, 'When free space drops below this, the oldest recordings (all cameras) are deleted. 0 turns this off.'),
  field('Maximum number of files per camera', f.max_files_per_camera, 'When one camera has more files than this, its oldest are deleted. Each file is 5 minutes: 288 = 1 day, 2016 = 7 days. 0 = no limit.'),
  field('Sign-in session length (hours)', f.session_hours),
  field('Sign out after inactivity (minutes)', f.idle_minutes, 'Web: no mouse, keyboard or touch input. Command line: no command. 0 turns it off; otherwise 5-1440.'),
  h('div', { class: 'form-actions' }, msg, h('button', { class: 'btn primary', type: 'submit' }, 'Save'))));
}

// ---------------------------------------------------------------- portal keys
function keyToggle(k, field, what) {
  const box = h('input', { type: 'checkbox', checked: !!k[field], 'aria-label': `${k.name}: may ${what}` });
  box.addEventListener('change', async () => {
    box.disabled = true;
    try {
      await api('PUT', `/api/keys/${k.id}`, { [field]: box.checked });
      k[field] = box.checked;
      toast(`"${k.name}" ${box.checked ? 'may now' : 'may no longer'} ${what}.`, 'ok');
    } catch (e) { box.checked = !!k[field]; toast(e.message, 'err'); } finally { box.disabled = false; }
  });
  return box;
}

async function keysView(main) {
  const keys = await api('GET', '/api/keys');
  fill(main, head('Portal access', 'Keys that let the Gundil portal list and play this site\'s recordings',
    h('button', { class: 'btn primary', onclick: () => formDialog('New portal access key', [
      { name: 'name', label: 'Name', required: true, hint: 'For example: Gundil portal' },
      { name: 'allow_delete', label: 'Allow managing recordings: portal admins can delete this site\'s recordings and change the maximum files per camera', type: 'checkbox' },
      { name: 'allow_cameras', label: 'Allow managing cameras: portal admins can see camera addresses (with their passwords) and add, edit and remove cameras', type: 'checkbox' },
      { name: 'allow_update', label: 'Allow software updates: portal admins can install new versions of this recorder program', type: 'checkbox' },
      { name: 'allow_signin', label: 'Allow portal sign-in: portal admins open this web interface without a password and can set account passwords (full control)', type: 'checkbox' },
    ], { name: 'Gundil portal', allow_delete: false, allow_cameras: false, allow_update: false, allow_signin: false }, async (v) => {
      const k = await api('POST', '/api/keys', v);
      render();
      const dlg = h('dialog', {}, h('h2', {}, 'Copy this key now'),
        h('p', { class: 'muted' }, 'It is shown only once. The portal does not need it: Install recorder (or installing again, to replace the key) gives the portal its key automatically.'),
        h('div', { class: 'key mono' }, k.key),
        h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', onclick: () => dlg.close() }, 'Done')));
      dlg.addEventListener('close', () => dlg.remove());
      document.body.append(dlg); dlg.showModal();
    }, 'Create key') }, 'New key')),
  h('div', { class: 'card' },
    h('p', { class: 'muted small' }, 'A key can read the site name, camera names and status, and recordings, and, if allowed, delete recordings and change the maximum files per camera and the site name, manage cameras (then it also sees camera addresses), or install new versions of the recorder program. Without "manage cameras" it cannot see camera addresses. Tick or untick a permission to change it.'),
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Name', 'Ends with', 'Can manage recordings', 'Can manage cameras', 'Can update software', 'Can sign in from the portal', 'Created', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, keys.length ? keys.map((k) => h('tr', {},
        h('td', {}, k.name), h('td', { class: 'mono' }, '…' + k.hint),
        h('td', {}, keyToggle(k, 'allow_delete', 'manage recordings')),
        h('td', {}, keyToggle(k, 'allow_cameras', 'manage cameras')),
        h('td', {}, keyToggle(k, 'allow_update', 'install software updates')),
        h('td', {}, keyToggle(k, 'allow_signin', 'sign in from the portal')),
        h('td', {}, new Date(k.created * 1000).toLocaleString()),
        h('td', {}, h('button', { class: 'btn small danger', onclick: () => confirmDialog('Revoke key', `Revoke "${k.name}"? The portal loses access until it gets a new key.`, 'Revoke', async () => { await api('DELETE', `/api/keys/${k.id}`); toast('Key revoked.', 'ok'); render(); }) }, 'Revoke')))) : h('tr', {}, h('td', { colspan: 8, class: 'muted' }, 'No keys yet.')))))));
}

// ---------------------------------------------------------------- idle sign-out
// Mouse, keyboard and touch count as activity; the status page's polling does
// not. The last input time is shared between tabs, reported to the recorder at
// most once a minute, and the recorder ends sessions idle for the limit + 2 min.
const idle = { last: Date.now(), reported: 0, warning: null };
const sharedLast = () => { try { return Math.max(idle.last, Number(localStorage.getItem('sprecLastInput')) || 0); } catch { return idle.last; } };
const dismissWarning = () => { if (idle.warning) { idle.warning.remove(); idle.warning = null; } };
let storeTimer = null;
for (const ev of ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel']) {
  window.addEventListener(ev, () => {
    idle.last = Date.now(); dismissWarning();
    if (!storeTimer) storeTimer = setTimeout(() => { storeTimer = null; try { localStorage.setItem('sprecLastInput', String(idle.last)); } catch { /* blocked */ } }, 1000);
  }, { passive: true, capture: true });
}
window.addEventListener('storage', (e) => { if (e.key === 'sprecLastInput') dismissWarning(); });
setInterval(async () => {
  const mins = state.me && state.me.idle_minutes;
  if (!state.me || !mins) return;
  const last = sharedLast();
  const quiet = Date.now() - last;
  if (quiet >= mins * 60000) {
    dismissWarning();
    await api('POST', '/api/logout').catch(() => {});
    state.me = null; render();
    toast(`Signed out after ${mins} minutes without activity.`, 'info', 10000);
  } else if (quiet >= mins * 60000 - 60000) {
    if (!idle.warning) {
      idle.warning = h('div', { class: 'toast', role: 'alert' }, 'No activity detected. You will be signed out in 1 minute. Move the mouse or press a key to stay signed in.');
      document.getElementById('toasts').append(idle.warning);
    }
  } else if (last > idle.reported + 60000) {
    idle.reported = Date.now();
    api('POST', '/api/touch').then((r) => { if (state.me) state.me.idle_minutes = r.idle_minutes; }).catch(() => {});
  }
}, 5000);

async function boot() {
  try { state.me = await api('GET', '/api/me'); } catch { state.me = null; }
  render();
}
window.addEventListener('hashchange', render);
boot();
