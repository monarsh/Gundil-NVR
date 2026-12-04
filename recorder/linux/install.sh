#!/bin/sh
# Install or update Gundil Recorder on a Linux machine with systemd:
# x86_64 PCs and servers, Raspberry Pi (Raspberry Pi OS), Orange Pi (Armbian,
# Orange Pi OS), and most other single-board computers running Debian, Ubuntu,
# Fedora or Arch. Run as root from the recorder/ folder:
#
#   sudo sh linux/install.sh
#   sudo sh linux/install.sh --recordings-dir /mnt/usb/recordings --port 8090
#
# --site-name NAME sets the site name (shown on the sign-in page and to the
# portal). --create-portal-key also creates a portal access key (manage recordings,
# software updates) and prints it as PORTAL_KEY=... (used by the portal).
#
# Running it again updates the program and keeps accounts, cameras and recordings.
#
# When the system's ffmpeg has no H.264 decoder (Fedora's ffmpeg-free, minimal
# builds), a static ffmpeg build is used instead, kept in
# /opt/gundilnvr-recorder-ffmpeg: one deploy.sh / the portal copied here
# (--ffmpeg-file FILE), else downloaded (johnvansickle.com, MD5 checked).
# --no-ffmpeg-download skips the download.
set -eu

PORT=8090
REC_DIR=""
NEW_KEY=0
SITE_NAME=""
FF_FILE=""
FF_DOWNLOAD=1
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift ;;
    --recordings-dir) REC_DIR="$2"; shift ;;
    --create-portal-key) NEW_KEY=1 ;;
    --site-name) SITE_NAME="$2"; shift ;;
    --ffmpeg-file) FF_FILE="$2"; shift ;;
    --no-ffmpeg-download) FF_DOWNLOAD=0 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo sh linux/install.sh)"
command -v systemctl >/dev/null 2>&1 || die "systemd is required (for OpenWrt use openwrt/install.sh)"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$SRC/sprec/server.py" ] || die "run this from the recorder folder of the Gundil repository"

# 1. Python 3 and ffmpeg.
need=""
command -v python3 >/dev/null 2>&1 || need="$need python3"
command -v ffmpeg >/dev/null 2>&1 || need="$need ffmpeg"
if [ -n "$need" ]; then
  echo "Installing:$need"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q $need
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y $need
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm $(echo "$need" | sed 's/python3/python/')
  else
    die "install$need with your package manager, then run this again"
  fi
fi
python3 -c 'import sys; sys.exit(sys.version_info < (3, 7))' || die "Python 3.7 or newer is required"
. "$SRC/common/static-ffmpeg.sh"
static_ffmpeg_setup /opt/gundilnvr-recorder-ffmpeg

# 2. Service account and folders.
if ! id sprec >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/gundilnvr-recorder --shell /usr/sbin/nologin sprec 2>/dev/null \
    || useradd -r -d /var/lib/gundilnvr-recorder -s /sbin/nologin sprec
fi
install -d -o sprec -g sprec -m 700 /var/lib/gundilnvr-recorder

# 3. Program files (replaced on every run; data is elsewhere).
rm -rf /opt/gundilnvr-recorder.new
mkdir -p /opt/gundilnvr-recorder.new
cp -R "$SRC/sprec" "$SRC/bin" /opt/gundilnvr-recorder.new/
find /opt/gundilnvr-recorder.new -name '__pycache__' -prune -exec rm -rf {} +
rm -rf /opt/gundilnvr-recorder.old
[ -d /opt/gundilnvr-recorder ] && mv /opt/gundilnvr-recorder /opt/gundilnvr-recorder.old
mv /opt/gundilnvr-recorder.new /opt/gundilnvr-recorder
rm -rf /opt/gundilnvr-recorder.old
chmod 755 /opt/gundilnvr-recorder/bin/gundilnvr-recorder
ln -sf /opt/gundilnvr-recorder/bin/gundilnvr-recorder /usr/local/bin/gundilnvr-recorder
# A version installed earlier by a portal update gives way to this one.
rm -rf /var/lib/gundilnvr-recorder/app /var/lib/gundilnvr-recorder/app.new \
  /var/lib/gundilnvr-recorder/app.prev /var/lib/gundilnvr-recorder/app.failed \
  /var/lib/gundilnvr-recorder/update-state.json

# 4. Service.
if [ ! -f /etc/default/gundilnvr-recorder ]; then
  cat > /etc/default/gundilnvr-recorder <<EOF
# Gundil Recorder service options (systemctl restart gundilnvr-recorder after changes)
SPREC_LISTEN=0.0.0.0:$PORT
# HTTPS: SPREC_EXTRA_ARGS="--tls-cert /etc/ssl/sprec.crt --tls-key /etc/ssl/sprec.key"
SPREC_EXTRA_ARGS=
EOF
fi
# The ffmpeg to use: a static build when the system's has no H.264 decoder.
if [ -n "$FFMPEG_OPT" ]; then
  sed -i '/^SPREC_FFMPEG=/d' /etc/default/gundilnvr-recorder
  echo "SPREC_FFMPEG=$FFMPEG_OPT" >> /etc/default/gundilnvr-recorder
else
  sed -i '\#^SPREC_FFMPEG=/opt/gundilnvr-recorder-ffmpeg/#d' /etc/default/gundilnvr-recorder
fi
cp "$SRC/linux/gundilnvr-recorder.service" /etc/systemd/system/gundilnvr-recorder.service
# Uninstall from the portal (see sprec/uninstallers/linux.sh).
cp "$SRC/linux/gundilnvr-recorder-uninstall.path" "$SRC/linux/gundilnvr-recorder-uninstall.service" /etc/systemd/system/
rm -f /var/lib/gundilnvr-recorder/uninstall-request
systemctl daemon-reload
systemctl enable gundilnvr-recorder >/dev/null 2>&1
systemctl enable --now gundilnvr-recorder-uninstall.path >/dev/null 2>&1 || true
systemctl restart gundilnvr-recorder

# 5. Optional recordings folder (USB disk, SD card, hard disk).
LISTEN_PORT="$(sed -n 's/^SPREC_LISTEN=.*:\([0-9]*\)$/\1/p' /etc/default/gundilnvr-recorder)"
export SPREC_URL="http://127.0.0.1:${LISTEN_PORT:-$PORT}"
for _ in $(seq 1 20); do
  [ -f /var/lib/gundilnvr-recorder/local.token ] && gundilnvr-recorder --local status >/dev/null 2>&1 && break
  sleep 1
done
if [ -n "$REC_DIR" ]; then
  install -d -o sprec -g sprec -m 750 "$REC_DIR"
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

echo
echo "Gundil Recorder is running: http://$(hostname -I 2>/dev/null | awk '{print $1}'):${LISTEN_PORT:-$PORT}/"
if [ -f /var/lib/gundilnvr-recorder/initial-admin-password ]; then
  echo "First sign-in: user admin, password $(cat /var/lib/gundilnvr-recorder/initial-admin-password)"
  echo "  (you will be asked to choose a new password; the file holding this one is then deleted)"
fi
echo "Command line: gundilnvr-recorder login   (then: gundilnvr-recorder status)"
echo "A recordings folder on another disk must be writable by the 'sprec' user:"
echo "  sudo install -d -o sprec -g sprec /mnt/usb/recordings"
