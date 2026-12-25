# Gundil NVR releases

Production releases, newest first, with their fixes and changes. A production
release concludes its pre-releases (`X.Y.Z-rc.N`). The portal's self update
installs `portal-v*` releases; the app's update installs `android-v*` releases.

## Portal 1.20.0, Android app 1.6.0 (2026-12-25)

Concludes `portal-v1.20.0-rc.1` to `portal-v1.20.0-rc.11` and `android-v1.6.0-rc.1`
to `android-v1.6.0-rc.5`.

- Alarm sound: the app plays its own warning tone (low-high-low-high bell notes)
  at the notification volume. Tap **Test notification** to hear it.
- Power: the phone keeps one quiet connection to the portal only within the
  hours of the alarm rules. Outside them it has no connection and wakes at the
  next rule's hours. The radio wakes about every 5 minutes on Wi-Fi and every
  2 minutes on mobile data. With no network the app waits and does not retry.
  Live view stops 15 s after the app or page goes to the background.
- Automations: an area rule's "Ends after" can be from 1 s.
- Zoom: the magnifier, the mouse wheel and a two-finger pinch zoom a camera
  tile up to 8x. One finger moves a zoomed picture. Pan & tilt cameras with a
  zoom lens get Camera zoom in and out buttons.
- One finger on a camera tile scrolls the page.
- Bandwidth: Live View has a quality choice for each device. **Quality: auto**
  uses the sub-stream in grids and on mobile data, and the main stream in
  single view or at zoom 2x and more. **Data saver** always uses the
  sub-stream, for VPN and mobile data. **Best quality** always uses the main
  stream. Cameras have a **Recorded stream** choice (main or sub-stream), so
  the site's recorder uses less local network bandwidth and disk.
- Picture turn: cameras have **Picture turn** (90° right, 180°, 90° left) and
  **Mirror**. Live view, area marking and person detection show the picture
  upright. Areas move with a new turn. Pan & tilt follow the turn: ▲ moves the
  view up on the screen. Recordings keep the camera's picture.

## Portal 1.19.0, Android app 1.5.0 (2026-12-11)

Concludes `portal-v1.19.0-rc.1`, `portal-v1.19.0-rc.2` and `android-v1.5.0-rc.1`.

- Alarm notifications: the Android app rings with the alarm sound and the
  camera picture when a person moves in a marked area. It also rings when the
  app is closed, and starts again after a phone restart or an app update.
- Automations: area rules for a person have an "Alarm notification" tick.
  Each detection rings once, within the rule's days and hours. The rules
  table shows "Alarm notification".
- App left menu → Alarm notifications: turn them on or off on this phone,
  send a test notification, remove battery limits, and turn off the alarms
  of the account's other phones. Each account gets the alarms of the sites it
  can see.
- Users: "Forget devices" also turns off the alarm notifications of that
  account's phones (for a lost phone). A password or role change by an admin
  does the same.
- Releases: versions are semantic. Each fix or change is published first as a
  pre-release (`X.Y.Z-rc.N`). Servers install production releases only;
  `UPDATE_CHANNEL=pre` in `.env` installs pre-releases too. Production
  release notes are in this file.

## Portal 1.18.0 (2026-12-10)

- Detector: GPU video decoding now waits up to 60 seconds for the first
  picture (before 20), so a slow first start works. When it still fails, the
  camera is decoded on the CPU and the GPU is tried again after 5 minutes,
  then 10, 20, ... (at most every hour). The warning says when. Before, the
  camera stayed on the CPU until the detector restarted.

## Portal 1.17.0 (2026-12-10)

- Dashboard: the GPU values per program now work on GPUs that do not report
  the use % per program (for example a Quadro P620). **AI model GPU** and
  **Stream read GPU** show the GPU memory of the AI model and of each camera;
  the % shows only where the GPU reports it. The **Detector GPU** tile also
  shows the video decoder use of the whole card. Before, these showed 0.

## Portal 1.16.0 (2026-12-10)

- Dashboard: an **AI model GPU** tile with the GPU compute and GPU memory the AI
  model uses alone (from `nvidia-smi pmon`), while the AI runs on the GPU.
