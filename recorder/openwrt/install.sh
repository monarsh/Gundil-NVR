#!/bin/sh
# Install or update Gundil Recorder and its LuCI pages on OpenWrt.
# Copy the recorder folder to the router, then run this on the router:
#
#   scp -O -r recorder root@192.168.1.1:/tmp/
#   ssh root@192.168.1.1 sh /tmp/recorder/openwrt/install.sh
#   ssh root@192.168.1.1 sh /tmp/recorder/openwrt/install.sh --recordings-dir /mnt/sda1/recordings
#
# Needs about 40 MB of free space for Python 3 and ffmpeg (a router with a USB
# disk as extroot, eMMC, or an x86 / Raspberry Pi OpenWrt build), and a USB disk
# or SD card for the recordings. Running it again updates the program and keeps
# cameras, accounts and recordings. --site-name NAME sets the site name.
# --create-portal-key also creates a portal
# access key and prints it as PORTAL_KEY=... (used by the portal).
# --ffmpeg-file FILE: a static ffmpeg already copied here (deploy.sh and the
# portal bring one, so the router needs no internet); it is moved into place.
#
# OpenWrt's ffmpeg has no H.264/H.265 software decoder (patents), which many
# cameras need. When it lacks one, a static ffmpeg build (johnvansickle.com,
# about 80 MB, checked against its published MD5) is downloaded to
# /usr/lib/gundilnvr-recorder-ffmpeg and used instead; it needs internet
# access and the space. --no-ffmpeg-download skips that.
set -eu

REC_DIR=""
PORT_ARG=""
NEW_KEY=0
SITE_NAME=""
FF_DOWNLOAD=1
FF_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --recordings-dir) REC_DIR="$2"; shift ;;
    --port) PORT_ARG="$2"; shift ;;
    --create-portal-key) NEW_KEY=1 ;;
    --site-name) SITE_NAME="$2"; shift ;;
    --no-ffmpeg-download) FF_DOWNLOAD=0 ;;
    --ffmpeg-file) FF_FILE="$2"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
[ -f /etc/openwrt_release ] || die "this is not OpenWrt (use linux/install.sh)"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$SRC/sprec/server.py" ] || die "run this from the copied recorder folder"

# 1. Python 3 and ffmpeg (OpenWrt 24.10 and older: opkg; newer: apk).
need=""
command -v python3 >/dev/null 2>&1 || need="$need python3"
command -v ffmpeg >/dev/null 2>&1 || need="$need ffmpeg"
if [ -n "$need" ]; then
  echo "Installing:$need"
  if command -v apk >/dev/null 2>&1; then
    apk update && apk add $need
  else
    opkg update && opkg install $need
  fi || die "could not install$need (not enough space? see df -h /overlay)"
fi

# 1b. An ffmpeg that can read H.264 (see above).
. "$SRC/common/static-ffmpeg.sh"
static_ffmpeg_setup /usr/lib/gundilnvr-recorder-ffmpeg
# The upload folder deploy.sh uses (only that one: --ffmpeg-file could be any file).
rm -rf /usr/lib/.sprec-ffmpeg-upload 2>/dev/null || true

# 2. Program.
rm -rf /usr/lib/gundilnvr-recorder
mkdir -p /usr/lib/gundilnvr-recorder
cp -R "$SRC/sprec" "$SRC/bin" /usr/lib/gundilnvr-recorder/
find /usr/lib/gundilnvr-recorder -name '__pycache__' -prune -exec rm -rf {} + 2>/dev/null || true
chmod 755 /usr/lib/gundilnvr-recorder/bin/gundilnvr-recorder
ln -sf /usr/lib/gundilnvr-recorder/bin/gundilnvr-recorder /usr/bin/gundilnvr-recorder
# A version installed earlier by a portal update gives way to this one.
OLD_DATA="$(uci -q get gundilnvr-recorder.main.data_dir || echo /etc/gundilnvr-recorder)"
if [ -n "$OLD_DATA" ] && [ -d "$OLD_DATA" ]; then
  rm -rf "$OLD_DATA/app" "$OLD_DATA/app.new" "$OLD_DATA/app.prev" "$OLD_DATA/app.failed" "$OLD_DATA/update-state.json"
fi

# 3. Service, LuCI pages, rpcd plugin. Keep an existing UCI config.
[ -f /etc/config/gundilnvr-recorder ] && cp /etc/config/gundilnvr-recorder /tmp/sprec-uci.keep
cp -R "$SRC/openwrt/files/." /
# LuCI pages and the rpcd plugin are part of the program (sprec/luci), so
# portal updates bring them too (see sprec/luci_sync.py).
cp -R "$SRC/sprec/luci/." /
[ -f /tmp/sprec-uci.keep ] && mv /tmp/sprec-uci.keep /etc/config/gundilnvr-recorder
if [ -n "$PORT_ARG" ]; then
  uci set gundilnvr-recorder.main.port="$PORT_ARG" && uci commit gundilnvr-recorder
fi
if [ -n "$FFMPEG_OPT" ]; then
  uci set gundilnvr-recorder.main.ffmpeg="$FFMPEG_OPT" && uci commit gundilnvr-recorder
fi
chmod 755 /etc/init.d/gundilnvr-recorder /usr/libexec/rpcd/gundilnvr-recorder
/etc/init.d/gundilnvr-recorder enable
/etc/init.d/gundilnvr-recorder restart
/etc/init.d/rpcd restart
rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache 2>/dev/null || true

# 4. Wait for the service, then set the recordings folder if given.
DATA="$(uci -q get gundilnvr-recorder.main.data_dir || echo /etc/gundilnvr-recorder)"
PORT="$(uci -q get gundilnvr-recorder.main.port || echo 8090)"
export SPREC_URL="http://127.0.0.1:$PORT" SPREC_DATA="$DATA"
i=0
while [ $i -lt 30 ]; do
  gundilnvr-recorder --local status >/dev/null 2>&1 && break
  i=$((i + 1)); sleep 1
done
if [ -n "$REC_DIR" ]; then
  mkdir -p "$REC_DIR"
  gundilnvr-recorder --local storage set --recordings-dir "$REC_DIR" >/dev/null
  echo "Recordings folder: $REC_DIR"
fi
if [ -n "$SITE_NAME" ]; then
  gundilnvr-recorder --local storage set --site-name "$SITE_NAME" >/dev/null
  echo "Site name: $SITE_NAME"
fi
if [ "$NEW_KEY" = 1 ]; then
  # For an installation started from the portal: a key it can use at once.
  KEY_OUT="$(gundilnvr-recorder --local keys add --name "Gundil portal" --allow-manage --allow-cameras --allow-update --allow-signin --replace-others)" \
    || die "could not create a portal access key"
  KEY="$(printf '%s\n' "$KEY_OUT" | sed -n 's/^ *\(sprk_[A-Za-z0-9_-]*\) *$/\1/p' | tail -n 1)"
  [ -n "$KEY" ] || die "could not create a portal access key"
  echo "PORTAL_KEY=$KEY"
fi

LAN="$(uci -q get network.lan.ipaddr || echo '<router address>')"
echo
echo "Gundil Recorder is installed."
echo "  LuCI:          Services → Gundil Recorder"
echo "  Web interface: http://${LAN%%/*}:$PORT/"
if [ -f "$DATA/initial-admin-password" ]; then
  echo "  First sign-in (web and CLI): user admin, password $(cat "$DATA/initial-admin-password")"
  echo "  You will be asked to choose a new password."
fi
[ -n "$REC_DIR" ] || echo "  Recordings: /root/recordings (change it in LuCI → Storage, e.g. to a USB disk)."
