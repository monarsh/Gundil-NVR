<img src="public/img/gundil-icon.svg" alt="Gundil" width="96">

# Gundil NVR

Watch many RTSP cameras in a web browser over WebRTC, with a dashboard for
admins, operators and viewers.

- **RTSP in, WebRTC out, no transcoding.** [MediaMTX](https://github.com/bluenviron/mediamtx)
  pulls each camera over RTSP and forwards the same encoded video and audio
  packets over WebRTC. The server never decodes or encodes, so CPU use stays
  low and no GPU is needed.
- **Sites (groups).** Each site holds up to 64 cameras.
- **Live wall.** 1x1, 2x2, 3x2, 3x3, 4x3, 4x4, 5x5, 6x6 and 7x7 layouts (columns x rows) with
  paging, auto-rotate, fullscreen, and double-click to enlarge one camera.
- **Activity log.** Sign-ins (including failed ones), live viewing and every
  change to sites, cameras, users and settings are recorded with the user
  and time. Only admins can read or clear it. The newest 5000 entries are
  kept in `data/activity.log`.
- **Idle sign-out.** Users are signed out after 30 minutes without mouse,
  keyboard or touch input (changeable in Settings; 0 turns it off for
  unattended wall displays).
- **Forced password change.** The first admin, and any account whose password
  is still its username, must choose a new password right after signing in.
  Until then they see only that screen and the server refuses every other
  request. New passwords need at least 8 characters and cannot be the
  username; existing passwords keep working. Anyone can change their own
  password with **Change password** in the sidebar.
- **Recordings at remote sites.** Each site runs
  [Gundil Recorder](recorder/README.md), which records its RTSP cameras to
  5-minute MP4 files on local storage, without re-encoding. Admins add
  recorders in **Settings → Recorders**. Linux, Raspberry Pi, Orange Pi and
  OpenWrt: **Install recorder**, where the portal server signs in over SSH
  with a password that is used once and not saved, installs it and adds it.
  Windows: **Download Windows installer**, run it on the PC, then **Add
  Windows recorder** with the address it shows; the portal checks that the
  recorder runs and pairs with it (pairing is open for 24 hours after the
  setup, once). No recorder password is needed: the recorder's address in Settings →
  Recorders opens its web page already signed in (one-time link), and its
  admin password can be set from there too (Change admin password, or Change all admin passwords for every recorder at once). Then play or
  download any recording from the portal. Admins always have access;
  operators and viewers only when their **Access** includes recordings
  (see Roles). Every recorder belongs to one site, and only users with access
  to that site see it. Recorders have no name of their own: the portal
  shows the site they belong to (with the address when a site has
  several). The recorder's own site name
  (its sign-in page) is set to its portal site, and changes when you edit
  the recorder or rename the site. Admins can also delete a site's recordings
  (all, or one camera's) and change its maximum number of files per camera
  (**Settings → Recorders**, on the recorder's row),
  if the recorder's access key has **Allow managing
  recordings**, and install a new version of the recorder program
  (**Settings → Recorders**: **Update** on a recorder's row, or **Update
  all recorders** at once) if the
  key has **Allow software updates**.
  The recorder goes back to its previous version by itself if the new one
  does not start. By default the portal also does this by itself: every 10
  minutes it updates each recorder that runs another version (**Settings →
  Update recorders automatically**; the Activity Log shows each update). A first installation still uses `recorder/deploy.sh`.
  Release files for Linux and Windows are on GitHub (see
  [Release files](recorder/README.md#release-files)).
  Every play, download, deletion and update goes in the activity log.
- **Recorders take their cameras from the portal.** A site's recorder
  records the cameras of that site on the Cameras page: their name and
  main-stream RTSP address. Adding, editing, moving or removing a camera
  updates the recorder within seconds (and the portal checks every 15
  minutes, for recorders that were offline). Admins can untick **Record on the
  site's recorder** on a camera to leave it out (operators do not see this
  setting; cameras they add are recorded). **Settings → Recorders →
  Cameras** shows what each recorder records, with **Sync now**. Needs a
  recorder key with **Allow managing cameras** (keys made by Install
  recorder have it). Cameras added on the recorder itself are left alone.
- **Roles.** Admins manage users, sites, cameras and settings. Operators see
  the dashboard, live view and sites, and manage cameras. Viewers only
  watch; an admin chooses their **Access** (Users → Edit): **Live view**,
  **Recordings**, or **Live view & recordings**. Every viewer also sees the
  dashboard (camera counts and status, no video). A viewer limited to
  recordings does not get the live view, and the server refuses them live
  video too. Operators get one of two
  Access choices: **dashboard, live view, sites, cameras**, or the same
  **with recordings**. Operators and viewers
  can be limited to chosen sites.
- **Person detection and smart devices.** The portal can watch cameras with
  AI and switch on a Tuya / Smart Life device (a light, a plug, a fan or another
  electrical appliance) when a person moves, only
  within set hours, and switch it off again after a set number of seconds
  without a person. Each detection is kept with a picture. Off by default; see
  [Person detection and smart devices](#person-detection-and-smart-devices).

## Deploy

Deploy from your computer (Linux, macOS, or Windows with WSL or Git Bash) to
the server over SSH, from the repository folder (`Gundil-NVR`):

```bash
scripts/deploy.sh user@server
```

It copies the repository files to `~/Gundil-NVR` on the server (not
`.git`, `.env`, data or backups), then builds and restarts the containers
there (`scripts/remote-deploy.sh`). The first time, it creates `.env` on the
server, asks for `PUBLIC_HOST` (the IP or DNS name browsers use to reach the
server) and prints the first admin password. Every deployment prints it again
until the admin changes it (the portal keeps it in `initial-admin-password` in
its data folder until then). Later deployments keep the
server's `.env` and all data (users, sites, cameras, recorders, activity
log). The server needs Docker and Docker Compose, but not git.

Options: `--dir <folder on the server>`, `--public-host <name>`,
`--https-domain <name>` (automatic HTTPS, below), `--sudo` (when your server
user is not in the `docker` group), `--ssh-port <port>`.
Use an SSH key so you are not asked for the password twice.

To deploy by hand on the server instead, copy the files there and run
`scripts/remote-deploy.sh` in that folder, or copy `.env.example` to `.env`,
set `PUBLIC_HOST`, and run `docker compose up -d --build`.

### Automatic HTTPS (Caddy)

The portal can run [Caddy](https://caddyserver.com) in Docker in front of
the dashboard. HTTPS is needed outside a trusted LAN, and for two-way audio
(browsers give the microphone only to secure pages). Use a web domain, local
addresses, or both:

| Setting in `.env` | Example | Certificate |
|---|---|---|
| `HTTPS_DOMAIN` | `cams.example.com` | Let's Encrypt, made and renewed by Caddy: no browser warning |
| `LOCAL_HOSTS` (spaces between) | `192.168.1.50 nvr.lan` | Caddy's own: the browser warns once per device; accept it |

**Web domain:**

1. Make a DNS name for the server (an A record), for example
   `cams.example.com`, pointing to the server's public IP address.
2. Open ports 80 and 443 (TCP; UDP 443 too for HTTP/3) to the server. Stop any
   other web server on these ports (nginx, Apache).
3. Deploy with the name once; it is kept in `.env`:

   ```bash
   scripts/deploy.sh user@server --https-domain cams.example.com
   ```

   The deploy also fills in `LOCAL_HOSTS` with the server's local network
   address, so `https://192.168.1.50` keeps working inside the network.

**Local network only** (no domain):

```bash
scripts/deploy.sh user@server --local-hosts "192.168.1.50"
```

Then open the addresses the deploy prints, for example
`https://cams.example.com` and `https://192.168.1.50`.

- Plain HTTP goes to HTTPS: on the same address for `HTTPS_DOMAIN` and
  `LOCAL_HOSTS`; any other name or IP address goes to `HTTPS_DOMAIN`. Pages on
  the dashboard port (3000, with `HTTP_BIND=0.0.0.0`) go to `HTTPS_DOMAIN` too.
- The deploy adds both settings to `PUBLIC_HOST`, so video plays on every
  address.
- The deploy waits for the domain's certificate. If there is none, it lists
  what to check; Caddy keeps trying by itself. Certificates are kept in the
  Docker volume `caddy_data`.
- **Microphone on a local address.** Browsers give the microphone (two-way
  audio) only to `https://` pages. `http://192.168.1.50` goes to
  `https://192.168.1.50` by itself; accept the warning once, and talking works.
- **No warning on the local network.** Install the portal's local certificate
  on each device: the sign-in page on a local address shows **Stop the browser
  warning**, and **Settings → HTTPS on the local network** has **Download
  certificate** with the steps for Windows, macOS, iPhone, Android and Linux.
  Install it only on your own devices. Another way: if your router sends the
  domain back inside the network (NAT loopback), use `https://cams.example.com`
  on the local network too.
- The portal sets `COOKIE_SECURE=1` and `TRUST_PROXY=1` by itself with Caddy.
- Caddy uses the server's own network (`network_mode: host`) and reaches the
  portal on `HTTP_BIND:HTTP_PORT`. A browser sends no server name for an IP
  address; inside a Docker network Caddy then finds no certificate, and the
  browser shows `ERR_SSL_PROTOCOL_ERROR`.
- To turn HTTPS off, empty `HTTPS_DOMAIN` and `LOCAL_HOSTS` in `.env` and
  deploy again.

### Fingerprint sign-in (passkeys)

Each account can sign in with the fingerprint or face of an Android phone, in
the Android app (below). The fingerprint stays on the phone; the portal keeps
only a public key. The password keeps working.

- Add one: in the app, sign in with the password, tap **Fingerprint & devices**
  (left, bottom) → **Add this device**. Then the sign-in page has **Sign in with
  fingerprint**.
- The app shows the button only on Android 11 or newer with a fingerprint or
  face set up in the phone settings (app 1.4+). It works on an IP address too.
- A browser does not show the button: sign in there with the password, or use
  **Remember this device**.
- Lost phone: an admin opens **Users** → **Remove fingerprints**. Each user can
  remove their own in the **Fingerprint & devices** window.

### Remember this device

Tick **Remember this device** when you sign in (with the password or the
fingerprint). Then the device signs in again by itself when its session ends,
without the password. In the Android app the box is ticked by default.

- It works for 30 days after the last use (**Settings → Remember devices**,
  1-365 days; 0 turns it off). Each use gives the device a new key.
- **Logout** on the device forgets it. The inactivity sign-out does not: the
  sign-in page then shows **Continue as ...** (one click, no password).
- A password change forgets the account's other remembered devices. An admin
  role change or password reset forgets all of them.
- Each user sees and forgets their devices in **Fingerprint & devices**. For a
  lost or sold device, an admin opens **Users** → **Forget devices**.
- Use it only on your own devices: anyone who uses a remembered device can open
  the portal as you.

## Android app

`android/` holds the app **Gundil NVR** for Android 7 and newer (phones,
tablets and Android car head units). It shows the
portal and adds what a browser tab cannot do on a local address:

- It trusts the portal's own certificate (no warning, no install of the local
  certificate). On the first start, it shows the certificate's SHA-256
  fingerprint: compare it with **Settings → HTTPS on the local network**.
- Fingerprint sign-in also on `https://192.168.x.x`. The key stays in the phone
  (Android Keystore) and signs only after the fingerprint, face or screen lock.
  This needs Android 11 or newer; on Android 7-10 the app signs in with the
  password only and hides the fingerprint buttons.
- The microphone for talking through cameras; full-screen video.

Install:

1. On the phone, open the portal's sign-in page in Chrome and tap **Get the
   Android app** (or open `https://<portal>/download/gundil-nvr.apk`).
2. Allow the install from Chrome when Android asks.
3. Open **Gundil NVR**, type the portal address, for example
   `https://192.168.70.2`, and tap **Connect**.
4. Check the fingerprint and tap **Trust**.
5. Sign in with the password. Tap **Fingerprint sign-in** → **Add this device**.

To change the portal address, tap **Change portal address** (sign-in page or
left menu).

**Updates.** The app looks for a newer version on the portal at start and
every hour, also while it stays open (or tap **App update** in the left menu). It asks, downloads the
APK from the portal, checks its checksum and signing key, and opens Android's
install screen. The first time, Android asks you to allow **Install unknown
apps** for Gundil NVR. A new app version reaches the phones when you deploy the
portal with the new APK. Version 1.0 has no self update: install 1.1 by hand
once.

Build (JDK 17+, Android SDK platform 35):

```bash
ANDROID_HOME=~/android-sdk ANDROID_KEYSTORE=~/gundil-nvr-release.jks ANDROID_KEYSTORE_PASSWORD=... android/build.sh
```

It writes `public/download/gundil-nvr.apk`; the next deploy serves it. Pushing
a new APK to `main` also publishes it as the GitHub release `android-v<versionName>`
(workflow **Android release**, once per version). Keep
the keystore and its password outside git. Android installs an update only
when it has the same signature. Raise `versionCode` in `android/app/build.gradle`
for each new APK.

### Automatic updates

The server installs new portal releases by itself, and the portal then
updates the recorders.

- A release is a git tag `portal-v<version>`, with the same version in
  `package.json`. Make one in GitHub: **Actions → Portal release → Run
  workflow** (after raising `version` in `package.json` on `main`).
- Every hour, `scripts/self-update.sh` on the server looks for a newer
  release. **Settings → Portal updates → Check for updates now** (or **Update
  now**) makes it look within about a minute; it also tries again a version
  that failed before. It saves the current files, installs the release, and deploys it.
  If the dashboard does not start, it puts the old version back and does not
  try that version again.
- Set up once: `scripts/deploy.sh` makes a read-only SSH key on the server
  and prints it. Add it in GitHub: repository → **Settings → Deploy keys →
  Add deploy key**, with **Allow write access** off. The deploy also adds the
  cron line (every minute; it checks GitHub once an hour or after a click). It
  needs `cron`: `sudo apt install cron`.
- **Settings → Portal updates** shows the version and the last check. The
  log is `.update/update.log` in the server's Gundil-NVR folder.
- `.env` and the data volume stay as they are. Turn updates off with
  `UPDATE_REPO=off` in `.env`.

### Reset the portal

From your computer, like a deployment:

```bash
scripts/reset-portal.sh user@server
```

Deletes every user, site, camera, recorder, setting and the activity log on
the server, and prints the new admin account. It asks you to type `RESET`
first (`--yes` skips that). A backup is saved on the server first, as
`backups/camera-data-<time>.tgz` in the Gundil-NVR folder;
`--download-backup` also copies it to `backups/` on your computer. The backup
contains camera passwords; keep it private or delete it. Recordings on the
site recorders are not touched. The other options (`--dir`, `--sudo`,
`--ssh-port`) work as for deploying. On the server itself, run
`scripts/remote-reset-portal.sh` instead.

## Run without Docker

Needs Node.js 20+ and the MediaMTX binary. In one terminal:

```bash
mediamtx mediamtx.yml
```

In another:

```bash
npm start
```

For person detection without Docker, run the detector too (Python 3.10+;
`DETECTOR_TOKEN` must be the same for both, at least 16 characters):

```bash
cd detector && pip install -r requirements.txt onnxruntime==1.32.0 && python fetch_model.py model
```

```bash
DETECTOR_TOKEN=<token> PORTAL_URL=http://127.0.0.1:3000 RTSP_BASE=rtsp://127.0.0.1:8554 MODEL_DIR=model python detector.py
```

## Person detection and smart devices

When a camera sees a person move, or a person or a vehicle stays in an area
(see [Area detection](#area-detection-cooking-laundry-parking)), the portal
switches smart devices (Tuya,
Smart Life or Tuya Smart app) on or off: one rule can switch several devices.
Devices it switched on go off again after a set number of seconds without a
person; devices it switched off stay off. Admins set this up on the **Automations** page (sidebar); its **Detections** tab
shows each detection with a picture and what the devices did. A device is a
light, a smart plug, a fan, a siren or another electrical appliance with an
on/off switch in the app.

- **Off by default.** While **Person detection** is off, no camera is watched,
  the AI uses no CPU or GPU, and no device is switched. Turning it off also
  switches off the devices it switched on.
- **Where the AI runs.** The `detector` container on the portal server reads
  each watched camera through MediaMTX (sub-stream when the camera has one),
  about 2 frames per second, and looks for a moving person (YOLOX model,
  Apache-2.0). It reports only "person on camera X" with a picture; the rules,
  the Tuya keys and the devices stay in the portal. Watched cameras stay
  connected all the time, so video flows from their site to the portal.
- **CPU or GPU.** **AI processing** is CPU by default; one CPU core handles
  about 4-6 cameras at 2 frames per second (**Detector CPU cores** on the
  Automations page limits it, default 1). An NVIDIA GPU handles many more cameras and frames: see
  [Enable the NVIDIA GPU](#enable-the-nvidia-gpu). When the GPU cannot start,
  the detector uses the CPU and the Automations page shows why.
- **Video for AI and AI model.** Two more settings, for CPU and GPU alike:

  | Setting | Default | Other choice |
  |---|---|---|
  | Video for AI | Sub-stream: less CPU to decode and less bandwidth | Main stream: sharper pictures for far people and sharper snapshots; more CPU to decode, more bandwidth from the site |
  | AI model | Standard (YOLOX-Nano, 416 px): about 15 ms per frame on one CPU core | Large (YOLOX-S, 640 px): about 140 ms per frame on one CPU core (9 times more work) |

  The Large model finds more small and far people, mostly at a lower minimum
  confidence; for people near the camera both find about the same. On the CPU
  Large handles only 2-3 cameras per core at 2 frames per second: use it with
  the GPU, or with few cameras. A camera without a sub-stream always uses the
  main stream. Both models are in the detector image (+36 MB).

### Set up

1. **Tuya Cloud project.** Sign in at [iot.tuya.com](https://iot.tuya.com),
   **Cloud → Development → Create Cloud Project**. Choose the data centre of
   your app account (the region you chose when you made the Smart Life
   account): China, Western or Eastern America, Central or Western Europe,
   India, or Singapore. Keep the API services it offers (IoT Core, Authorization Token
   Management).
2. **Link the app.** In the project: **Devices → Link App Account → Add App
   Account**, then scan the QR code in the Smart Life or Tuya Smart app (**Me**,
   the scan icon at the top). The app's devices then show in the project.
3. **Automations → Smart Devices**, Service **Tuya / Smart Life**. Choose the data centre, enter the
   project's **Access ID** and **Access Secret** (project **Overview**), and
   **Save**. **Test connection**, then **Show devices**: **Test** switches a
   device on for 5 seconds. The app account UID is optional (**Devices → Link
   App Account**); with it, only that account's devices are listed.
4. **Automations.** **Add automation** (a rule has no name; logs call it by its
   activity or "Person", and the camera; **Copy** on a rule starts a new rule
   with its settings): the camera, the devices
   (**Add device**; up to 10, each set to **On** or **Off**: On devices go off
   again after the seconds set below, Off devices are switched off once per detection
   and stay off),
   the **Days and hours** (**Every day**, **Weekdays** Mon-Fri, **Weekend**
   Sat and Sun, or **Choose days** by tapping the day buttons; hours **All day**,
   **Day** 07:00-19:00, **Night** 19:00-07:00, or **Choose hours** with From and
   To: night hours cross midnight and count for the day they start, so Saturday
   02:00 belongs to a Friday rule; outside its days and hours a rule does not
   watch its camera, so a camera with no rule in its hours is not watched
   and uses no CPU), the seconds without a person before it switches off
   (0 = never: On devices stay on; 10-14400, default 300 = 5 minutes; the detector reports a moving person
   at most every 5 seconds, and a person who stands still is not reported, so
   very short times can switch off while someone is there), and the
   minimum confidence (default 60%). Then tick **Person detection** and
   **Save**. The status line shows whether the detector runs, on CPU or GPU,
   with which model, and which devices are on.

### Area detection (cooking, laundry, parking, passing)

An automation can watch an area of the picture instead of the whole camera. In
**Add automation**, under **When**, choose:
- **Something stays in an area**: it counts after **Stays for** seconds in the
  area (cooking, laundry, a parked car or motorcycle).
- **Something moves in an area**: it counts at once when one moves in the area
  (a car or a motorcycle passing the gate). One detection per passage. Mark the
  **Whole picture** for "anywhere on the camera".

1. Choose **A Person**, **Any vehicle** (car, motorcycle, bus, truck), **A car**
   (car, bus, truck), **A motorcycle** or **A cat**. A cat counts moving or
   resting (it need not move, like a parked vehicle).
2. Mark the area on the camera's live picture, in any shape, with dotted lines:
   tap to add a corner, drag a corner to move it, double-tap or hold a corner to
   remove it. **Clear** starts again; **Whole picture** marks everything.
   **Full screen** shows the picture as big as the screen for fine marking
   (**Done** or Esc goes back). The form is wide while an area is marked.
3. Type the **Activity name**: for example Cooking, Laundry, Parked or Car
   passing. **Automations → Detections** and the activity log show this name.
4. For **stays**: set **Stays for** (seconds in the area, default 120, 1-3600).

- **A person** counts when a person stays in the area for that time. A moving
  person starts it; then a person who stands still keeps it going. A person is
  in the area when a quarter of their box is in it, or their box covers a
  quarter of the area (so a small area, such as a stove top, works).
- The rules table on the Automations page shows the **last check** of each area rule: how
  many were seen, how many in the area, moving or not, and the best overlap.
  Use it to see why a rule does not count.
- **A vehicle** counts when a vehicle of the chosen kind stays in the area for
  that time, moving or parked. Motorcycles are small: for far ones choose
  **Video for AI: Main stream** or **AI model: Large**.
- For a camera with an area, the AI runs every second, also without motion,
  and reports people who stand still. So the count starts at most about
  1 second after **Stays for**. This adds some CPU for that camera.
- The detection shows the activity name, the automation's name and the most
  people or vehicles in the area at once (for example "2 persons"). The status
  line on the Automations page shows the activities now.
- The activity ends when the area is empty for the rule's **Ends after** time
  (default 120 seconds, 10-3600). Devices set to **On** go
  off after the seconds set with nothing in the area. A vehicle parked all
  night keeps an On device on all night.
- The pictures show the areas as dotted orange lines, vehicles in blue (thick
  when moving) and every person: yellow when moving, grey when still.
- An automation without devices only records its detections. This also works
  without smart devices.
- Limits: the AI sees a person in the area, not what they do. Someone who only
  stands at the stove also counts as Cooking. A person who stands still for
  more than 2 minutes is not seen as moving, so the activity can end early.
  Use a camera that sees the area from above or from the side, without people
  or traffic passing through it.

Person detections also show how many people the AI saw at once.

### Switch off when the room is empty (air conditioner)

A rule can switch a device off, or run a scene, when no one is in a room. The
portal does not switch it on: you do that.

1. **Automations → Add automation**. **When: Something stays in an area**,
   **Who or what: A Person**.
2. Mark the room (or **Whole picture**). **Stays for** only matters for the
   detection.
3. **Add device or scene**: the air conditioner → **Off when empty**. For an
   air conditioner on an IR remote, make a Tap-to-Run scene "AC off" in the
   Smart Life app and choose it → **Run when empty**.
4. **Switch off after**: how long the room must be empty, for example 600
   (10 minutes).

- People who sit or sleep keep the room "not empty": area cameras also report
  people who do not move.
- It switches off once per empty period. When someone is back, it is ready again.
- Only inside the rule's hours. While the detector does not watch the camera
  (detection off, detector stopped, camera offline), the room is not called
  empty, and the time starts again when watching starts.
- The rules table shows "Empty for 5 min" and "(switched off)".
- Limits: the camera must see the whole room. A person the camera cannot see
  (under a blanket, behind furniture, in the dark without infrared) counts as
  not there.

### Tap-to-Run scenes

An automation can also run a **Tap-to-Run scene** of the Smart Life app, next to
its devices. One scene can do what an on/off switch cannot: set the brightness
or colour of a light, a fan speed, or an air conditioner.

1. Make the scene in the Smart Life app: **Scene → Tap-to-Run**.
2. **Automations → Smart Devices → Show scenes** lists the scenes; **Run** runs one
   now (a test).
3. In **Add automation**, **Add device or scene**, choose **Scene: ...**. The
   scene runs once per detection (once per activity for an area automation),
   within the hours.

The portal finds the homes through the app account UID when it is set, else
through the project's spaces. If **Show scenes** reports "permission deny" or
"No permissions", open the Cloud project → **Service API** and add **Smart Home
Scene Linkage** (and the space or home management services it offers). Your own
automations in the app keep working; the portal does not change them.

The hours use the server's time zone, `TZ` in `.env` (default UTC). Every
detection and every device switched on or off goes in the activity log too.
The pictures are kept in the data folder (the newest 500 detections); they are
not in the backup. Tuya Cloud needs internet at the device's site and at the
portal.

### Enable the NVIDIA GPU

GPU processing is off by default. The server needs an NVIDIA GPU, the NVIDIA
driver and the NVIDIA Container Toolkit. Supported GPUs: Pascal (GeForce GTX
10xx, Quadro P) and newer; the detector uses CUDA 12. The GPU image is about 2 GB bigger
and needs more memory to build.

1. **Driver.** On Debian, add `contrib non-free non-free-firmware` to the apt
   sources, then install the driver and reboot:

   ```bash
   sudo apt update && sudo apt install nvidia-driver firmware-misc-nonfree
   ```

   With NVIDIA's `.run` installer, do not use `--no-kernel-module` on a normal
   server: without the kernel module the GPU does not work. That option is only
   for an LXC container whose host already has the driver. Check the driver:

   ```bash
   nvidia-smi
   ```
2. **NVIDIA Container Toolkit.** Add NVIDIA's package source and install it
   (NVIDIA's guide "Installing the NVIDIA Container Toolkit", apt section):

   ```bash
   curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg && curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
   ```

   ```bash
   sudo apt-get update && sudo apt-get install -y nvidia-container-toolkit
   ```
3. **Connect it to Docker.**

   ```bash
   sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker
   ```

   In an LXC container, also run:

   ```bash
   sudo nvidia-ctk config --set nvidia-container-cli.no-cgroups --in-place && sudo systemctl restart docker
   ```
4. **Test.** Docker must see the GPU:

   ```bash
   docker run --rm --gpus all debian:trixie-slim nvidia-smi
   ```
5. **Build the detector for the GPU.** In `.env` on the server
   (`~/Gundil-NVR/.env`), set `DETECTOR_GPU=1`, then deploy:

   ```bash
   scripts/deploy.sh user@server
   ```

   `remote-deploy.sh` then adds `docker-compose.gpu.yml` (it sets
   `COMPOSE_FILE` in `.env`), and stops with a message when Docker has no
   NVIDIA runtime.
6. **Choose the GPU.** **Automations → AI processing: GPU**, then
   **Save**. The status line shows **Running on GPU: <name>**. A warning means
   the detector runs on the CPU; it says why.
7. **Video decoding.** With the AI on the GPU, the GPU also decodes the
   video (NVDEC) and shrinks frames wider than 1280 pixels, which takes most
   CPU work off the detector. Snapshots are then at most 1280 pixels wide. The status line
   shows **Video decoding: N camera(s) on the GPU**. When the GPU cannot decode a
   camera (for example an old GPU and H.265 video), that camera is decoded on
   the CPU, a warning says why, and the GPU is tried again after 5 minutes
   (then 10, 20, ... at most every hour). Check the GPU decoder is busy with
   `nvidia-smi dmon -s u` (the **dec** column).

To go back to the CPU, choose **CPU** on the Automations page. To also remove the GPU
image, set `DETECTOR_GPU=0` and deploy again.

## Logo and icon

Admins put their own logo and icon in **Settings → Logo and icon**:

1. Click **Browse…** next to **Logo** and choose the image (PNG, JPEG, WebP,
   GIF or SVG). The browser makes it a PNG of at most 1024×256 pixels.
2. **Icon**: **Made from the logo** (the whole logo, its left square or its
   center square) or **Another image** (**Browse…**). Choose the background
   colour, or **Transparent** (the phone icon then gets white).
3. Check the previews (browser tab sizes and the phone icon), then **Save logo
   and icon**.

The logo shows on the top bar and the sign-in page; tick **Show the dashboard
name next to a custom logo** to keep the name beside it. The icon is the
browser tab icon and the phone home-screen icon. **Use the Gundil logo** goes
back to the Gundil images. The images are in the backup.

## Backup and restore

**Settings → Backup** (admins):

- **Download backup** saves everything in one file: users, sites, cameras,
  settings, smart device settings and automations, recorders with their access
  keys, the activity log, the
  remembered SSH host keys, and each recorder's own settings (cameras,
  storage, admin account, portal keys). Not the recordings, which stay on the
  recorders. The file (`.spbak`) is encrypted (AES-256-GCM, key from the
  password with scrypt) with a password you type; it is not stored anywhere,
  and without it the file cannot be opened. A recorder that is offline is
  left out, and the download says which.
- **Restore backup** checks the file and its password and shows what is in it
  before anything changes. The current data is first kept on the server
  (`backups/before-restore-<time>.json` in the data folder, the last 5).
  Ticking **Also restore each recorder's own settings** puts each recorder's
  configuration back too (e.g. after reinstalling it). Everyone signs in
  again afterwards, with the passwords from the backup.

## Camera requirements

Because nothing is transcoded, the camera must send codecs browsers can play
over WebRTC:

| | Works | Does not work |
|---|---|---|
| Video | H.264 (also VP8, VP9, AV1; H.265 only in browsers that support it) | — |
| Audio | G.711 (PCMU/PCMA), Opus, G.722 | AAC: the video plays without sound |

Set this in the camera's own encoder settings. H.264 B-frames should be off
(most cameras never use them). For 3x2 and larger grids, give each camera a
sub-stream URL: 16 full-resolution streams are heavy for the *viewer's*
browser and network.

### ONVIF: find streams, sound, pan & tilt (Tapo and others)

- **Find streams.** In **Add camera** or **Edit camera**, fill in **Find with
  ONVIF**: the camera IP address, the ONVIF port and the login, then click
  **Find streams**. The portal asks the camera and fills in the main and
  sub-stream URLs and the pan & tilt fields. Check them, then save. With the
  boxes empty, it uses the address and login of the main RTSP URL in the form.
- **Tapo.** Make a camera account first, in the Tapo app: camera **Settings →
  Advanced settings → Camera account**. The ONVIF port is 2020. A Tapo sends
  G.711 sound, so the 🔇 button on its tile plays it.
- **Sound.** Click 🔇 on a tile to hear the camera; one camera at a time.
- **Two-way audio (Tapo).** In **Edit camera**, tick **Two-way audio** and
  enter the **TP-Link account password** (the Tapo app sign-in, not the camera
  account). On the tile, click 🎤 to talk through the camera's speaker; click
  it again to stop. The tile's sound turns on too. Needs:
  - the portal on **HTTPS** (browsers give the microphone only to secure
    pages; `http://localhost` also works);
  - the portal server reaching the camera's talk port (Tapo: 8800), as it
    reaches the RTSP port.

  One person talks to a camera at a time. Every account that can watch the
  camera live can talk. The password stays on the portal and is never shown
  again.
- **Pan & tilt.** On a camera with **Pan & tilt with ONVIF** on, click ✥ on its
  tile, then the arrows. One click moves one step; hold an arrow to keep
  moving. Every account that can watch the camera live can move it. If the
  camera turns the wrong way, tick **Reverse left and right** (on by itself for
  TP-Link cameras).
- **Network.** The portal server reaches the camera's ONVIF port the same way
  it reaches its RTSP port. With a port forward, forward both and set the
  forwarded ONVIF port; **Find streams** puts the address you typed in the
  URLs but keeps the camera's RTSP port (554), so change it if needed.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_HOST` | (asked by the deploy) | Docker only: the IP addresses or DNS names browsers use to reach the server, separated by commas (WebRTC); the deploy adds `HTTPS_DOMAIN` and `LOCAL_HOSTS` |
| `HTTP_BIND` | `127.0.0.1` | Docker only: address the dashboard port is published on |
| `HTTP_PORT` | `3000` | Docker only: published dashboard port |
| `PORT` | `3000` | Dashboard port inside the container / without Docker |
| `DATA_DIR` | `./data` | Where `db.json` (users, sites, cameras) is stored |
| `ADMIN_USER`, `ADMIN_PASSWORD` | `admin`, random | First-run admin account |
| `MTX_API` | `http://127.0.0.1:9997` | MediaMTX control API |
| `MTX_WHEP` | `http://127.0.0.1:8889` | MediaMTX WebRTC signalling |
| `HTTPS_DOMAIN` | (empty) | Docker only: the DNS name for automatic HTTPS with Caddy (Let's Encrypt) |
| `LOCAL_HOSTS` | (empty) | Docker only: local network addresses for HTTPS with Caddy's own certificate, separated by spaces; filled in by the deploy when `HTTPS_DOMAIN` is set. Both empty = no Caddy |
| `UPDATE_REPO` | (from your git remote) | Docker only: the GitHub repository (SSH form) the server takes `portal-v*` releases from, every hour. `off` turns automatic updates off |
| `UPDATE_KEY` | `~/.ssh/gundil-nvr-update` | The read-only deploy key for `UPDATE_REPO` (made by the deploy) |
| `COOKIE_SECURE` | `0` | Set `1` behind your own HTTPS proxy (Caddy sets it) |
| `TRUST_PROXY` | `0` | Set `1` behind your own reverse proxy (uses `X-Forwarded-For`; Caddy sets it) |
| `COMPOSE_FILE` | `docker-compose.yml` | Docker only: set by `remote-deploy.sh` (adds `docker-compose.gpu.yml` for `DETECTOR_GPU=1`, `docker-compose.https.yml` for `HTTPS_DOMAIN` or `LOCAL_HOSTS`) |
| `COMPOSE_PROJECT_NAME` | `gundil-nvr` | Docker only: names of the containers and the data volume |
| `TZ` | `UTC` | Time zone of the automation hours |
| `DETECTOR_TOKEN` | made by `remote-deploy.sh` | Shared secret between the portal and the detector container |
| `DETECTOR_GPU` | `0` | `1`: build the detector for NVIDIA GPUs (needs the NVIDIA Container Toolkit) |
| `DETECTOR_CPUS` | `1.0` | CPU cores the detector may use. Admins change it on the Automations page (**Detector CPU cores**); the server applies it within a minute |

## Security notes

- Serve the dashboard over HTTPS outside a trusted LAN: set `HTTPS_DOMAIN`
  and/or `LOCAL_HOSTS`
  (see [Automatic HTTPS (Caddy)](#automatic-https-caddy)). With your own
  reverse proxy instead, pass `Host`, `X-Forwarded-For` and
  `X-Forwarded-Proto` to `127.0.0.1:3000`, and set `COOKIE_SECURE=1` and
  `TRUST_PROXY=1`.
- Never expose MediaMTX ports 9997 and 8889; they have no password. Only the
  app talks to them. Browsers reach video only after the app checks their
  session and site access.
- RTSP URLs (with camera passwords) are stored in `data/db.json`; protect that
  file. Only admins and operators can see or change them.

## Release notes

Newest first. Every release on GitHub is listed here with its fixes and changes.
The portal's self update installs `portal-v*` releases; the app's update
installs `android-v*` releases.

### Portal 1.18.0 (2026-12-10)

- Detector: GPU video decoding now waits up to 60 seconds for the first
  picture (before 20), so a slow first start works. When it still fails, the
  camera is decoded on the CPU and the GPU is tried again after 5 minutes,
  then 10, 20, ... (at most every hour). The warning says when. Before, the
  camera stayed on the CPU until the detector restarted.

### Portal 1.17.0 (2026-12-10)

- Dashboard: the GPU values per program now work on GPUs that do not report
  the use % per program (for example a Quadro P620). **AI model GPU** and
  **Stream read GPU** show the GPU memory of the AI model and of each camera;
  the % shows only where the GPU reports it. The **Detector GPU** tile also
  shows the video decoder use of the whole card. Before, these showed 0.

### Portal 1.16.0 (2026-12-10)

- Dashboard: an **AI model GPU** tile with the GPU compute and GPU memory the AI
  model uses alone (from `nvidia-smi pmon`), while the AI runs on the GPU.
- Detector: when GPU video decoding fails, the warning now shows ffmpeg's own
  messages (warnings too), so the cause can be found.

### Portal 1.15.0 (2026-12-09)

- Dashboard: **Stream read GPU** per camera in the **Detector cameras** table:
  the GPU video decoder use (**dec**, NVDEC) and the GPU compute use for
  shrinking (**sm**) of that camera's stream, from `nvidia-smi pmon`. "–" when
  the camera is not decoded on the GPU.

### Portal 1.14.0 (2026-12-09)

- Detector: a camera is watched only while one of its enabled rules is inside
  its days and hours (from 1 minute before). Outside them it uses no CPU, and
  no detection is recorded for it. The Automations page and the dashboard list
  the cameras not watched now.
- Dashboard (admins): a **Detector cameras** table with each watched camera's
  video decoding (GPU or CPU), **Stream read CPU** (reading and decoding its
  stream) and AI checks per second. Stream read CPU is measured in the GPU
  detector image (`DETECTOR_GPU=1`), which now also decodes CPU cameras with
  ffmpeg.

### Portal 1.13.0 (2026-12-09)

- Automations page: a new **Detector CPU cores** setting (0.1 up to the
  server's cores). The server applies it within a minute, without a restart,
  and keeps it in `.env` (`DETECTOR_CPUS`). The line under it shows the cores
  now, and the reason when a change failed. Needs one deploy (it adds a cron
  job on the server); automatic updates do that by themselves.

### Portal 1.12.0 (2026-12-09)

- Detector: with GPU video decoding, the GPU also shrinks frames wider than
  1280 pixels before the CPU gets them. This takes most of the remaining CPU
  work off, above all for main streams. Snapshots are then at most 1280
  pixels wide. 10-bit video works too.

### Portal 1.11.0 (2026-12-09)

- Detector: GPU video decoding. With the AI on the GPU (`DETECTOR_GPU=1`), the
  GPU now also decodes the camera video, so the detector uses much less CPU.
  A camera the GPU cannot decode is decoded on the CPU, with a warning on the
  Automations page. Deploy again on GPU servers (the detector image now has
  ffmpeg, and the GPU gets video access).

### Portal 1.10.0 (2026-12-09)

- Dashboard (admins): **Detector CPU** and **Detector GPU** tiles while person
  detection runs. CPU is the part of the CPU the detector may use
  (`DETECTOR_CPUS`); near 100%, raise it or watch fewer cameras. GPU shows the
  use and memory of the whole graphics card, only when the AI runs on the GPU.

### Portal 1.9.0 (2026-12-09)

- Detector: the AI checks a camera with an area every second (before every
  2 seconds). **Stays for** is now exact to about 1 second. This uses more
  CPU for cameras with an area rule.

### Portal 1.8.2 (2026-12-09)

- Area rules: **Stays for** can now be 1-3600 seconds (before 10-3600). The AI
  checks an area every 2 seconds, so a very short time counts at the second
  sighting.

### Portal 1.8.1 (2026-12-09)

- A person detection now shows the rule that made it ("Rule: Person (Gate)").
  A disabled rule never makes one: if you see a detection, look at this line
  for the rule that is still enabled.
- Disabling or deleting an area rule now ends its running detection at once
  ("ended: rule disabled"). Before, it stayed open until the area was empty.

### Portal 1.8.0 (2026-12-09)

- Area rules: a new **Ends after** setting (seconds with nothing in the area).
  The detection ends after this time, and the next person or vehicle starts a
  new one. Before, this was always 2 minutes; 120 seconds stays the default.
  Use a short time for one detection per passing car. It does not switch
  devices off: **Switch off after** does that.

### Portal 1.7.4 (2026-12-08)

- Detector: a parked car no longer counts as a moving car when a person walks
  past it, or a shadow or headlights fall on it. A car now moves only when its
  box moves too. A car that just came into view still counts as moving.

### Portal 1.7.3 (2026-12-08)

- Automation rules: the **On** column is now named **Enabled**.

### Portal 1.7.2 (2026-12-08)

- Automation rules: an **On** tick after the ⠿ handle switches a rule on or off.
  You do not need to open the rule. A rule that is off shows dimmed.
- The State column is removed from the rules table.

### Portal 1.7.1 (2026-12-08)
- **Copy** button on each automation rule: opens a new rule with the same
  settings (camera, area, devices, days and hours). Change what you need and
  **Add**; the copy goes right below the original.

### Portal 1.7.0 (2026-12-08)
- Automation rules have no **Name** field any more. Logs and detections call a
  rule by its activity (area rules) or "Person", with the camera.
- Move rules up or down: drag the **⠿** handle in the rules table (mouse or
  finger), or focus it and press the up and down arrow keys. Rules run from top
  to bottom for each detection.

### Portal 1.6.1 (2026-12-08)
- Rule hours: choose **All day**, **Day** (07:00-19:00), **Night** (19:00-07:00)
  or **Choose hours**. The All day tick is now part of this list.

### Portal 1.6.0 (2026-12-08)
- Automation rules now have **days**: **Every day**, **Weekdays** (Mon-Fri),
  **Weekend** (Sat, Sun) or chosen days, and an **All day** tick instead of the
  same From and To time. Night hours that cross midnight count for the day they
  start. Old rules run every day, as before.
- The rules table shows the days with the hours.

### Portal 1.5.0 (2026-12-07)
- New **Off when empty** for a device, and **Run when empty** for a scene, in
  area rules: switch the air conditioner off when no one is in the room for the
  **Switch off after** time. People who sit still keep the room "not empty".

### Portal 1.4.2 (2026-12-07)
- Automation form: the first **Who or what** choice is now **A Person**.

### Portal 1.4.1 (2026-12-07)
- Area rules can watch **A cat**: a cat that stays in an area (moving or
  resting), or a cat that moves in an area. Cats show pink on the pictures.

### Portal 1.4.0 (2026-12-07)
- Areas of any shape: mark corners on the picture, with dotted lines. Drag a
  corner to move it; double-tap or hold to remove it.
- A wider form while marking, and **Full screen** for fine marking.
- New **When: Something moves in an area**: counts at once, for a car or a
  motorcycle passing (or anywhere, with **Whole picture**).
- Area rules can watch **A car** (car, bus, truck) or **A motorcycle**, next to
  a person or any vehicle. Parked motorcycles count too.
- The detector reports whether each vehicle moves.

### Portal 1.3.7 (2026-12-07)
- The sidebar shows only **Automations**. Open **Detections** and **Smart
  Devices** with the tabs at the top of the Automations page.

### Portal 1.3.6 (2026-12-07)
- **Automations** is a main page in the sidebar, with the sub pages
  **Detections** and **Smart Devices**. Tabs at the top of the three pages.
- Settings no longer has the Smart devices and Automations sections.

### Portal 1.3.5 and Android app 1.4 (2026-12-07)
- **Sign in with fingerprint** shows only in the Android app, and only on a
  phone with a fingerprint or face set up (Android 11+).
- Browsers no longer show the fingerprint button.

### Portal 1.3.4 (2026-12-07)
- **Switch off after** `0` = never: devices set to On stay on.

### Portal 1.3.3 (2026-12-07)
- Fix: area rules counted late. Cameras with an area now report every
  2 seconds, also people who stand still. The count starts about 2 seconds
  after **Stays for**.

### Portal 1.3.2 (2026-12-07)
- Fix: "person stays in area" did not count. A small area (a stove top) now
  works, and a person who stands still keeps the activity going.
- Each area rule shows its **last check**: people seen, in the area, moving,
  best overlap.
- Fix: the detector stopped reporting at the first person (person, area and
  vehicle rules did not work).
- Automations can run **Tap-to-Run scenes** of the Smart Life app.
- Activity log: the user filter is grouped (users, system).

### Portal 1.2.0 (2026-12-06)
- **Remember this device**: sign in again without the password.
- Area detection: any activity (cooking, laundry, parking), people and vehicles.
- **Check for updates now** in Settings → Portal updates.

### Android app 1.3 (2026-12-06)
- Runs on Android 7 and newer (car head units).

### Portal 1.1.0, Android app 1.0-1.2, Recorder 1.0.0 (2026-12-04 to 2026-12-06)
- First releases. App 1.1: update from the portal. App 1.2: looks for
  updates every hour.