- Detector: when GPU video decoding fails, the warning now shows ffmpeg's own
  messages (warnings too), so the cause can be found.

## Portal 1.15.0 (2026-12-09)

- Dashboard: **Stream read GPU** per camera in the **Detector cameras** table:
  the GPU video decoder use (**dec**, NVDEC) and the GPU compute use for
  shrinking (**sm**) of that camera's stream, from `nvidia-smi pmon`. "–" when
  the camera is not decoded on the GPU.

## Portal 1.14.0 (2026-12-09)

- Detector: a camera is watched only while one of its enabled rules is inside
  its days and hours (from 1 minute before). Outside them it uses no CPU, and
  no detection is recorded for it. The Automations page and the dashboard list
  the cameras not watched now.
- Dashboard (admins): a **Detector cameras** table with each watched camera's
  video decoding (GPU or CPU), **Stream read CPU** (reading and decoding its
  stream) and AI checks per second. Stream read CPU is measured in the GPU
  detector image (`DETECTOR_GPU=1`), which now also decodes CPU cameras with
  ffmpeg.

## Portal 1.13.0 (2026-12-09)

- Automations page: a new **Detector CPU cores** setting (0.1 up to the
  server's cores). The server applies it within a minute, without a restart,
  and keeps it in `.env` (`DETECTOR_CPUS`). The line under it shows the cores
  now, and the reason when a change failed. Needs one deploy (it adds a cron
  job on the server); automatic updates do that by themselves.

## Portal 1.12.0 (2026-12-09)

- Detector: with GPU video decoding, the GPU also shrinks frames wider than
  1280 pixels before the CPU gets them. This takes most of the remaining CPU
  work off, above all for main streams. Snapshots are then at most 1280
  pixels wide. 10-bit video works too.

## Portal 1.11.0 (2026-12-09)

- Detector: GPU video decoding. With the AI on the GPU (`DETECTOR_GPU=1`), the
  GPU now also decodes the camera video, so the detector uses much less CPU.
  A camera the GPU cannot decode is decoded on the CPU, with a warning on the
  Automations page. Deploy again on GPU servers (the detector image now has
  ffmpeg, and the GPU gets video access).

## Portal 1.10.0 (2026-12-09)

- Dashboard (admins): **Detector CPU** and **Detector GPU** tiles while person
  detection runs. CPU is the part of the CPU the detector may use
  (`DETECTOR_CPUS`); near 100%, raise it or watch fewer cameras. GPU shows the
  use and memory of the whole graphics card, only when the AI runs on the GPU.

## Portal 1.9.0 (2026-12-09)

- Detector: the AI checks a camera with an area every second (before every
  2 seconds). **Stays for** is now exact to about 1 second. This uses more
  CPU for cameras with an area rule.

## Portal 1.8.2 (2026-12-09)

- Area rules: **Stays for** can now be 1-3600 seconds (before 10-3600). The AI
  checks an area every 2 seconds, so a very short time counts at the second
  sighting.

## Portal 1.8.1 (2026-12-09)

- A person detection now shows the rule that made it ("Rule: Person (Gate)").
  A disabled rule never makes one: if you see a detection, look at this line
  for the rule that is still enabled.
- Disabling or deleting an area rule now ends its running detection at once
  ("ended: rule disabled"). Before, it stayed open until the area was empty.

## Portal 1.8.0 (2026-12-09)

- Area rules: a new **Ends after** setting (seconds with nothing in the area).
  The detection ends after this time, and the next person or vehicle starts a
  new one. Before, this was always 2 minutes; 120 seconds stays the default.
  Use a short time for one detection per passing car. It does not switch
  devices off: **Switch off after** does that.

## Portal 1.7.4 (2026-12-08)

- Detector: a parked car no longer counts as a moving car when a person walks
  past it, or a shadow or headlights fall on it. A car now moves only when its
  box moves too. A car that just came into view still counts as moving.

## Portal 1.7.3 (2026-12-08)

- Automation rules: the **On** column is now named **Enabled**.

## Portal 1.7.2 (2026-12-08)

- Automation rules: an **On** tick after the ⠿ handle switches a rule on or off.
  You do not need to open the rule. A rule that is off shows dimmed.
- The State column is removed from the rules table.

## Portal 1.7.1 (2026-12-08)
- **Copy** button on each automation rule: opens a new rule with the same
  settings (camera, area, devices, days and hours). Change what you need and
  **Add**; the copy goes right below the original.

## Portal 1.7.0 (2026-12-08)
- Automation rules have no **Name** field any more. Logs and detections call a
  rule by its activity (area rules) or "Person", with the camera.
- Move rules up or down: drag the **⠿** handle in the rules table (mouse or
  finger), or focus it and press the up and down arrow keys. Rules run from top
  to bottom for each detection.

## Portal 1.6.1 (2026-12-08)
- Rule hours: choose **All day**, **Day** (07:00-19:00), **Night** (19:00-07:00)
  or **Choose hours**. The All day tick is now part of this list.

## Portal 1.6.0 (2026-12-08)
- Automation rules now have **days**: **Every day**, **Weekdays** (Mon-Fri),
  **Weekend** (Sat, Sun) or chosen days, and an **All day** tick instead of the
  same From and To time. Night hours that cross midnight count for the day they
  start. Old rules run every day, as before.
- The rules table shows the days with the hours.

## Portal 1.5.0 (2026-12-07)
- New **Off when empty** for a device, and **Run when empty** for a scene, in
  area rules: switch the air conditioner off when no one is in the room for the
  **Switch off after** time. People who sit still keep the room "not empty".

## Portal 1.4.2 (2026-12-07)
- Automation form: the first **Who or what** choice is now **A Person**.

## Portal 1.4.1 (2026-12-07)
- Area rules can watch **A cat**: a cat that stays in an area (moving or
  resting), or a cat that moves in an area. Cats show pink on the pictures.

## Portal 1.4.0 (2026-12-07)
- Areas of any shape: mark corners on the picture, with dotted lines. Drag a
  corner to move it; double-tap or hold to remove it.
- A wider form while marking, and **Full screen** for fine marking.
- New **When: Something moves in an area**: counts at once, for a car or a
  motorcycle passing (or anywhere, with **Whole picture**).
- Area rules can watch **A car** (car, bus, truck) or **A motorcycle**, next to
  a person or any vehicle. Parked motorcycles count too.
- The detector reports whether each vehicle moves.

## Portal 1.3.7 (2026-12-07)
- The sidebar shows only **Automations**. Open **Detections** and **Smart
  Devices** with the tabs at the top of the Automations page.

## Portal 1.3.6 (2026-12-07)
- **Automations** is a main page in the sidebar, with the sub pages
  **Detections** and **Smart Devices**. Tabs at the top of the three pages.
- Settings no longer has the Smart devices and Automations sections.

## Portal 1.3.5 and Android app 1.4 (2026-12-07)
- **Sign in with fingerprint** shows only in the Android app, and only on a
  phone with a fingerprint or face set up (Android 11+).
- Browsers no longer show the fingerprint button.

## Portal 1.3.4 (2026-12-07)
- **Switch off after** `0` = never: devices set to On stay on.

## Portal 1.3.3 (2026-12-07)
- Fix: area rules counted late. Cameras with an area now report every
  2 seconds, also people who stand still. The count starts about 2 seconds
  after **Stays for**.

## Portal 1.3.2 (2026-12-07)
- Fix: "person stays in area" did not count. A small area (a stove top) now
  works, and a person who stands still keeps the activity going.
- Each area rule shows its **last check**: people seen, in the area, moving,
  best overlap.
- Fix: the detector stopped reporting at the first person (person, area and
  vehicle rules did not work).
- Automations can run **Tap-to-Run scenes** of the Smart Life app.
- Activity log: the user filter is grouped (users, system).

## Portal 1.2.0 (2026-12-06)
- **Remember this device**: sign in again without the password.
- Area detection: any activity (cooking, laundry, parking), people and vehicles.
- **Check for updates now** in Settings → Portal updates.

## Android app 1.3 (2026-12-06)
- Runs on Android 7 and newer (car head units).

## Portal 1.1.0, Android app 1.0-1.2, Recorder 1.0.0 (2026-12-04 to 2026-12-06)
- First releases. App 1.1: update from the portal. App 1.2: looks for
  updates every hour.
