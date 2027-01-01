# Handover

Notes for the next work session (a person or a Claude Code session).
Updated 2027-01-01. Gundil-NVR is a new project. The history of `main` starts from one initial
commit, made on this date.

## Working rules

- **After every task or change.** Update `HANDOVER.md` first. Then commit and push `main`.
- **Branches.** Make changes on a work branch, merge them into `main`, and push `main` after
  every change. Do not leave extra branches on GitHub. The owner wants only `main`.
- **History.** When the owner asks to "start git as initial", squash `main` into one commit and
  force-push it. Then remove the old commits from the local clone too.
- **Commits.** Write one commit per change. The message says what changed for the user.
- **Runners.** Release workflows run on GitHub-hosted runners (`ubuntu-latest`), owner's rule
  2026-12-07. The owner's self-hosted runner is no longer needed. The repository is public.
- **Releases.** Owner's rules, 2026-12-11 (they replace the rules of 2026-12-07):
  - Use semantic versions. Publish every fix or change as a pre-release `X.Y.Z-rc.N`, with
    its tag (`portal-v1.19.0-rc.1`). Do not ask the owner first.
  - Publish a production release `X.Y.Z` only when the owner asks. It concludes the
    pre-releases before it. Then write its notes in `releases.md` (version, date, all
    concluded fixes and changes). Pre-releases get no entry in `releases.md`.
  - After every fix or change: update this file, commit and push `main`.
  - Runner: GitHub-hosted (`ubuntu-latest`) while the repository is public; self-hosted if
    it becomes private.
  - Portal (`server/`, `public/`, `detector/`, `scripts/`, Docker files): set `version` in
    `package.json`, run `portal-release.yml`. A version with `-` is published as a GitHub
    pre-release. Next pre-release of the same work: raise N. New work after a production
    release: raise X.Y.Z and start at `-rc.1`.
  - Servers install pre-releases only with `UPDATE_CHANNEL=pre` in `.env`
    (`scripts/self-update.sh`; it sorts `-` as `~`, so `1.19.0-rc.10` < `1.19.0`).
  - App (`android/`): raise `versionCode` and `versionName` (semantic, `1.5.0-rc.1`), build with
    `android/build.sh`, commit the APK. The push runs `android-release.yml` (pre-release when
    the version has `-`).
  - Recorder (`recorder/`): raise its version, run `recorder-release.yml`. This workflow has
    no pre-release flag yet: add it before its next release.
  - Run: `gh api -X POST repos/monarsh/gundil-nvr/actions/workflows/<name>.yml/dispatches -f ref=main`.
    Then check that the run succeeded and the release exists, and tell the owner.
  - Changes to docs only (`README.md`, `HANDOVER.md`, `releases.md`) need no release.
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
   - It runs in Docker (`docker-compose.yml`: `app` + `mediamtx` + `detector`).
   - Person detection: the `detector` container (`detector/`, Python 3.12, ONNX Runtime,
     YOLOX-Nano) watches cameras and reports people (and vehicles for area rules) to the portal. The portal switches Tuya
     devices (lights, plugs, fans and other appliances). Off by default.
   - Android app (`android/`): the portal in a WebView, with the portal's own certificate,
     fingerprint sign-in on an IP address and the microphone. See "Android app: the main
     files".
2. **Gundil Recorder** (`recorder/`)
   - Python 3, standard library only, version 1.0.0 in `recorder/sprec/__init__.py`.
   - It runs at each site, records cameras to 5-minute MP4 files with ffmpeg (no
     re-encoding), and serves them to the portal.
   - It runs on Linux (systemd), OpenWrt (procd + LuCI pages) and Windows (a WinSW service,
     NSIS setup).

## Activity log user filter (2026-12-07)

Owner asked why the filter lists more users than the Users page. It lists every name in the
log: accounts, `portal` / `automatic` (the portal itself), `(passkey)` and typed usernames
of failed sign-ins, and deleted users. Kept on purpose (security record). `GET
/api/activity` now also returns `accounts` (current usernames); the filter groups the names
in "Accounts", "System (the portal itself)" (`SYSTEM_NAMES` in `public/app.js`) and "Not
accounts (failed sign-ins, deleted users)".

## Remember this device (2026-12-06)

Owner asked "auto sign in if last login success"; chosen design: a remembered device.
- `POST /api/login` and `/api/login/passkey` take `remember: true, deviceName`. The portal
  then adds `user.devices[]` `{ id, h, name, created, used, exp, prevH, prevUntil }` (max 20,
  only hashes) and sets the HttpOnly cookie `rid=<id>.<secret>` (`Path=/api`, `SameSite=Lax`,
  `Secure` with `COOKIE_SECURE`).
- `POST /api/login/remembered` signs in with it and gives a new key each time; the old key
  stays valid for 60 s (two tabs). `exp` = last use + `settings.rememberDays` (default 30,
  0-365, 0 = off; `GET /api/login/info` tells the sign-in page). A wrong key counts as a
  failed sign-in (throttle, log); an expired one does not.
- `POST /api/logout` forgets this device and clears `rid`; `?idle=1` (the page's inactivity
  sign-out) keeps it. The page then sets `sessionStorage.idleOut` and shows "Continue as
  <user>" (`localStorage.rememberedUser`) instead of signing in by itself.
- Page: `boot()` tries the key when `/api/me` is 401 (not after the idle sign-out), and
  `api()` calls `boot()` on a 401, so a session that ended signs in again by itself. Box
  "Remember this device" on the sign-in page (ticked by default in the Android app).
- Password change by the user: forgets the other devices (keeps this one). Admin password
  reset, role change or delete: `dropSessions()` forgets all. Admin: `DELETE
  /api/users/:id/devices` ("Forget devices"). User: `GET /api/me/devices`, `DELETE
  /api/me/devices/:id`, in the window "Fingerprint & devices" (was "Fingerprint sign-in").
- Test: `server/tests/remember.test.js` (runs the portal); browser flow checked by hand.

## Android app: the main files

`android/` (Gradle, AGP 8.7.3, Java 17, no libraries, minSdk 24, targetSdk 35, package
`com.gundil.nvr`). Build: `android/build.sh` (see README); `./gradlew lintRelease` has no
errors (warnings for the trust code are known).
- `MainActivity.java`: address screen (saved in SharedPreferences `gundil`/`server`), WebView
  (same origin only; other links open in the browser), microphone (`onPermissionRequest` →
  `RECORD_AUDIO`), full screen (`onShowCustomView`), back button, error screen with "Try
  again" and "Change portal address". User agent ends with `GundilNVR-Android/<version>`.
  JS bridge `window.GundilApp`: `version()`, `changeServer()`, alarm calls (below), `passkey(kind, json, id)` →
  `window.__gundilAppDone(id, error, result)`.
