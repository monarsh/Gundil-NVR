# Handover

Notes for the next work session (a person or a Claude Code session).
Updated 2026-12-04. Gundil-NVR is a new project. The history of `main` starts from one initial
commit, made on this date.

## Working rules

- **After every task or change.** Update `HANDOVER.md` first. Then commit and push `main`.
- **Branches.** Make changes on a work branch, merge them into `main`, and push `main` after
  every change. Do not leave extra branches on GitHub. The owner wants only `main`.
- **History.** When the owner asks to "start git as initial", squash `main` into one commit and
  force-push it. Then remove the old commits from the local clone too.
- **Commits.** Write one commit per change. The message says what changed for the user.
- **Deploy command in replies.** Write `scripts/deploy.sh user@server`. Do not write the
  real server address.
- **Credentials.** Never repeat a camera RTSP URL, password or key in replies, commits or files.
- **Repositories.** Use only `Gundil-NVR`. Do not use `Mainboard-OTA-Firmware`.
- **Names.** The portal is Gundil NVR. The recorder is Gundil Recorder (`gundilnvr-recorder`;
  on Windows `GundilRecorder` and `Gundil-Recorder-Setup.exe`). The server folder is
  `~/Gundil-NVR`. The Docker project is `gundil-nvr` (`COMPOSE_PROJECT_NAME`).
- **No migration.** There is no older install to move from. Do not add migration code or notes.
  Do not write the old product names. `scripts/build-recorder-release.sh` checks for them.
- **Replies.** Reply in English, in Simplified Technical English:
  1. Put the answer first. Then the reason. Then the steps.
  2. Fit the reply on one screen, 15 lines at most.
  3. Write one idea per sentence, 20 words at most.
  4. Use the active voice. Write steps as commands.
  5. Use one word for one meaning. Do not use synonyms.
  6. Do not write an introduction, sayings or empty sentences.
  7. Do not repeat the question.
- **Data files.** The portal keeps its data in files (`db.json`, `activity.log`).

## What this repository holds

Two programs:

1. **Portal** (`server/`, `public/`)
   - Node.js 20+ with no build step and no npm dependencies.
   - It shows RTSP cameras live in the browser through MediaMTX (WebRTC, no transcoding).
   - It manages users, sites, cameras and recorders.
   - It runs in Docker (`docker-compose.yml`: `app` + `mediamtx`).
2. **Gundil Recorder** (`recorder/`)
   - Python 3, standard library only, version 1.0.0 in `recorder/sprec/__init__.py`.
   - It runs at each site, records cameras to 5-minute MP4 files with ffmpeg (no
     re-encoding), and serves them to the portal.
   - It runs on Linux (systemd), OpenWrt (procd + LuCI pages) and Windows (a WinSW service,
     NSIS setup).

## Portal: the main files

| File | Purpose |
|---|---|
| `server/index.js` | HTTP server and every API route; also sessions, users, sites, cameras, recorders and backup/restore |
| `server/store.js` | In-memory data, saved to `DATA_DIR/db.json` on every change |
| `server/activity.js` | Activity log, `DATA_DIR/activity.log` (JSON lines, newest 5000) |
| `server/backup.js` | Encrypted `.spbak` backup format and the safety copies made before a restore |
| `server/mediamtx.js` | Syncs camera paths to MediaMTX |
| `server/recorders.js`, `recorder-sync.js` | Calls the recorder APIs; pushes the camera list to recorders |
| `server/recorder-install.js`, `recorder-package.js` | Installs recorders over SSH (`recorder/deploy.sh`); builds the update tarball |
| `public/app.js`, `style.css`, `index.html` | Single-page web interface, plain JavaScript |

- **Logo and icon.** `public/img/gundil-icon.svg` (app icon: yellow square, the favicon),
  `gundil-logo.svg` (the mark alone, for dark backgrounds), `gundil-touch-icon.png` (180 px).
  The recorder has copies in `recorder/sprec/web/`. The Windows setup uses
  `recorder/windows/gundil.ico`. The mark is a "G" made from a camera lens, with a red record
  dot. To change it, edit the SVG files, then render the PNG and ICO files again.
- **CSRF.** Every non-GET API request must send the header `x-requested-with: camwall`.
- **Backup file format.** `SPBAK1` + salt(16) + iv(12) + tag(16) + AES-256-GCM(gzip(JSON)).
  The key comes from the password through scrypt (N=2^15, r=8, p=1).

## Recorder: the main files

| File | Purpose |
|---|---|
| `recorder/sprec/server.py` | HTTP API and web interface server |
| `recorder/sprec/worker.py` | ffmpeg recording processes; `explain()` turns ffmpeg errors into clear messages |
| `recorder/sprec/storage.py`, `store.py`, `auth.py` | Recordings folder, settings, admin account and portal keys |
| `recorder/sprec/update.py` | Updates from the portal |
| `recorder/sprec/uninstall.py`, `uninstallers/` | Remote uninstall on every platform |
| `recorder/sprec/luci/`, `luci_sync.py` | OpenWrt LuCI pages, copied into place at start-up |
| `recorder/sprec/web/` | The recorder's own web interface |
| `recorder/deploy.sh` | Installs a recorder over SSH; brings a static ffmpeg when needed |
| `recorder/linux/`, `recorder/openwrt/`, `recorder/windows/` | Platform installers |
| `recorder/common/static-ffmpeg.sh` | Static ffmpeg set-up, shared by the Linux and OpenWrt installers |

