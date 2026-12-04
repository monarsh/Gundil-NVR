<img src="sprec/web/gundil-icon.svg" alt="Gundil" width="96">

# Gundil Recorder

Records RTSP cameras at a remote site to its own storage, and lets the
Gundil portal play the recordings.

- **No re-encoding.** ffmpeg copies the camera's video and audio packets into
  MP4 (`-c copy`). Nothing is decoded or encoded, so a Raspberry Pi or a router
  can record several cameras.
- **5-minute MP4 files**, aligned to the clock (12:00, 12:05, …), in a folder
  named after the camera and named after the camera and the site's local
  time: `<recordings folder>/Gate_North/Gate_North_20261123-120000.mp4`.
  Spaces become `_`. Characters that some disks or Windows do not allow
  (`\ / : * ? " < > |` and `%`) are left out. Camera names must therefore be unique. Renaming a
  camera renames its folder and files.
  The files are fragmented MP4: they play while still being written, and a
  power cut loses only the last second or two instead of the whole file.
- **Storage management.** Every 30 seconds, the oldest files are deleted
  while either of these limits is exceeded:
  - **Files per camera** (default: no limit). Only that camera's oldest files
    go. Each file is 5 minutes, so 288 is one day and 2016 is seven days.
  - **Free space** below a set percentage of the disk (default 10 %). The
    oldest files of all cameras go.

  The file being written is never deleted.
- **Runs as a service** on headless Linux (x86_64 PCs, Raspberry Pi, Orange Pi
  and other single-board computers) with systemd, on OpenWrt with procd and
  LuCI pages, and on Windows as a Windows service.
- **Managed three ways**, all behind a sign-in: a web interface, a command line
  (`gundilnvr-recorder`), and on OpenWrt, LuCI.

Needs Python 3.7+ (standard library only) and ffmpeg.

## Changing the recordings folder

New recordings go to the new folder straight away. Tick **When changing the
folder, move the existing recordings to the new one** on the Storage page, or
add `--move-recordings`:

```bash
gundilnvr-recorder storage set --recordings-dir /mnt/usb2/recordings --move-recordings
```

This option is also in LuCI → Storage.

The recordings move in the background, and progress shows on the Status page
and in `gundilnvr-recorder status`. On the same disk, a move is an instant
rename. To another disk, each file is copied and checked before the original
is deleted, so an interruption never loses a recording; run the move again
to finish it. Before starting, the recorder checks that the new disk has
room for all of them while keeping the "keep free" space, and refuses
otherwise.

Without the option, existing recordings stay in the old folder. They are no
longer shown or cleaned up until you move them there yourself.

## Audio

MP4 holds AAC, Opus and MP3 audio. Many cameras send G.711 (PCMU/PCMA)
instead, which MP4 cannot hold without re-encoding. For those cameras the
recorder records video only and says so on the Status page. To get sound,
switch the camera's audio to AAC in its own settings.

## Install from the portal

Admins can set up a new Linux, Raspberry Pi, Orange Pi or OpenWrt site from the
portal (Windows: see Install on Windows below): **Settings → Recorders →
Install recorder**. Choose the site, then enter the SSH sign-in of the site
machine (`user@address`) and its password, and optionally the recordings
folder and ports. The
portal server signs in over SSH, runs the same installer as `deploy.sh`
below, shows its output live, then creates an access key on the new recorder
(allowed to manage recordings and cameras and to install updates) and adds the recorder to
the portal. The recorder's site name (sign-in and Storage pages) is set to
the portal site you chose. The portal shows recorders by site. The first sign-in for the recorder's web page is shown at the
end; sign in there to add cameras.

- The password is used for this one installation (and for `sudo` on Linux)
  and is not saved: not in the database, not in a file, not in the activity
  log. It is not shown in the installer output either.
- The portal server must reach the site machine over SSH (port 22 or the one
  you give), for example over the site's VPN.
- The site machine is the same as for `deploy.sh`: Linux with a user that may
  use `sudo` (or root), OpenWrt as root, or Windows as an Administrator with
  OpenSSH Server turned on. The SSH server must allow password sign-in.