- **Alarm notifications (app 1.5.0, versionCode 10; portal 1.19.0; 2026-12-11; pre-releases app 1.5.0-rc.1, portal 1.19.0-rc.2).**
  Owner's request: an Android alarm notification when a person moves in a marked area, which
  can be turned on and off.
  - Rule: area rule with `object: 'person'` has `alarm: true|false` (form: "Alarm
    notification", hidden for other objects; table chip "Alarm notification"). In
    `server/automations.js` `areaEvent`, when the activity starts (the detection is made) and
    `inSchedule`, it calls `alarm({cameraId, groupId, camera, activity, rule, count,
    detectionId})` and adds "Alarm notification sent" to the detection. Once per activity.
  - Feed: `server/alarms.js` (memory only, newest 50, `seq`, `boot` per start). `GET
    /api/alarms?after=N&boot=B` (Bearer phone key) answers at once or waits up to 25 s. No
    `after`: only the current seq. Other `boot` (portal restarted): every alarm of this start.
    `GET /api/alarms/:seq/snapshot` (1 h), `DELETE /api/alarms/phone`.
  - Phone keys: `user.alarmPhones` [{id, name, h (sha256), created, seen}], at most 10.
    `GET/POST /api/alarm-phones`, `DELETE /api/alarm-phones/:id` (session). A phone sees the
    alarms of the sites its account can see (`canAccessGroup`). `dropSessions` (admin changes
    password or role, deletes the account) and "Forget devices" clear them.
  - App: `AlarmService` (foreground service, type `specialUse`, quiet channel `alarm-watch`;
    alarm channel `alarm-notification` since app 1.6.0-rc.2: the phone's notification sound and
    vibration (owner: "Not alarm sound. Notification sound"); the old channel `alarm` (alarm
    clock sound) is deleted at start. Category `EVENT`. BigPicture with the snapshot).
    Long poll loop with backoff 2-60 s; 401 → clears the key and shows "Alarm notifications
    stopped". Prefs: `alarmKey`, `alarmPhoneId`, `alarmSeq`, `alarmBoot`, `alarmStatus`.
    `BootReceiver` (BOOT_COMPLETED, MY_PACKAGE_REPLACED) and `MainActivity.onCreate` start it.
    A new portal address turns the alarms off. Bridge: `alarmsState()`, `alarmsOn(key, id)`
    (asks POST_NOTIFICATIONS on 13+), `alarmsOff()` → id, `alarmsTest()`, `alarmsBattery()`.
  - Page: left menu "Alarm notifications" (`alarmsDialog` in `public/app.js`).
  - Tests: `server/tests/alarms.test.js`, `alarm-api.test.js`, one in `automations.test.js`.
    Not tested on a real phone yet: the owner tests the pre-release.
- **Power and battery saver (app 1.6.0-rc.1, versionCode 11; portal 1.20.0-rc.1; 2026-12-12).**
  Owner's request: "make power management better and battery saver better".
  - Portal: `GET /api/alarms?wait=<s>` (app 1.6+) waits up to 10 min (`MAX_WAIT_MS`), sends
    the headers at once and a space every `BEAT_MS` (110 s; `ALARM_BEAT_MS` env for tests
    only), then the JSON. No `wait` = 25 s as before (app 1.5.0). The wait is cancelled when
    the phone closes the connection (`wait()` promise has `cancel()`).
  - `AlarmService`: `wait=600`, read timeout 170 s (no space → dead connection). Default
    network callback (`ACCESS_NETWORK_STATE`): no network → waits with no retries; network
    change → drops the connection and reconnects at once (`dropped` flag, no backoff).
    Backoff 2 s-5 min, woken early by a new network. Partial wake lock (30 s max) only while
    alarms are shown. `state()` adds `powerSave`, `restricted` (Android 9+), `dataSaver`,
    `maker`. Bridge: `alarmsAppSettings()` (the app's page in the phone settings).
  - `MainActivity`: `web.onPause()` in `onPause` (not in split screen), `pauseTimers()` 30 s
    after `onStop`, `resumeTimers()` in `onStart`.
  - Page: `Player.sleep()/wake()`: 15 s after the page is hidden (and no talk), every player
    closes its stream; it starts again when the page shows. Also in browsers (hidden tab).
    The alarm dialog shows banners for each power limit and the phone maker hint.
- **Off hours (app 1.6.0-rc.3, versionCode 13; portal 1.20.0-rc.4; 2026-12-12).** Owner:
  "Not battery saver. But reduce battery usage in term of power management". So the Battery
  Saver and Data Saver banners (and `powerSave`/`dataSaver` in `state()`) are removed.
  - Portal: `GET /api/alarms?...&quiet=1` (app 1.6.0-rc.3+): when no enabled person area rule
    with `alarm` that the account can see is in its hours, or starts within 2 min, and no
    alarm is waiting, it answers at once with `quietSec` (`automations.quietSeconds`, minute
    steps, the phone comes back at least 1 min early, at most 3600 s; detection off or no
    rule: 3600). `beat=<s>` (30-600) sets the space interval (`alarms.beatMs`).
  - App: `quietSec` → closes the connection, status "Off until HH:MM", exact wake-up
    (`setExactAndAllowWhileIdle`, `USE_EXACT_ALARM` 33+, `SCHEDULE_EXACT_ALARM` up to 32;
    inexact if not allowed) through a not-exported dynamic broadcast; `sleepUntil` waits for
    it. Beat 280 s on Wi-Fi, 110 s on metered networks; read timeout beat + 60 s.
  - A rule changed during off hours reaches the phone within an hour.
- **Fingerprint button (app 1.4, versionCode 8, 2026-12-07).** Owner's rule: show **Sign in
  with fingerprint** only in the app, and only when the phone has a fingerprint or face set up.
  `GundilApp.passkeysAvailable()` = Android 11+ and `Passkeys.hasBiometric()`
  (`BiometricManager.canAuthenticate(BIOMETRIC_STRONG)`, checked each call). In
  `public/app.js`, `passkeysSupported()` is false in every browser, so browsers show no
  button and cannot add a passkey (the server routes stay; old browser passkeys go unused).
- **Android 7-10 (app 1.3, versionCode 7, 2026-12-06).** Owner's car head unit could not
  install 1.2 (minSdk 30). minSdk is now 24 (Android 7). Fingerprint sign-in stays Android 11+
  (`Passkeys.supported()`; `Passkeys` is `@TargetApi(30)` and only created then;
  `GundilApp.passkeysAvailable()` makes the page hide the fingerprint buttons; apps before
  1.3 lack it and the page then assumes yes). Fallbacks for 7-10: window insets only on 11+;
  full screen with `setSystemUiVisibility`; the SSL-error leaf from
  `SslCertificate.saveState()` (`x509-certificate`) before Android 10 (`Trust.leafOf`);
  self update: `canRequestPackageInstalls` only on 8+, signers from `GET_SIGNATURES` before
  9, and on 7 the install-result receiver is protected by the signature permission
  `com.gundil.nvr.permission.INSTALL_STATUS` (no receiver flags before 8). Lint: no errors.
  Not run on an Android 7-10 device or emulator yet (no emulator here). The owner did not yet
  say the car unit's Android version, nor whether it is Android Auto (no APK works there).
- `Trust.java`: when the system does not trust the portal, it downloads
  `/api/https/local-ca.crt` once, shows its SHA-256 fingerprint, and saves it per origin after
  "Trust". `onReceivedSslError` proceeds only when a new connection that trusts only that root
  gets the same leaf certificate. Caddy's local leaf certificates last 12 hours: never pin
  the leaf.
- `Passkeys.java` + `WebAuthnFormat.java`: a Keystore P-256 key per account (alias
  `pk-<id>`, needs BIOMETRIC_STRONG or the screen lock for each signature). A new key is
  `pending` until the page calls `GundilApp.passkeyAdded(id)` after the portal saved it; that
  drops the phone's older keys of the same account and address, and the page deletes them
  on the portal. Sign-in skips (and deletes) pending keys. When the portal answers "not known
  here", the page calls `GundilApp.forgetPasskey(id)`. 2026-12-06, owner's phone showed
  "admin" twice in "Sign in as": a key kept after a failed add, or a second add. Answers in the
  WebAuthn format with `fmt: none` and counter 0. The portal checks them with
  `server/webauthn.js`, so the server accepts IP addresses as rpId (browsers never send
  them). `server/tests/android-format.test.js` compiles `WebAuthnFormat.java` with
  `android/test/FormatCheck.java` and checks the answers (skipped without javac).
- `Updater.java`: self update. `android/build.sh` writes `public/download/gundil-nvr.json`
  (`versionCode`, `versionName`, `sha256`); the portal serves it as `GET /api/app/android`
  (public). The app checks at start/resume and every hour while open (1.2+; 1.1: 6 h) (or `GundilApp.checkUpdate()`, the
  "App update" button), asks (Update / Later / Skip this version), downloads through
  `Trust.open()` (the saved root), checks SHA-256 and that the APK's signers equal its own,
  then a `PackageInstaller` session; `STATUS_PENDING_USER_ACTION` opens Android's confirm
  screen. Needs "Install unknown apps" for the app once (it opens that setting). Not tested on
  a phone yet.
- Page side (`public/app.js`): `inApp()`, `appPasskey()`; the sign-in page shows "Change
  portal address" in the app and "Get the Android app" in Chrome on Android.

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
| `server/tuya.js` | Tuya Cloud API client (token, HMAC-SHA256 signing, devices, switch commands) |
| `server/automations.js` | Rules: person on camera, or a person/vehicle in an area for N seconds (cooking, parked, ...) → devices on/off within the hours; off after N seconds without a person (`offAfterSec`, 10-14400, or 0 = never: `switchOnStay` switches on once per episode and does not keep it in `devicesOn`, so no tick or `allOff` switches it off; checked every 2 s) |
| `server/detections.js` | Detections with snapshots, `DATA_DIR/detections.json` + `DATA_DIR/snapshots/` (newest 500) |
| `detector/detector.py` | The detector container: reads cameras over RTSP from MediaMTX, motion check, person model, events |
| `public/app.js`, `style.css`, `index.html` | Single-page web interface, plain JavaScript |

- **Logo and icon.** `public/img/gundil-icon.svg` (app icon: yellow square, the favicon),
  `gundil-logo.svg` (the mark alone, for dark backgrounds), `gundil-touch-icon.png` (180 px).
  The recorder has copies in `recorder/sprec/web/`. The Windows setup uses
  `recorder/windows/gundil.ico`. The mark is a "G" made from a camera lens, with a red record
  dot. To change it, edit the SVG files, then render the PNG and ICO files again.
- **Person detection.**
  - Tuya data centres: seven (China, Western and Eastern America, Central and Western Europe,
    India, Singapore), from developer.tuya.com/en/docs/iot/api-request?id=Ka4a8uuo1j4t4
    (`REGIONS` in `server/tuya.js`).
  - An automation without a valid `offAfterSec` gets 300 s when the data is loaded
    (`withDefaults` in `server/store.js`); a device whose switch-off time is broken is switched
    off at the next check. Before this, such an automation gave "Internal error" in Settings →
    Automations (`GET /api/detection`) and kept the device on (owner's server, 2026-12-05).
  - Changing CPU/GPU while detection is on: the detector reloads the model at its next check
    and reports at once; it sends the `processor` it applied. Settings shows "Switching to
    GPU…" until then and checks every 2 s (about 3-8 s in all). Before, the card showed the old
    status for up to 15 s, which looked as if the change did not work.
  - The Automations status line lists the devices switched on now, with their switch-off
    time in hours, minutes and seconds.
  - A rule has `actions`: up to 10 `{ deviceId, deviceName, switchCode, action: 'on'|'off' }`.
    On: switched off after `offAfterSec` without a person. Off: switched off once per episode
    and stays off (it also cancels a pending switch-off of that device). Outside the hours
    nothing is switched. A rule saved before `actions` existed shows "no device: Edit" and does
    nothing until it is edited.
  - Tuya names: a device shows `customName` (the name set in the app), else `name`, never the
    product name. A device with several switches gets each switch's name from
    `GET /v1.0/devices/{id}/multiple-names` (names set in the app; `identifier` matched to
    `switch_1` or `1`), else from the product model (`/v1.0/iot-03/devices/{id}/functions`,
    e.g. "Switch 1"), else the code. Labels: "Lamp", or "Hall switch: Stairs". A rule keeps
    the label it was saved with until it is edited. Not yet checked with the owner's devices.
  - Sidebar page **Automations** (`#/automations`, card "Person detection" + Rules) with sub
    pages **Detections** (`#/automations/detections`) and **Smart Devices**
    (`#/automations/devices`, card "Device service", field **Service**; one choice today,
    Tuya / Smart Life). The sidebar shows only **Automations** (`PAGES` `sub: true` pages
    are hidden there and keep their parent active); the three pages share a tab bar
    (`automationTabs()`: Rules, Detections, Smart Devices). Owner's request, 2026-12-07: these
    were Settings cards and a separate Detections page before (portal 1.3.6).
  - Defaults: detection off, AI processing CPU (GPU off), 2 frames per second, Video for AI
    sub-stream, AI model Standard (`DEFAULT_DETECTION` in `server/store.js`). A restored backup without these keys gets the
    defaults.
  - Data: `db.integrations.tuya` (Access Secret never sent to the browser; only its last 4
    characters), `db.detection`, `db.automations`, and devices switched on in `db.meta.devicesOn`
    (so a restart still switches them off). All of it is in the backup; the snapshots are not.
  - The detector knows no rules or keys. It polls `POST /api/internal/detector/config` every
    5 s and sends `POST /api/internal/detector/events` (person + JPEG). Both need
    `DETECTOR_TOKEN` and are refused (404) through the reverse proxy (`X-Forwarded-*`).
    The portal shortens long texts in the detector's report (e.g. a CUDA error) and never
    refuses the report for them; a refused report hid the GPU error on the owner's server.
  - The detector reads the sub-stream (`c<id>s`) when the camera has one, from MediaMTX RTSP
    (`:8554`, compose network only). With **Video for AI** = Main stream (`db.detection.stream
    = 'main'`) the config route gives the main path (`c<id>`); a changed path restarts that
    camera's worker.
  - **AI model** (`db.detection.model`): `standard` = `yolox_nano.onnx` (416 px), `large` =
    `yolox_s.onnx` (640 px, YOLOX 0.1.1rc0 release, SHA-256 checked in `fetch_model.py`). The
    detector takes the input size from the model. A changed model reloads at the next check
    (0.2 s later it reports it). Measured on the CPU in the cloud: Nano 15 ms, S 141 ms per
    frame. S found 3 of the smallest people (about 60 px tall in 1080p) at 30% where Nano found
    none; near people about the same. Same Pascal GPU image for both.
  - **Area detection (2026-12-06).** Owner asked for "cooking" (option 1: a stove area),
    then for any area (laundry, gate, parking) and vehicles. An automation has `trigger`:
    `'person'` (default; old rules have none) or `'area'`, with `object` (`'person'` |
    `'vehicle'`), `activity` (name shown, 1-30 characters, e.g. "Cooking", "Parked"),
    `zone` `{x, y, w, h}` (0-1 of the picture, drawn on the live picture in the dialog,
    `watchPicker` + `areaEditor` in `public/app.js`) and `stayAfterSec` (10-3600, default
    120). Rules made with the first build of this day (`trigger: 'cooking'`,
    `cookAfterSec`) were never released; no conversion.
    - The detector sends `persons: [[x1, y1, x2, y2, score, moving], ...]` and `vehicles:
      [[..., score, COCO class]]` (0-1; car 2, motorcycle 3, bus 5, truck 7; one NMS for
      all vehicle classes). `confidence` is the best moving person, 0 for a vehicle-only
      event (the portal accepts 0; person rules need > 0). Per camera it gets `zones`
      (drawn: orange; vehicles blue; persons yellow moving, grey still), `areas` (true
      when an area rule exists) and `vehicles` (true when a vehicle area exists). With
      `areas`, the model runs every 2 s (`AREA_EVERY`) without motion too, and events
      (every 2 s, not 5) carry still persons (confidence 0 when no one moves). Before
      this, a still person sent no event, so an area counted only when someone moved
      again: "Stays for 10 s" took much longer.
      Checked on a street photo (bus + people) with both models.
    - `server/automations.js`: a box is in the area when 25% of it is in it, or it
      covers 25% of the area (`inArea`, `overlap`: small areas such as a stove top).
      A moving person starts it; once it runs (gap < 2 min), a still person keeps it
      going. Vehicles need not move. `areaCheck(id)` keeps the last report per rule
      (seen, inside, moving, best overlap %, low = below the min. confidence);
      GET /api/automations returns it as `check`, shown as "Last check" in the rules table.
    - Portal 1.4.0: zones are `{ points: [[x, y], ...] }` (3-20 points, any shape);
      older `{x, y, w, h}` zones still work (`zonePoints` in `server/automations.js` and
      `public/app.js`, `zone_points` in the detector). `overlap` is exact (`clipToBox`,
      Sutherland-Hodgman, + `polyArea`). `object`: person | vehicle | car (COCO 2, 5, 7) |
      motorcycle (3) | cat (15, portal 1.4.1; the detector's `OTHERS` adds it to the "vehicles"
      list, so "any vehicle" lists its classes explicitly) (`OBJECTS`, `VEHICLE_CLASSES`). `motion`: `stay` (default) or `move`
      (counts at once, only moving boxes, `stayAfterSec` 0). Vehicles from the detector are
      `[x1, y1, x2, y2, score, class, moving]`; inside the portal `watched()` turns them into
      `[..., score, moving]` like persons. `areaEditor`: SVG dotted polygon, handles, Clear,
      Whole picture, Full screen (`.area-full`, keeps the video's aspect via `--ar`; Esc leaves
      it); the dialog gets `.area-wide` while an area is shown.
    - Portal 1.7.0: no Name field; `automationFields` sets `name` = activity (area) or
      "Person", plus "(camera)", on every save. Order: `POST /api/automations/order {ids}`
      (all ids, else 409) reorders `db.automations`; the engine runs them in that order.
      UI `ruleDrag(tbody)`: ⠿ handle, pointer listeners on window (moving a row drops a
      pointer capture), arrow keys; saves when let go.
      1.7.1 Copy: `automationDialog(a, true)` posts a new rule with `afterId` = the original;
      POST /api/automations splices it in below that rule.
      1.7.2 On tick after ⠿: `POST /api/automations/:id/enabled {enabled}` sets only
      `enabled`; the row gets class `rule-off` (dimmed). The State column is removed.
      1.7.3: the column header is "Enabled" (was "On").
    - Portal 1.7.4, detector (owner: parked car sometimes detected as moving): before, a
      vehicle moved when 2% of its box had pixel change. Now `vehicle_moves()` also needs
      the box centre to shift more than `VEHICLE_SHIFT` (0.1 of the box size) from every
      matching box (IoU >= 0.3) of the last `VEHICLE_MEMORY` (10 s). No earlier box = it
      just came in = pixel change is enough. Persons are unchanged.
    - Portal 1.8.0, Ends after (owner: make the 2 min a setting): area rules have
      `endAfterSec` (10-3600, default 120 when missing). `areaGap(a)` in automations.js;
      the running area keeps `c.gap` so `tick()` and the "ended: no one / no vehicle in the
      area for X" line use the rule's time. `AREA_GAP_MS` stays the default.
    - Portal 1.8.1 (owner: disabled rule but detection still happened): the engine already
      skipped disabled rules. Now person detections store `rule` (names of the enabled person
      rules that matched, shown on Detections), and `tick()` ends a running area of a
      disabled or deleted rule ("ended: rule disabled / rule deleted"). Devices it switched
      on still go off by their own time.
    - Portal 1.8.2 (owner: Stays for below 10 seconds): `stayAfterSec` 1-3600 (was 10-3600).
      Area cameras are checked every 2 s (`AREA_EVERY`), so 1-2 s counts at the 2nd check.
    - Portal 1.9.0 (owner: make AI check every 1 second): `AREA_EVERY` = 1.0 s (was 2.0),
      with `EVERY_SLACK` 0.1 s so a frame at 1 FPS that comes a little early still counts.
      Twice the model runs for area cameras; `DETECTOR_CPUS` (default 1.0) still caps it.
    - Portal 1.10.0 (owner: detector CPU and GPU in the dashboard): the detector's status
      (every `POLL_SECONDS`) adds `cpuPercent` (`CpuMeter`: process CPU time, all threads,
      % of one core), `cpuLimit` (cgroup cpu.max, else all cores) and, on the GPU,
      `gpuPercent`/`gpuMemUsed`/`gpuMemTotal` (nvidia-smi, whole card). The portal keeps
      numbers only (`detectorUsage`) in `status.usage` of GET /api/detection; the dashboard
      shows the tiles to admins when detection is on and the detector is online.
    - Portal 1.11.0 (owner: add GPU video decoding): `GpuVideo` runs ffmpeg `-hwaccel cuda`
      (ffprobe for the size, then `fps=N,scale=WxH`, raw BGR on a pipe); `CpuVideo` is the
      old OpenCV path. Used when the model is on the GPU and `ffmpeg -hwaccels` has cuda
      (GPU image only: Dockerfile installs Debian's ffmpeg when GPU=1). Falls back to the
      CPU per camera when no frame comes in 20 s or stderr shows a hwaccel failure (ffmpeg
      can go on in software after "Failed setup for format cuda"); `decodeError` stays until
      the worker restarts. Camera status has `decoder`/`decodeError`; the Automations status
      shows them. docker-compose.gpu.yml: capabilities [gpu, compute, utility, video] and
      NVIDIA_DRIVER_CAPABILITIES (video = NVDEC). Tested without a GPU only (the fallback,
      and the ffmpeg pipe without -hwaccel); not yet on a real NVIDIA GPU.
    - Portal 1.12.0 (owner: add GPU shrink): `GpuVideo` with `scale_cuda` (checked once
      with `has_filter`): `-hwaccel_output_format cuda`, `fps=N,scale_cuda=WxH:format=nv12,
      hwdownload,format=nv12`; `frame_size()` = at most `GPU_FRAME_WIDTH` (1280), even
      numbers. Boxes and areas are 0-1 of the frame, so the smaller frame changes nothing
      for the portal. Without scale_cuda: CPU `scale` to the same size.
    - Portal 1.13.0 (owner: DETECTOR_CPUS changeable on the Automations page): POST
      /api/detection/cpus writes `.update/request/detector-cpus` (the app's writable
      folder, like "Check for updates now"). New `scripts/host-requests.sh`, from cron every
      minute (remote-deploy.sh step 3d adds it, always, not only with updates): checks
      0.1-nproc, `set_env DETECTOR_CPUS`, `docker update --cpus` on the running detector
      (live, no restart), writes `.update/detector-cpus.json` (applied / saved / failed).
      GET /api/detection has `cpus` {limit, count, requested, last, canSet}; the detector
      reports `cpuCount` and reads `cpuLimit` from the cgroup at each status (it changes live).
      Tested here: the script in a temp folder with a real container (2.5 -> 1.5 cores live),
      bad values refused, and the form in a browser.
    - Portal 1.14.0 (owner: stream read CPU per camera on the dashboard; watch only the
      cameras that need rules): `detectorCameras(now)` in index.js (the config route) skips
      rules outside `inSchedule` now and 1 min ahead; `resting` (names) is in GET
      /api/detection. Detector: with ffmpeg in the image (GPU image), CPU decoding uses
      `FfmpegCpuVideo` (the GpuVideo pipe without -hwaccel, CPU shrink to 1280), so per
      camera `readCpu` = the ffmpeg process CPU from /proc/<pid>/stat between status reports.
      OpenCV decoding (CPU image) reports `readCpu` null: its codec threads cannot be told
      apart per camera, and ffmpeg in the CPU image would add 434 MB.
    - Portal 1.15.0 (owner: detector read GPU per camera): camera status `readGpu` {dec, sm}
      from one `nvidia-smi pmon -c 1 -s u` per status report (about 1 s, only while a camera
      decodes on the GPU; `parse_pmon` finds the columns by name). In a container the driver
      may report host PIDs, so `GpuVideo` starts GPU ffmpegs one at a time
      (`GPU_START_LOCK`) and learns `gpu_pid`: our PID if the driver lists it, else the one
      new PID on the GPU within `GPU_PID_WAIT` (10 s); none when unsure ("–"). Not yet
      checked on a real GPU.
    - Portal 1.16.0 (owner: AI model GPU use on the dashboard): `App.load_model` learns
      `ai_gpu_pid` once (the first GPU load, under `GPU_START_LOCK`, one warm-up run so the
      CUDA context exists; `learn_gpu_pid` shared with GpuVideo). pmon now `-s um` (adds
      `fb` MB). Status `aiGpuPercent`/`aiGpuMem` -> "AI model GPU" tile.
      Owner's server (Quadro P620, main stream, large model): GPU decoding failed for all 3
      cameras with "no picture in 20 s" and no ffmpeg message. ffmpeg now logs at warning
      level and the reason lists its last lines. Cause not found yet.
      After the update to 1.16.0 (detector restarted) the owner reports GPU decoding works.
      Likely a slow first start (CUDA kernel compile for scale_cuda on Pascal, 3 cameras at
      once) over FIRST_FRAME_SEC (20 s); a camera stays on the CPU until the worker restarts.
      Possible next step: retry GPU decoding after some minutes, or a longer first wait.
    - Portal 1.17.0 (owner's dashboard showed AI model GPU 0 MB, Stream read GPU 0%): on the
      owner's Quadro P620 (driver 580) `nvidia-smi pmon` lists no process (also on the host,
      no header lines), but `--query-compute-apps=pid,used_memory` works with host PIDs (the
      learned PIDs are right: AI 190 MiB, each ffmpeg 156 MiB). Now `gpu_process_usage` =
      memory per process + pmon where it works (`PMON_WORKS`, decided once; sm/dec None
      when not). `gpu_usage` adds `utilization.decoder` (whole card) -> `gpuDecPercent`.
    - Portal 1.18.0 (owner: retry the GPU after a failure, wait longer for the first
      picture): `GpuVideo.FIRST_FRAME_SEC` 60 (was 20). `CameraWorker.gpu_failed` sets
      `gpu_retry_at` = now + `GPU_RETRY_SEC` (300) * 2^(failures-1), at most 1 h; while on the
      CPU the frame loop breaks when the retry is due and opens the GPU again; the first GPU
      frame calls `gpu_works` (clears the error and the count). A failed retry leaves the
      camera without pictures up to 60 s. Status `gpuRetryIn` (s) -> the Automations warning.
    - Portal 1.6.0, rule days (owner: day, all day, weekday, weekend): `days` = array of
      0-6 (0 = Sunday, `Date.getDay()`), missing = every day. `inSchedule(a, date)` in
      automations.js = `inHours` + day; an overnight range (19:00-07:00) after midnight counts
      for the previous day. All day = From and To both 00:00.
      UI: `schedulePicker` (days select + day buttons + hours select + From/To), `daysText`.
      1.6.1: `HOUR_PRESETS` All day 00:00-00:00, Day 07:00-19:00, Night 19:00-07:00 (fixed
      times, no sunrise/sunset); stored as plain from/to, `hoursText` names them.
    - Portal 1.5.0, "when empty" (owner: switch the air conditioner off when no one is in
      the room): device `action: 'offEmpty'`, scene `when: 'empty'`, area rules only
      (`automationFields` refuses them on person rules). `empties` Map per rule
      `{ lastIn, fired, retryAt }`: `areaEvent` re-arms it when anything of the rule's kind is
      in the area (moving or still); `emptyTick` (in `tick`, every 2 s) fires once when empty
      for `offAfterSec` (0 → 300) inside the hours; failures retry every 30 s. Not watched
      (`watching(cameraId)` from index.js: detector online and the camera `running`, or
      detection off) holds the timer. `runActions` skips these actions. `areaCheck` adds
      `emptySince`, `switchedOff` ("Empty for …" in the rules table). State in memory: a
      restart starts the time again. After `stayAfterSec` it is one detection
      (`kind: 'area'`, `activity`, `object`, `rule`, `count` = most in the area). The area
      empty for 2 min (`AREA_GAP_MS`) ends it ("<activity> ended"). Devices: same On/Off
      and hours as person rules; the detection is recorded outside the hours too. State
      in memory (`areasNow()`, shown on the Automations page): a restart forgets it.
    - Detections have `count` and `object` (entries from before: 1, person).
    - An automation may have no device (`actions: []`): it only records. The dialog opens
      without Tuya set up. Old rules without `actions` still show "no device: Edit".
    - The model sees people and vehicles only, not actions. Option 2 (a vision-language
      model on a snapshot, GPU) was offered and not chosen.
    - Tested with fake events and in the browser (area drawn, saved, detections shown);
      not yet with the owner's cameras.
  - **Tap-to-Run scenes (2026-12-06).** Owner asked to use Tuya automations; chosen:
    Gundil runs app scenes (the other direction, Tuya devices starting Gundil, needs Tuya's
    message service and was not built). An action can be `{ type: 'scene', sceneId,
    homeId, api: 'v2' | 'v1', sceneName }`; it runs once per episode (`runSceneOnce`, again
    at the next event after a failure). `server/tuya.js`: `homes()` = `GET
    /v1.0/users/{uid}/homes` (with a UID), else `GET /v2.0/cloud/space/child` (project
    spaces), else the `owner_id` of the devices; `scenes()` = `GET
    /v2.0/cloud/scene/rule?space_id=..&type=scene` (fields id, name, status), else `GET
    /v1.1/homes/{id}/scenes` (scene_id, name, enabled); `runScene()` = `POST
    /v2.0/cloud/scene/rule/{id}/actions/trigger` (result true/false) or `POST
    /v1.0/homes/{home}/scenes/{id}/trigger`. The v2.0 list and trigger are from Tuya's
    docs (2026); the uid→homes path, the v1 paths and whether a space is the app's home are
    NOT confirmed in the docs: not yet tried with the owner's project. Routes: `GET
    /api/tuya/scenes` (cache 60 s), `POST /api/tuya/scenes/:id/run`. UI: Smart devices →
    "Show scenes" (Run), automation rows "Scene: ..." (optgroup) with "Run".
  - **Bug in portal 1.2.0-1.3.0 detector (owner, 2026-12-07: "person detection, stays,
    vehicle not working").** The new person/vehicle boxes were numpy float32; `json.dumps`
    raised TypeError, which was not caught, so each camera thread stopped at the first
    person: no detection at all. Fixed: plain floats in `detect_all` and `persons_json`,
    TypeError caught in `send_event`, and a failed report never stops the camera. Tests
    now use numpy numbers and the real model; checked end to end (real model on a street
    photo → running portal → a person detection with 3 people and a "Parked" vehicle
    area). Lesson: test the detector's report with the real model's output types.
  - A person is reported only when the person box also moves. One event per camera at most
    every 5 s. An episode ends after 60 s without a person; each episode is one detection.
  - GPU set-up steps for the owner (driver, NVIDIA Container Toolkit, `DETECTOR_GPU=1`, Settings):
    README, section Enable the NVIDIA GPU.
  - GPU image: `onnxruntime-gpu` 1.22.0 + `nvidia-cudnn-cu12` 9.10.2.21 (CUDA 12), for Pascal
    and newer. The owner's Quadro P620 (Pascal, sm_61) failed with 1.32.0 (CUDA 13:
    "CUBLAS failure 8: the function requires an architectural feature absent from the
    device"). ONNX Runtime 1.27+ needs CUDA 13; cuDNN 9.11+ drops Pascal. 1.22.0's CUDA
    library has kernels for sm_60-sm_90 + PTX (checked in its fatbin); its packages install and
    `preload_dlls()` loads the CUDA libraries (checked without a GPU). Not yet tested on the
    owner's GPU.
  - GPU: `DETECTOR_GPU=1` builds the image with `onnxruntime-gpu` and adds
    `docker-compose.gpu.yml` (through `COMPOSE_FILE` in `.env`). The admin then chooses GPU in
    Settings; the portal allows it only when the detector reports a GPU. Without one, the
    detector runs on the CPU and reports why.
- **ONVIF** (`server/onvif.js`, a Node port of the Gundil Intercom `onvif.dart`).
  - SOAP over plain HTTP with a fixed Content-Length and `Connection: close` (small camera
    web servers hang up on chunked requests), WS-Security password digest with the camera's
    clock (`GetSystemDateAndTime`).
  - The camera names its LAN address in `XAddr`; the client uses the same path on the host
    and port the portal reaches (as in Intercom 1.12.6).
  - Pan & tilt: `RelativeMove` (step 0.1); when the camera refuses it (Tapo), `ContinuousMove`
    (speed 0.5) for 300 ms, then `Stop`. Moves of one camera run one after another.
    Tapo pan is reversed: `reversePan`, ticked by **Find streams** when the maker is TP-Link.
  - Camera fields: `ptz`, `onvifPort` (default 2020), `reversePan`. Host and login come from
    the main RTSP URL (Tapo: the camera account). Connections are kept per camera id
    (`forCamera`), a new one when the URL or port changes.
  - Routes: `POST /api/onvif/streams` (operator; host, port, login → streams biggest first,
    with login, `ptz`, maker, model, `reversePan`); `POST /api/cameras/:id/ptz` (`{x, y}` in
    -1/0/1; every account with live view of the camera). Viewers get `ptz` in the camera list.
  - Sound already plays through WebRTC when the camera sends G.711 or Opus (Tapo: G.711).
  - Tested with a fake Tapo-like camera (`server/tests/onvif.test.js`), not yet with the
    owner's Tapo.
- **Automatic portal updates (2026-12-06)**: `scripts/self-update.sh --cron` on the server,
  every minute from cron (line tagged `# gundil-nvr-self-update`). It exits at once unless
  `.update/request/now` exists (the Settings button) or `status.json` is older than 59 min.
  A request also deletes `failed-version` (try again). `.update/request` is chmod 777 and
  mounted read-write into the app at `/update-request` (the app user is not the host user);
  `POST /api/portal-update` (admin) writes `now` and logs "Asked for a portal update". The
  Settings card polls every 5 s after a click, shows "The portal is restarting" while the
  API is down, and reloads when the version changed.
  Owner's choices: releases are tags `portal-v<version>` (version = `package.json`, now 1.3.1 (Tap-to-Run scenes, detector fix; not released yet); `portal-v1.1.0` released 2026-12-06 from 1408a05, `portal-v1.2.0` (area detection, remember this device, app 1.3) from 11d9aac);
  install at once; read-only GitHub deploy key; recorders update automatically after.
  - `.env`: `UPDATE_REPO` (SSH URL; `scripts/deploy.sh` passes `--update-repo` from the local
    git remote; `off` = no updates), `UPDATE_KEY` (default `~/.ssh/gundil-nvr-update`, made by
    `remote-deploy.sh` step 3c, which prints the .pub to add in GitHub → Deploy keys when
    `git ls-remote` fails). Needs git, cron and ssh-keygen on the server (warnings only).
  - The script runs from a copy (`.update/self-update-run.sh`; it replaces itself), `flock`
    on `.update/lock`, `git ls-remote` for the newest tag (`sort -V`), fetch `--depth 1` into
    `.update/repo.git`, `git archive` to `.update/new`, checks package.json version, saves the
    current files to `.update/previous.tar.gz` (not .env, data, backups, .update), copies the
    release over the folder and runs `remote-deploy.sh` (log `.update/deploy.log`). On failure:
    restores the tarball, deploys again (`rollback.log`), writes `.update/failed-version` (that
    version is not tried again; a newer one is). Files deleted in a release stay (as with
    `deploy.sh`). Data volume: no migration; a rollback keeps data written by the new version.
  - `.update/status.json` {state ok|available|updating|failed|error|off, message, current,
    latest, checkedAt}; mounted read-only into the app at `/update` (`docker-compose.yml`);
    `GET /api/portal-update` (admin) → Settings card "Portal updates".
  - Release: `.github/workflows/portal-release.yml` (workflow_dispatch, GitHub-hosted runner `ubuntu-latest`)
    makes tag + release `portal-v<package.json version>`, refuses an existing one. Raise the
    version in `package.json` first. The cloud session starts it through the API.
  - Tests: `server/tests/self-update.test.js` (local bare repo in place of GitHub: install,
    `--check`, rollback, no retry of a failed version, off).
- **Bandwidth (portal 1.20.0-rc.6, 2026-12-15).** Owner: "reduce bandwith for live view
  and recording". Live: `liveQuality()` / `liveStream(cam, single)` in `public/app.js`;
  pref `camwall.liveQuality` = auto | saver | best (Live View toolbar select). Auto: sub in
  grids of 2+ and when `navigator.connection` is saveData or cellular; main in single view
  and the camera dialog. `Player.setStream()` changes stream; a sub tile in auto changes to
  main at digital zoom >= 2 and back at 1. Recording: camera field `recordStream`
  (main | sub, admins only); `recorder-sync.js` `recordUrl()` sends `subUrl` to the recorder
  when `sub` and a sub URL exist. No recorder change. Connect on demand was already the
  default. Test: `server/tests/recorder-sync.test.js`. Not tested with real cameras.
- **Cat reported as a person (portal 1.21.0-rc.2, 2027-01-01).** Owner: "Sometimes a cat
  detected as a person". `detector/detector.py`: `PersonModel.is_animal(frame, box)` runs the
  model again on an enlarged crop (`LOOK_CROP` 2 x the box). The box is dropped when an animal
  (COCO 14-23) scores >= `LOOK_SCORE` (0.3) and more than "person" there. `Analyzer.
  without_animals()` calls it for at most `LOOK_MAX` (4) boxes per frame, best first; a
  confirmed person is not checked again for `LOOK_MEMORY` (10 s). Big boxes get no second look.
  - Comparing cat and person scores in the first run does NOT work: the false "person" boxes
    have almost no cat score there (measured).
  - Measured on COCO val2017 photos (plain, and shrunk to 0.25-0.5, grey and dim). Standard
    model: removed 48 of 87 false animal boxes at 30% (9 of 21 at 60%), and 0 of 390 persons.
    Large model: removed 5 of 8, and 1 of 69 persons (none at 60%). The large model makes
    far fewer such errors. So some cats still pass: advise AI model Large or a higher minimum
    confidence. Risk: a crawling person could be taken for an animal (not measured).
  - Cost: up to 4 more model runs per frame with new persons. Not tested with the owner's
    cameras. Possible next step: need two scans in a row before an event (slower alarm).
- **Detection picture zoom (portal 1.21.0-rc.1, 2026-12-27).** Owner: "Images at detection
  page can zoom in, zoom out and enlarge using zoom button or gesture". `detectionsView`
  `show(e)`: the picture is in `.snap-box` with `zoomPad` (always shown) and `digitalZoom`
  (the live view's zoom: wheel, pinch, drag, 1-8x). **Enlarge** / double-click toggles
  `dialog.snapshot.big` (full screen, `object-fit: contain`) and resets the zoom. Checked in a
  browser with a fake detection (buttons, drag, Enlarge, pinch by touch events).
- **App's own warning tone (portal 1.20.0-rc.11, app 1.6.0-rc.5, 2026-12-25).** Owner: "Not
  from android's sound picker. Give your own unique sound", chose sample C ("Make such
  warning sound"). `res/raw/gundil_alarm.ogg` (12 KB), made by
  `android/tools/make-alarm-sound.py` + ffmpeg libvorbis. New channel id `alarm-warning`
  with `setSound(android.resource://…/raw, USAGE_NOTIFICATION_EVENT)`; channels `alarm` and
  `alarm-notification` are deleted (a channel's sound cannot change: a new sound needs a new
  id). Android 7: `setSound()` on the notification. The rc.4 picker (`alarmsSound`,
  `onActivityResult`, pref `alarmSound`, "Notification sound" button) is removed.
  Not tested on a real phone.
- **Custom notification sound (portal 1.20.0-rc.10, app 1.6.0-rc.4, 2026-12-25; replaced by rc.5).**
  Owner: "Can make custom notification sound?". Bridge `alarmsSound()` in MainActivity:
  Android 8+ opens `ACTION_CHANNEL_NOTIFICATION_SETTINGS` for channel `alarm-notification`
  (an app cannot change a channel's sound after creation; the person chooses it there,
  own files where the phone offers them). Android 7: `RingtoneManager.ACTION_RINGTONE_PICKER`
  with `onActivityResult` (REQ_SOUND), saved as pref `alarmSound` ("" = silent) and used
  with `setSound` in `showAlarm`. `AlarmService.sound()` / `soundName()`; `state()` adds
  `sound`. The portal dialog shows "Sound: …" and a "Notification sound" button when the
  app has the bridge. Not tested on a real phone.
- **Picture turn (portal 1.20.0-rc.8, 2026-12-20).** Owner: "Cameras can do any
  orientation". Camera fields `rotation` (0 | 90 | 180 | 270, clockwise) and `mirror`
  (operators and admins; viewers get them in the camera list). Order: mirror first, then
  turn, the same everywhere: CSS `rotate(r) scaleX(-1)` (`orientVideo()` in `public/app.js`),
  `orient()` in `detector/detector.py` (np.rot90 right after each frame is read, so AI,
  motion, snapshots and areas use the upright picture), and `shownPoint()` / `rawPoint()` /
  `turnZone()` in `server/automations.js`. Areas are kept in the upright picture; on a turn
  change, PUT /api/cameras moves the camera's rule areas (`turnZone`). Tiles: a `.view`
  wrapper takes the digital zoom, the video inside takes the turn. Area stage: aspect from
  `shownRatio()`. Recordings are not turned (recorder plays the camera picture). Tests:
  automations.test.js (points), detector OrientTests (same corners). Checked in a browser
  with a test pattern; not with real cameras or the real detector.
  Pan & tilt (rc.9): `onvif.cameraDirection(x, y, {rotation, mirror})` maps the screen
  direction (x right, y up) to the motors before `move()`; `reversePan` still applies after
  it, inside `Camera.move`. Test in onvif.test.js. Not tested on a real camera.
- **Tile scroll (portal 1.20.0-rc.7, 2026-12-15).** Owner: could not slide up and down on
  camera tiles. Cause: `.tile:not(.blank){touch-action:none}` from rc.5. Now `pan-x pan-y`
  (one finger scrolls the page), `.tile.zoomed{touch-action:none}` (one finger drags the
  zoomed picture), and a non-passive `touchmove` in `digitalZoom` stops the scroll while two
  fingers touch (pinch). Checked with touch events on an emulated Pixel 7: scroll and pinch work.
- **Zoom (portal 1.20.0-rc.5, 2026-12-13).** Owner: "Can zoom in and zoom out
  camera", "Also use finger gestures to zoom in, zoom out, drag and move".
  - `public/app.js` `digitalZoom(box, video, onChange)`: CSS transform on the tile's video
    (`translate + scale`, origin 0 0, 1-8×, clamped so the picture fills the tile). Wheel
    zooms at the pointer; pointer events: two pointers pinch, one pointer drags when zoomed;
    a drag or pinch swallows the next click/dblclick (the wall's double-click focus).
    `.tile { touch-action: none }`. `zoomPad`: magnifier tool button, − / level / + / 1×
    (shown while zoomed).
  - Optical: `onvif.Camera.zoom(z)` (RelativeMove `tt:Zoom`, else ContinuousMove + Stop Zoom;
    a refusal → `noZoom`, "This camera has no optical zoom"). `POST /api/cameras/:id/ptz`
    takes `{ zoom: 1|-1 }`. Pan & tilt pad: "Lens − / +" row, hidden after that message.
  - Tests: `server/tests/onvif.test.js` (zoom). Page checked with synthetic touch pointers.
- **Automatic recorder updates**: `server/recorder-autoupdate.js`, started in `index.js`
  (`recorderUpdates`). Every 10 min (first 1 min after start), one recorder at a time: GET
  `/api/info`; another build → `recorders.pushUpdate` (as the Update button). Waits 1 h after
  an error or offline, 6 h when the recorder cannot be updated (old version, key without
  updates, not under its service). A build that failed/rolled back on a recorder is not pushed
  to it again until the portal ships another build. Setting `autoUpdateRecorders` (default
  true, Settings checkbox). Activity: user "automatic", "Updated recorder software" /
  "Recorder update failed". Tests: `server/tests/recorder-autoupdate.test.js`.
- **Fingerprint sign-in (passkeys, WebAuthn)**: `server/webauthn.js` (no deps: small CBOR
  decoder, authenticator data, COSE key → SPKI, ES256/EdDSA/RS256 checks, one-time 2-minute
  challenges). No attestation check (`attestation: 'none'`); user verification required;
  discoverable keys (sign-in without a username).
  - Stored in `user.passkeys[]`: `{id, name, rpId, publicKey (SPKI base64), alg, counter,
    created, lastUsed}`. The `rpId` is the request's host name; `origin` is
    `https://<Host>` (via `X-Forwarded-Proto` with `TRUST_PROXY`). IP addresses are allowed
    (browsers refuse them; the Android app uses them); http only on `localhost`.
  - Routes: `GET/POST /api/passkeys`, `POST /api/passkeys/options`, `DELETE
    /api/passkeys/:id` (own), `DELETE /api/users/:id/passkeys` (admin, lost phone),
    `POST /api/login/passkey/options` and `/api/login/passkey` (public, same failure throttle
    as the password). `publicUser` gives the count (`passkeys`). Sign-in goes through
    `startSession()`, as the password does; activity "Signed in", detail "Fingerprint (name)".
  - Page: sidebar button "Fingerprint sign-in" (`passkeysDialog()`), sign-in page button
    "Sign in with fingerprint", Users chip "fingerprint ×N" and "Remove fingerprints".
  - Tested: `server/tests/webauthn.test.js` (software authenticator), and Chromium with a
    virtual authenticator on `http://localhost` (add, sign out, sign in, activity, the IP
    message). Not tested on a real phone. Chrome also refuses WebAuthn while a certificate
    warning shows: the owner needs a name (e.g. `nvr.lan`) and the local CA installed.
- **Automatic HTTPS (Caddy)**: `Caddyfile` + `docker-compose.https.yml` (image
  `caddy:2.11.9-alpine`, `network_mode: host` on ports 80, 443 TCP and 443 UDP, volumes
  `caddy_data` and `caddy_config`). Caddy proxies to `APP_UPSTREAM`
  (`HTTP_BIND:HTTP_PORT`, the app's published port).
  - On when `.env` has `HTTPS_DOMAIN` (`--https-domain`) or `LOCAL_HOSTS` (`--local-hosts`,
    spaces between; Caddy needs "a b", it refuses "a,b"). Domain: Let's Encrypt. Local
    hosts: `tls internal` (Caddy's own CA; the browser warns once). With a domain and no
    `LOCAL_HOSTS`, the deploy fills in the private IPv4 of the default-route interface
    (`ip -4 route get 1.1.1.1`; not Docker's bridge or a VPN). The deploy adds both to
    `PUBLIC_HOST` (comma list, MediaMTX `webrtcAdditionalHosts`) so video plays on every
    address.
  - Caddy needs a value for every site address and does not apply `{$VAR:default}` to an empty
    variable: `docker-compose.https.yml` gives the defaults (`localhost`, `127.0.0.1`). The
    catch-all redirect uses `{env.HTTPS_DOMAIN}`, or `{host}` when it is `localhost` (a Caddy
    `expression` matcher); no braces in compose defaults.
  - The port check skips this portal's own Caddy, found by its compose labels
    (`com.docker.compose.project`/`service=caddy`), and names anything else on 80/443 (Docker
    containers, and the program when run as root).
  - 2026-12-05, owner's server: the `--local-hosts` deploy stopped with "Port 80 or 443 is used
    by another program", but it was the portal's own Caddy. Cause: commit 2ae00d6 put
    `volumes:` inside the app's `environment:` in `docker-compose.https.yml`; `compose ps`
    failed (error hidden), so the check did not see its own Caddy. Fixed, and
    `server/tests/compose.test.js` checks the block structure of every compose file.
  - 2026-12-05, owner's server: `https://<LAN IP>` gave ERR_SSL_PROTOCOL_ERROR. Cause: a
    browser sends no SNI for an IP; Caddy then picks the certificate by the local address of
    the connection, which was the container's bridge address, so TLS failed with "internal
    error". Fixed with host networking for Caddy. Reproduced and checked with curl (no SNI):
    bridge fails, host gives the IP certificate.
  - Microphone: a browser gives `getUserMedia` only to a secure context. Checked in Chromium:
    `http://nvr.lan` is not one (no `navigator.mediaDevices`); `https://nvr.lan` with Caddy's
    own certificate, warning accepted, is one, and talking reached the fake Tapo.
  - Local certificate download: Caddy keeps `pki/` readable by root only (dirs 0700, files
    0600), and the app runs as `node`. `caddy-run.sh` (Caddy's entrypoint) starts Caddy and
    every 10 s copies `root.crt` (public) with mode 644 to the `caddy_ca` volume; the app
    mounts it read-only at `/caddy-ca` and reads `LOCAL_CA` (`/caddy-ca/root.crt`, valid 10
    years). The app no longer mounts `caddy_data`. 2026-12-06, owner's phone: the Android app
    said "offers no local certificate"; this was the cause (Settings "Download certificate"
    also failed). Checked: a uid-1000 container reads the copy; curl trusting only that root
    reaches `https://<IP>`; `docker stop` takes 0.1 s.
    Public routes `GET /api/https/local-ca` (available, SHA-256 fingerprint, validTo, domain)
    and `/api/https/local-ca.crt`. The sign-in page shows "Stop the browser warning" when the
    host is not `HTTPS_DOMAIN`; Settings has the card "HTTPS on the local network" with the
    install steps (`caSteps()`). The text warns: install only on your own devices (the root
    is not name-constrained).
  - HSTS only on the domain: with HSTS, browsers refuse to pass the warning of the local
    certificate.
    `remote-deploy.sh` builds `COMPOSE_FILE` from `DETECTOR_GPU` and `HTTPS_DOMAIN`, stops when
    another program listens on port 80 or 443, and after the start waits up to 90 s for a
    valid certificate (`curl --resolve` to 127.0.0.1); without one it warns and lists the DNS
    and port checks.
  - HTTP to HTTPS: Caddy redirects the domain and each local host to itself (its automatic
    redirect, 308), and any other name or IP on port 80 (`http://` catch-all, 301 to the domain, or to the same
    address without a domain). The app gets
    `HTTPS_DOMAIN` too and redirects page requests (not `/api/`) that did not come through
    Caddy as HTTPS (`X-Forwarded-Proto`), e.g. port 3000 with `HTTP_BIND=0.0.0.0`. `/api/`
    stays on plain HTTP for the detector and the deploy check.
  - The override sets `COOKIE_SECURE=1` and `TRUST_PROXY=1` for the app. Caddy sets
    `X-Forwarded-For`/`-Proto`, so the internal detector routes stay refused (404) through it.
  - Checked in the cloud: `caddy validate`; Caddy (host network, `HTTPS_DOMAIN=localhost`,
    its own CA) in front of the portal: 308 to HTTPS, HSTS, `Secure` cookie, internal route 404;
    with `LOCAL_HOSTS` (an IP and a name): HTTPS on each, HTTP to the same address, other names
    to the domain. The deploy's address logic was run on sample `.env` files.
    The full compose build was not run (Docker Hub rate limit); not yet run on the owner's
    server.
- **Two-way audio (Tapo)** (`server/tapo-talk.js`, a Node port of Intercom `tapo_client.dart`,
  which follows go2rtc `pkg/tapo`, MIT).
  - Not ONVIF: the Tapo stream port 8800, `POST /stream` with HTTP digest as `admin` and the
    TP-Link account (cloud) password (upper-hex MD5, or SHA-256 when the challenge has
    `encrypt_type="3"`). Then the JSON part `{"talk":{"mode":"aec"}}` gives a session id, and
    the audio goes as `audio/mp2t` parts (`X-If-Encrypt: 0`, `X-Session-Id`): A-law 8 kHz in
    MPEG-TS, stream type 0x90. Boundaries: `----client-stream-boundary--` out,
    `----device-stream-boundary--` in. JSON answers may be AES-128-CBC
    (key `md5(nonce:password)`, IV `md5(username:nonce)`).
  - Browser: `public/talk-worklet.js` (AudioWorklet) averages the microphone down to 8 kHz and
    encodes A-law (same table as the Intercom); the page posts the bytes every 100 ms to
    `POST /api/talk/:talkId` (keeps at most 1 s queued). Start `POST /api/cameras/:id/talk`,
    end `DELETE /api/talk/:talkId`; the portal ends a talk after 10 s without a chunk, when the
    camera hangs up, or when the camera is edited or deleted. HTTP posts, not WebSocket, so
    any reverse proxy (Caddy, nginx) needs no WebSocket set-up.
  - Camera fields: `talk`, `tapoPassword` (never sent to any browser: `camPublic()` gives
    `hasTapoPassword`; empty on edit keeps it), `talkPort` (8800). Host: the main RTSP URL.
  - One talker per camera (409 for another user). Activity: "Talked through camera", seconds.
  - Tested with a fake Tapo (`server/tests/tapo-talk.test.js`) and Chromium's fake
    microphone; not yet with the owner's Tapo.
- **Logo and icon** (Settings → Logo and icon, admins; `server/branding.js`).
  - The browser makes the PNG files (canvas): logo at most 1024×256 and 400 KB, icon
    256×256, phone icon 180×180. SVG is drawn to PNG first, so the portal never serves an
    uploaded SVG. The portal checks the PNG signature and the IHDR size.
  - Kept in `db.branding` (`logo`, `icon`, `touch` as base64, `showName`, `updatedAt`), so the
    backup has them.
  - Public routes (the sign-in page needs them): `GET /api/branding` and
    `/api/branding/logo|icon|touch-icon` (custom PNG, else the Gundil file from
    `public/img/`; ETag + `no-cache`). `index.html` points its icons there; `applyIcons()`
    adds `?v=updatedAt` after a change.
  - The page CSP allows `img-src data: blob:` for the previews.
- **Login page.** The password field has an eye button (`passwordWithEye()` in `public/app.js`)
  that shows or hides the password. Only on the login page.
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

Portal unit tests (Tuya signing, automation rules, `.env` settings; 15, all pass). `env.test.js`
checks that every setting docker compose or the deploy scripts read is in `.env.example` and in
the README's Configuration table:

```bash
node --test server/tests/*.test.js
```

Detector unit tests (50, all pass). They need `pip install -r requirements.txt
onnxruntime==1.32.0` and the model (`python fetch_model.py model`); the person tests also need
`TEST_PERSON_IMAGE` and `TEST_PERSON_VIDEO` (OpenCV's `messi5.jpg` and `vtest.avi`), the cat
test `TEST_CAT_IMAGE` (Caffe's `examples/images/cat.jpg`):

```bash
cd detector && python3 -m unittest discover -s tests
```

- Tuya without a real account: set `TUYA_BASE=http://127.0.0.1:<port>` to a fake server.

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
- `.github/workflows/recorder-release.yml` runs it on a GitHub-hosted runner (`ubuntu-latest`,
  installs NSIS first) and publishes a GitHub release. Not run there yet: the next recorder
  release is its first run on GitHub's runner.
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
- It stops before the build when the server has less than 1500 MB of memory free (RAM + swap,
  from `/proc/meminfo`). The portal and detector images build at the same time. The detector image needs about 650 MB
  (about 2 GB more with `DETECTOR_GPU=1`).
- It adds settings that are new in `.env.example` (with their comments and defaults) to an
  existing `.env`; it never changes existing lines. Example: `DETECTOR_GPU` on servers set up
  before person detection.
- It creates `DETECTOR_TOKEN` in `.env` once. With `DETECTOR_GPU=1` it sets `COMPOSE_FILE` to
  add `docker-compose.gpu.yml`, and stops when Docker has no `nvidia` runtime (NVIDIA
  Container Toolkit missing).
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

**Portal releases:** newest production: `portal-v1.20.0` and `android-v1.6.0` (versionCode 16), 2026-12-25, owner asked. They conclude `portal-v1.20.0-rc.1` to `-rc.11` and `android-v1.6.0-rc.1` to `-rc.5` (power, notification sound, Ends after from 1 s, off hours and Wi-Fi beat, zoom, bandwidth, tile scroll, picture turn, pan & tilt with the turn, the app's own warning tone). Notes in `releases.md`. Open pre-releases: `portal-v1.21.0-rc.1` (2026-12-27; detection pictures: zoom buttons, wheel, pinch, drag, Enlarge), `portal-v1.21.0-rc.2` (2027-01-01; second look: a cat is not a person). Next: `1.21.0-rc.3` (portal), `1.6.1-rc.1` / `1.7.0-rc.1` (app). Before: `portal-v1.19.0` and `android-v1.5.0` (versionCode 10), 2026-12-11 (alarm notifications). Before: `portal-v1.18.0` is published (2026-12-10; GPU decoding retried after a failure, 60 s first wait). `portal-v1.17.0`: GPU memory per program, card decoder %. `portal-v1.16.0`: AI model GPU tile, ffmpeg messages on a GPU decoding failure. `portal-v1.15.0`: stream read GPU per camera. `portal-v1.14.0`: stream read CPU per camera, cameras watched only in their rules' hours. `portal-v1.13.0`: Detector CPU cores on the Automations page. `portal-v1.12.0`: GPU shrink. `portal-v1.11.0`: GPU video decoding. `portal-v1.10.0`: detector CPU and GPU on the dashboard. `portal-v1.9.0`: area AI every 1 s. `portal-v1.8.2`: Stays for from 1 s. `portal-v1.8.1`: rule name on detections, disabled rule ends its area. `portal-v1.8.0`: Ends after for area rules. `portal-v1.7.4`: parked car not moving. `portal-v1.7.3`: Enabled tick name. `portal-v1.7.2`: enable tick in the rules table. `portal-v1.7.1`: Copy a rule. `portal-v1.7.0`: no rule name, drag to reorder rules. `portal-v1.6.1`: rule hours All day / Day / Night / Choose hours. `portal-v1.6.0`: rule days (weekdays, weekend, chosen days). `portal-v1.5.0`: Off when empty. `portal-v1.4.2`: "A Person" label. `portal-v1.4.1`: cat areas. `portal-v1.4.0`: any-shape areas, cars and motorcycles, moves in an area, full-screen marking. `portal-v1.3.7`: sidebar shows only Automations. `portal-v1.3.6`: Automations page with sub pages. `portal-v1.3.5` and `android-v1.4`: fingerprint button only in the app, with a fingerprint or face. `portal-v1.3.4`: switch off after 0 = never. `portal-v1.3.3`: area cameras every 2 s. `portal-v1.3.2`: scenes, detector fix,
grouped log filter, area fix. 1.3.0 and 1.3.1 were never released.

**Recorder releases:**
- `recorder-v1.0.0` is published on GitHub (2026-12-04): Linux, OpenWrt and Windows packages
  and `SHA256SUMS`, built by the self-hosted runner. The checksums match, the packages hold no
  old product names, and they have the new logo.
- A cloud session cannot create or delete releases or tags (the GitHub proxy refuses). It can
  read releases and workflow runs.

**Person detection and Tuya devices (2026-12-05):** done. Any Tuya device with an on/off
switch works (light, plug, fan, ...).
- Tested in a cloud session: the detector image builds; with MediaMTX serving a video of
  people walking, it reported people, the portal switched a device on and off through a fake
  Tuya server, and the Detections page showed the snapshot. Turning detection off stopped the
  camera and switched the device off. Tuya signing matches Tuya's documented examples.
- Not tested: a real Tuya account and device, a real camera, an NVIDIA GPU. The owner sets up
  the Tuya project (README, section Person detection and smart devices).

**Fingerprint sign-in (2026-12-06):** done. In a browser it needs a name, not `192.168.70.2`
(router DNS `nvr.lan`, `--local-hosts "192.168.70.2 nvr.lan"`, local CA installed). The
Android app works on the IP address.

**Android app (2026-12-06):** version 1.3 (versionCode 7; Android 7+; self update every hour). Releases: `android-v1.0` (versionCode 4), `android-v1.1`, `android-v1.2` and `android-v1.3`, `public/download/gundil-nvr.apk`
(88 KB). Signed with the owner's release key (`CN=Gundil NVR`, certificate SHA-256
`006e0eff3920c7ed9640e07d215ccfc634c8f5b20d872d5f20ccb8cc1547a7b1`). The keystore and password
are NOT in git: the owner keeps them. A later session needs them from the owner to build an
update. Tested on the owner's phone (sign-in, fingerprint) on 2026-12-06.
Release: `.github/workflows/android-release.yml` (GitHub-hosted runner) publishes the committed
APK as `android-v<versionName>` (`Gundil-NVR-<version>.apk` + `SHA256SUMS`, not marked latest)
when a push to `main` changes the APK, on a tag `android-v*`, or by hand. It skips a version
that has a release already. A cloud session cannot create releases itself.

**Portal deploy:** the portal on the owner's server does not run this version yet. The owner
runs `scripts/deploy.sh user@server`.

**Not yet tested on real machines:**
- **Windows setup.** The port page, the busy-port check and stopping a stuck service.
- **Remote uninstall.** Linux, OpenWrt and Windows.
- **Static ffmpeg through the portal.** On real routers, and the Docker image build.
- **Backup with real recorders.**

**Owner's server:**
- The first deploy with the person detector failed: the detector build was killed (exit code
  137, out of memory) on 2026-12-05. The owner adds RAM to the server and deploys again.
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