- **Portal keys.** A portal key has these permissions: `allow_delete`, `allow_cameras`,
  `allow_update` and `allow_signin` (full control).
- **Updates.** An update is a tarball of `sprec/` and `bin/`. Its build id is a sha256 over
  those files. Files that must arrive with updates, such as the LuCI pages and the
  uninstallers, must be inside `sprec/`.
- **OpenWrt ffmpeg.** OpenWrt ffmpeg packages have no software H.264 decoder, so recording
  fails with "cannot read the video size". The fix is a static ffmpeg (johnvansickle build),
  set with UCI `gundilnvr-recorder.main.ffmpeg`. On Linux the setting is `SPREC_FFMPEG` in
  `/etc/default/gundilnvr-recorder`.
- **OpenWrt recordings folder.** The default is `/root/recordings`.

## Test locally

Recorder unit tests (74, all pass):

```bash
cd recorder && python3 -m unittest discover -s tests
```

Portal: run MediaMTX and the server with a temporary data folder:

```bash
DATA_DIR=/tmp/portal-data PORT=3006 node server/index.js
```

- The first start prints the admin password.
- Without MediaMTX, the log shows `[mediamtx] sync failed`. That is normal for API and
  interface tests.
- A test recorder runs with `python3 -m sprec --data /tmp/rec-data serve` in `recorder/`.
  See `recorder/README.md`, section Command line.
- Playwright and Chromium are installed in cloud sessions, for interface checks.

## Recorder release

- `scripts/build-recorder-release.sh` builds the Linux and OpenWrt packages, the Windows setup and
  `SHA256SUMS` in `recorder-dist/release/`. It runs the unit tests first.
- It stops when a source or release file holds an old product name.
- `.github/workflows/recorder-release.yml` runs it on a self-hosted runner (labels
  `self-hosted`, `Linux`, `X64`) and publishes a GitHub release.
- Start it with a tag `recorder-v<version>` or with Run workflow. The tag must match
  `__version__`.
- The runner needs bash, git, python3, tar and sha256sum, and makensis + curl + unzip or Docker.
- A cloud session cannot read the Actions API. Check runs on GitHub, under Actions.

## Deploy

```bash
scripts/deploy.sh user@server
```

- It copies the files to `~/Gundil-NVR` over SSH and runs `scripts/remote-deploy.sh` on the server.
- `remote-deploy.sh` prunes old Docker images.
- It stops when the server has less than 1000 MB free.
- It shows the first admin's temporary password on every deploy until it is changed. The portal
  keeps it in `DATA_DIR/initial-admin-password` (mode 600) and deletes the file when that
  account gets another password. Tested with Docker in a cloud session, with stand-in images.
- An account made before this change has no such file. The deploy then says to run
  `scripts/reset-portal.sh`, which prints a new password.

## Scripts

| Script | Purpose |
|---|---|
| `scripts/deploy.sh` | Deploys the portal from your computer over SSH; runs `remote-deploy.sh` on the server |
| `scripts/reset-portal.sh` | Resets the portal from your computer (backup first); runs `remote-reset-portal.sh` on the server |
| `scripts/build-recorder-release.sh` | Builds the recorder release files (Linux, OpenWrt and Windows) in `recorder-dist/release/` |
| `scripts/build-windows-setup.sh` | Builds `recorder-dist/Gundil-Recorder-Setup.exe` for a portal without Docker. The portal serves it to admins. Tested: the download matches the file |

## Status and open items

Everything requested is done and pushed to `main`.

**Recorder releases:**
- Recorder 1.0.0 has packages for Linux, OpenWrt and Windows, with the new logo. It was built
  and tested in a cloud session, but is not yet published.
- GitHub is clean: no releases, no tags and no workflow runs (checked on 2026-12-04).
- A cloud session cannot delete releases or tags (the GitHub proxy refuses). The owner
  deletes them on GitHub.
- Then the owner publishes 1.0.0: Actions → Recorder release → Run workflow.

**Portal deploy:** the portal on the owner's server does not run this version yet. The owner
runs `scripts/deploy.sh user@server`.

**Not yet tested on real machines:**
- **Windows setup.** The port page, the busy-port check and stopping a stuck service.
- **Remote uninstall.** Linux, OpenWrt and Windows.
- **Static ffmpeg through the portal.** On real routers, and the Docker image build.
- **Backup with real recorders.**

**Owner's server:**
- Earlier, the disk was full. If a deploy fails for lack of space, run this on the server:

  ```bash
  docker image prune -af && docker builder prune -af
  ```
- **LRT BK5 router (OpenWrt).** It records with a static ffmpeg, linked by hand as
  `/usr/bin/ffmpeg`. A recorder update with the UCI `ffmpeg` option replaces that link.

**Cloud session limits:**
- A session cannot delete branches on GitHub. The owner deletes them on GitHub, under
  Branches.
- Docker Hub can refuse image pulls (too many requests). Then the Docker build cannot be
  tested in the session.
- `johnvansickle.com` and `ffmpeg.org` downloads are blocked in the cloud sessions.
  `deploy.sh` and the installers download the static ffmpeg on the owner's side, so this
  does not block them.