- The first time the portal connects to a machine it remembers that machine's
  SSH host key (in `ssh_known_hosts` in the portal's data folder) and refuses
  to connect later if it changes. Delete the machine's line there if it was
  reinstalled.
- No recorder password is needed afterwards. **Open recorder** (in the
  install window, or the recorder's address in Settings → Recorders) opens
  its web page in a new tab, already signed in as "<your portal user>
  (portal)", through a one-time link valid for a minute. To sign in on the
  recorder directly, set its admin password from the portal (Settings →
  Recorders → Change admin password); a password set there needs no change at
  first sign-in.
- Installing again on the same address updates the recorder and keeps its
  cameras, recordings and settings. The portal keeps its existing entry,
  switches to the new access key and the recorder revokes every other
  portal access key (it logs each one), so no old key stays valid.
- Updating a recorder from the portal (Update, or Update all recorders)
  also revokes every portal access key on it except the one the portal
  uses (needs **Allow portal sign-in** on that key).

## Install from your computer

From the repository folder (`Gundil-NVR`) on your computer (Linux, macOS, or Windows
with WSL or Git Bash), install or update a recorder at a site over SSH:

```bash
recorder/deploy.sh pi@192.168.10.20 --recordings-dir /mnt/usb/recordings
```

```bash
recorder/deploy.sh root@192.168.10.1 --recordings-dir /mnt/sda1/recordings
```

```bash
recorder/deploy.sh admin@192.168.10.30 --recordings-dir 'D:\Recordings'
```

The first is a Linux board or PC, the second an OpenWrt router (sign in as
root), the third a Windows PC. The script copies the recorder to the site
machine, detects Windows, OpenWrt or Linux, runs the matching installer below,
and removes the copy.

- Linux: `sudo` is used when you don't sign in as root, so it may ask for your
  password.
- Windows: the PC needs the **OpenSSH Server** optional feature turned on
  (Settings → Apps → Optional features), and the account must be in the
  Administrators group. For key sign-in as an administrator, the key goes in
  `C:\ProgramData\ssh\administrators_authorized_keys`.

Other options: `--port <port>` (default 8090) and `--ssh-port <port>`. Run it
again to update; cameras, accounts, settings and recordings are kept. The
first install prints the first sign-in.

The site machine must be reachable over SSH from your computer, for example
over the site's VPN.

## Reset a recorder from your computer

```bash
recorder/reset.sh pi@192.168.10.20
```

Works with the same machines as `deploy.sh`: Linux (x86_64, Raspberry Pi,
Orange Pi, …), OpenWrt and Windows. It asks you to type `RESET` (`--yes`
skips that), stops the service, and deletes the recorder's cameras, accounts,
portal access keys and settings. It then starts the service again and prints
the new admin account, which must choose a new password at first sign-in.

- Kept: the recordings folder setting, and the recordings, unless you add
  `--delete-recordings`.
- A backup of the old configuration goes to `<data folder>/backups` on the
  site machine.
- Afterwards, create a new portal access key on the recorder and update it in
  the portal (Recordings → Edit).

On the machine itself, with the service stopped and as root or
Administrator, the same is `gundilnvr-recorder reset`.

## Release files

Each release on GitHub (tag `recorder-v<version>`) has:

- `gundilnvr-recorder-<version>-linux.tar.gz`: unpack it, then in its folder run
  `sudo sh linux/install.sh` (options below).
- `gundilnvr-recorder-<version>-openwrt.tar.gz`: copy it to the router
  (`scp -O`), unpack it in `/tmp` (`tar xzf`), then in its folder run
  `sh openwrt/install.sh` (options below).
- `Gundil-Recorder-Setup-<version>.exe`: the Windows setup (see Install on
  Windows).
- `SHA256SUMS`: the checksums of the files.

To make a release, raise `__version__` in `sprec/__init__.py`, push it to
`main`, then push the tag `recorder-v<version>`. Or start **Actions → Recorder
release → Run workflow** on GitHub. The workflow
(`.github/workflows/recorder-release.yml`) runs on a self-hosted runner with
the labels `self-hosted`, `Linux` and `X64`. It runs
`scripts/build-recorder-release.sh`, which also builds the files on your own
computer, in `recorder-dist/release/`. The build stops when a file holds an
old product name.

## Install on Linux (x86_64, Raspberry Pi, Orange Pi, …)

Copy the `recorder` folder to the machine, then:

```bash
sudo sh recorder/linux/install.sh --recordings-dir /mnt/usb/recordings
```

This installs Python 3 and ffmpeg if missing (apt, dnf or pacman), creates a
`sprec` system account, installs the program in `/opt/gundilnvr-recorder`,
starts the `gundilnvr-recorder` systemd service on port 8090, and prints the
first sign-in. Run the same command to update; data is kept.

- Data (settings, accounts, keys): `/var/lib/gundilnvr-recorder`
- Service options (port, HTTPS): `/etc/default/gundilnvr-recorder`
- Logs: `journalctl -u gundilnvr-recorder`
- Without `--recordings-dir`, recordings go to
  `/var/lib/gundilnvr-recorder/recordings` (the system disk). A folder on
  another disk must be writable by the `sprec` account:
  `sudo install -d -o sprec -g sprec /mnt/usb/recordings`. Mount the disk at
  boot (`/etc/fstab`) so recording resumes after a restart.
- ffmpeg without an H.264 decoder (Fedora's `ffmpeg-free`, minimal builds):
  a static ffmpeg build is used instead, in `/opt/gundilnvr-recorder-ffmpeg`
  (`SPREC_FFMPEG` in `/etc/default/gundilnvr-recorder`). Install recorder in
  the portal and `deploy.sh` bring it (downloaded once on the portal server
  or your computer); otherwise the installer downloads it (MD5 checked,
  `--no-ffmpeg-download` skips it). Same as on OpenWrt, below.

## Install on OpenWrt

Python 3 and ffmpeg need about 40 MB, so use a router with enough space: eMMC,
a USB disk as extroot, or an x86 / Raspberry Pi OpenWrt build. Recordings go to
`/root/recordings` unless you choose another folder: fine on routers with large
eMMC storage (several GB free); on small flash use a USB disk or SD card
(`--recordings-dir`, or LuCI → Storage), which also spares the flash.

```bash
scp -O -r recorder root@192.168.1.1:/tmp/
ssh root@192.168.1.1 sh /tmp/recorder/openwrt/install.sh --recordings-dir /mnt/sda1/recordings
```

Then in LuCI: **Services → Gundil Recorder**:

- **Overview:** service state, start/stop, disk and camera status, and a link to the
  recorder's web interface.
- **Cameras:** add, edit and remove RTSP cameras.
- **Storage:** mounted disks, recordings folder, free-space and per-camera file
  limits, and cleanup.
- **Accounts & portal access:** recorder sign-ins (web and CLI) and portal access
  keys.
- **Service:** listen address, port, HTTPS (UCI `/etc/config/gundilnvr-recorder`).

LuCI pages use the router's own root sign-in. The recorder web interface and
command line use the recorder's admin account. Settings and accounts are kept in
`/etc/gundilnvr-recorder`, which survives a firmware upgrade.

### When recording fails with "cannot read the video size"

OpenWrt's ffmpeg packages (even `libffmpeg-full`) leave out the H.264 and H.265
software decoders (patents). On a router without a hardware video decoder,
ffmpeg then cannot read the picture size of the camera stream, and MP4 needs
it: recording stops with "dimensions not set". `ffmpeg -decoders | grep 264`
shows only `h264_v4l2m2m` (or nothing).

Installing handles this: when the router's ffmpeg has no H.264 decoder, a
static ffmpeg build for the router's processor (johnvansickle.com, about 40 MB
to download, checked against its published MD5) is put in
`/usr/lib/gundilnvr-recorder-ffmpeg`, and the UCI option `ffmpeg` points to it.

- **Install recorder in the portal** and **`deploy.sh`** download it on the
  portal server (or your computer), keep it for later installs (portal:
  `ffmpeg-static` in its data folder; `deploy.sh`: `~/.cache/gundilnvr-recorder-ffmpeg`)
  and copy it to the router over SSH: **the router needs no internet access**.
  The router needs about 200 MB free.
- If that download fails, or **`openwrt/install.sh`** is run on the router by
  hand, the router downloads it itself (needs internet access there and about
  250 MB free; `--no-ffmpeg-download` skips it).
- Updates from the portal leave it in place. If none of this worked, the
  installer says so; then do it by hand.

By hand: use a static ffmpeg build for the router's processor (`uname -m`), on
the USB disk or internal storage with room. For example for aarch64, from a PC (the build is about 80 MB; static
builds: https://johnvansickle.com/ffmpeg/):

```bash
curl -LO https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz
tar xf ffmpeg-release-arm64-static.tar.xz
scp -O ffmpeg-*-arm64-static/ffmpeg root@192.168.1.1:/mnt/sda1/ffmpeg
```

Then on the router:

```bash
chmod +x /mnt/sda1/ffmpeg && /mnt/sda1/ffmpeg -hide_banner -decoders | grep " h264 "
uci set gundilnvr-recorder.main.ffmpeg=/mnt/sda1/ffmpeg && uci commit gundilnvr-recorder
/etc/init.d/gundilnvr-recorder restart
```

## Install on Windows (service)

Windows 10 or 11, or Windows Server 2016 or newer, 64-bit. Not every Windows PC
has SSH, so Windows has its own setup program instead of Install recorder:

1. In the portal: **Settings → Recorders → Windows → Download Windows
   installer** (`Gundil-Recorder-Setup.exe`), and run it on the PC. It
   asks for administrator rights and for the port (8090 unless another
   program on the PC uses it; it is remembered for later updates, and
   `Gundil-Recorder-Setup.exe /PORT=8091` preselects one), installs the
   service (below), and ends by showing the PC's address, e.g.
   `192.168.1.50:8090`. If the port is taken, the setup says by which
   program; run it again and choose another.
2. Within 24 hours, in the portal: **Add Windows recorder**, choose the site
   and enter that address. The portal checks that the recorder answers and
   pairs with it: the recorder gives the portal an access key with every
   permission, revokes any other key, and closes pairing. It then takes the
   site's name and cameras.

Pairing is open only after the setup ran, for 24 hours, and only once. To pair
again (another portal, or a new key), run the setup again; on the PC,
`gundilnvr-recorder --local pairing open` (Administrator window) does the
same. Running the setup again also updates the recorder and keeps its data.
Remove it in **Settings → Apps** (Gundil Recorder); settings and
recordings in `C:\ProgramData\Gundil Recorder` are kept.

The setup carries everything the recorder needs, so the PC needs no internet
access: a portable Python 3.12 (installed in
`C:\Program Files\Gundil Recorder\python`, separate from any other
Python on the PC), ffmpeg 7.1 (Gyan's essentials build, GPLv3: its license is
installed in `licenses\`) and WinSW. It is about 50 MB.

The portal's Docker image builds the setup with NSIS, downloading those three
at pinned versions and checking their checksums (the server needs access to
github.com while building); see `recorder/windows/fetch-bundled.sh`. Without
Docker, run `scripts/build-windows-setup.sh` (needs `makensis`, `curl` and
`unzip`).

### Install by hand (PowerShell)

Copy the `recorder` folder to the PC, open **PowerShell as Administrator** in
it, and run:

```powershell
powershell -ExecutionPolicy Bypass -File windows\install.ps1 -RecordingsDir D:\Recordings
```

The installer:

- uses an installed Python 3, or installs it with winget;
- downloads ffmpeg (the gyan.dev "essentials" build) and WinSW, the service
  wrapper. Use `-FfmpegPath` and `-WinswPath` to give local copies instead,
  for example on a PC without internet access;
- installs the program in `C:\Program Files\Gundil Recorder`;
- keeps data in `C:\ProgramData\Gundil Recorder`, readable only by
  Administrators;
- registers the Windows service **Gundil Recorder**, which starts at boot
  and restarts if it stops;
- opens the port (default 8090, `-Port` to change) in Windows Firewall;
- prints the first sign-in.

Run it again to update; cameras, accounts, settings and recordings are kept.

- Service: `services.msc`, or `Stop-Service GundilRecorder` /
  `Start-Service GundilRecorder`.
- Logs: `C:\ProgramData\Gundil Recorder\logs`.
- Command line: `gundilnvr-recorder login`, in a new window after
  installing. `--local` works in an Administrator window.
- Remove: `windows\uninstall.ps1` keeps the data; add `-RemoveData` to
  delete it.
- The service runs as LocalSystem. Use a local disk for the recordings; mapped
  network drives are not visible to services.

## First sign-in

The first start creates the account `admin` with a random password, printed
by the installer and kept in `<data folder>/initial-admin-password`. Signing
in with it (web or CLI) asks for a new password straight away; nothing else
works until then, and the file is deleted afterwards. Accounts added later
also choose their own password at first sign-in. Passwords need at least 8
characters and cannot be the username.

**Sign-out after inactivity:** 30 minutes by default. In the web interface,
mouse, keyboard and touch count as activity, a warning appears one minute
before, and activity in any open tab keeps the others signed in. On the
command line, each command counts; after 30 minutes without one, run
`gundilnvr-recorder login` again. The recorder itself ends idle sessions
(after the limit plus 2 minutes), so a closed browser tab expires too. Change
it on the Storage page, in LuCI → Storage, or with
`gundilnvr-recorder storage set --idle-minutes N` (0 = off, otherwise 5-1440).

## One account: admin

The recorder has a single account, **admin**, for its web interface and
command line; there are no other accounts. Portal admins open the recorder
from the portal without a password (see Install from the portal), and the
portal can set the admin password (Settings → Recorders → Change admin password).

## Web interface

`http://<recorder address>:8090/`:

- **Status:** what each camera is doing, the disk, and the cleanup rule.
- **Recordings:** pick a camera and a day, then play, download or step
  through the 5-minute files.
- **Cameras:** RTSP address, TCP or UDP, and on/off for each camera.
- **Storage:** site name, recordings folder, keep-free percentage, maximum
  files per camera, and cleanup.
- **Portal access:** keys for the Gundil portal.

## Command line

```bash
gundilnvr-recorder login                 # saves a session in ~/.config/gundilnvr-recorder
gundilnvr-recorder status
gundilnvr-recorder cameras list
gundilnvr-recorder cameras add --name "Gate" --url "rtsp://user:pass@192.168.1.64:554/stream1"
gundilnvr-recorder cameras edit <id> --disable
gundilnvr-recorder cameras remove <id> --delete-recordings
gundilnvr-recorder recordings --camera <id> --date 2026-11-23
gundilnvr-recorder storage show
gundilnvr-recorder storage set --recordings-dir /mnt/usb/recordings --min-free-percent 10 --max-files-per-camera 2016
gundilnvr-recorder storage cleanup
sudo gundilnvr-recorder --local users passwd      # set the admin password
gundilnvr-recorder keys add --name "Gundil portal"
gundilnvr-recorder keys set <id> --allow-manage yes --allow-update yes
gundilnvr-recorder passwd
gundilnvr-recorder logout
```

`--url http://host:8090` manages another recorder. `--json` gives
machine-readable output. Root can use `--local` instead of signing in. It
reads the service's local token from the data folder, which only root and the
service account can read; LuCI uses the same token.

## Connecting the Gundil portal

The portal adds a recorder by installing it: **Settings → Recorders → Install
recorder** (see above). That creates the portal's access key on the recorder
and saves it in the portal. A recorder installed with `deploy.sh` is added
the same way: Install recorder on that machine updates it, keeps its data and
adds it to the portal.

Keys are never typed into the portal. To give the portal a new key, run
**Install recorder** on the machine again: the recorder gets a new key and
every other key on it is revoked.

By default the key is read-only. It can list cameras and play recordings, but
it cannot see camera addresses or passwords, or change anything. Four
permissions can be added (keys made by Install recorder have all four):

- **Allow managing recordings** (`--allow-manage`): portal admins can delete
  this site's recordings and change its maximum number of files per camera
  and its site name.
- **Allow managing cameras** (`--allow-cameras`): the portal keeps this
  recorder's cameras in step with its site's cameras on the portal's
  Cameras page (name and main-stream address), adding, updating and
  removing them. Cameras you add on the recorder itself under other names
  are left alone; one with the same name as a portal camera is taken over.
  The portal then sees the camera addresses, with their passwords; the
  portal shows them to admins only and never writes them to its activity
  log.
- **Allow software updates** (`--allow-update`): portal admins can install new
  versions of the recorder program (see below).

- **Allow portal sign-in** (`--allow-signin`): portal admins open this web
  interface without a password (one-time links) and can set account
  passwords, such as the admin password. This is full control of the
  recorder; taking the permission away (or revoking the key) ends those
  sessions at once.

Tick them when creating the key, or later in the key list (**Portal access**;
`keys set <id> --allow-update yes`; LuCI: *Accounts & portal access*), without
a new key. Revoke a key on the recorder at any time.

## Updating from the portal

New versions can be installed from the
portal (admins only): **Settings → Recorders** lists every recorder with its
version; **Update** on a recorder's row installs the portal's version there.
**Update all recorders** checks every recorder, lists which are up to
date, which can be updated and which cannot (and why), then updates them
three at a time and shows each result. The portal shows each recorder's
version and build, and whether it matches the recorder program included with
the portal. Deploying the portal
(`scripts/deploy.sh`) brings the newest recorder program with it.

- The key must have **Allow software updates**.
- The recorder checks the package (only program files, unchanged on the way),
  test-loads it with its own Python, installs it in its data folder (`app`)
  and restarts. Recording pauses for a few seconds.
- If the new version does not start, or stops within its first minute, the
  recorder goes back to the previous version by itself. The portal shows
  "Last update failed".
- This updates the program only. Changes to the service setup (systemd unit,
  Windows service, OpenWrt LuCI pages) still need `deploy.sh`.
- A recorder not started by its service must be updated with `deploy.sh`.
  `deploy.sh` always replaces a version installed from the portal.
- A first installation cannot come from the portal: there is nothing at the
  site to talk to yet. Use `deploy.sh`.

## Deleting recordings

On the recorder's **Recordings** page, **Delete recordings** deletes all
recordings, or all of one camera's, after you type `DELETE`. From the command
line:

```bash
gundilnvr-recorder recordings --delete
```

```bash
gundilnvr-recorder recordings --delete --camera "Gate North"
```

In the portal, admins have the same button on the Recordings page, if the
recorder's key allows deleting. In every case, the file being recorded right
now is kept and recording continues. Deletions are logged on the recorder
(service log) and in the portal's activity log.

The portal server, not the browser, connects to the recorder. Allow the
portal server's address to reach port 8090, ideally over a VPN (WireGuard,
OpenVPN, a site-to-site tunnel). Across the open internet, turn on HTTPS
(`--tls-cert` / `--tls-key`, or the Service tab in LuCI) and allow only the
portal's address in the firewall.

## Uninstalling

From the portal: **Settings → Recorders → Uninstall** on the recorder's row
(type its address to confirm). The recorder removes its service and program
from the machine, on every platform, deletes its recordings (only `*.mp4` in
its camera folders), settings and accounts, and the portal forgets it. When
the recorder cannot do it (offline, or a version without uninstall), the
dialog offers **Remove from portal only**, which changes nothing on the
machine.

How each platform does it (the service cannot remove itself while running):

- **OpenWrt:** the service (root) starts `sprec/uninstallers/openwrt.sh` from
  a copy in `/tmp`. It also removes the LuCI pages and the static ffmpeg.
- **Linux:** the service runs as the unprivileged `sprec` account, so it only
  writes `/var/lib/gundilnvr-recorder/uninstall-request`; the root systemd
  unit `gundilnvr-recorder-uninstall.path` then runs
  `/opt/gundilnvr-recorder/sprec/uninstallers/linux.sh`.
- **Windows:** the service (SYSTEM) starts `sprec\uninstallers\windows.ps1`
  through a one-time scheduled task; it also removes the Add/Remove Programs
  entry and the firewall rule.

The portal's key needs full control ("Can sign in from the portal"), which
recorders installed from the portal have. By hand on the machine: run the same
script as root/Administrator (`--delete-data` / `-RemoveData` to delete the
data too).

## Tests

```bash
cd recorder && python3 -m unittest discover -s tests
```
