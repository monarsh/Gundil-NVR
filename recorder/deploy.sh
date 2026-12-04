#!/usr/bin/env bash
# Install or update Gundil Recorder at a remote site FROM YOUR COMPUTER over
# SSH. Run it on your computer (Linux, macOS, or Windows with WSL / Git Bash):
#
#   recorder/deploy.sh pi@192.168.10.20 --recordings-dir /mnt/usb/recordings
#   recorder/deploy.sh root@192.168.10.1 --recordings-dir /mnt/sda1/recordings   (OpenWrt)
#   recorder/deploy.sh admin@192.168.10.30 --recordings-dir 'D:\Recordings'      (Windows)
#   recorder/deploy.sh user@host --port 8091 --ssh-port 2222
#
# It copies the recorder to the site machine, finds out whether it runs
# Windows, OpenWrt or another Linux, and runs the matching installer there
# (windows\install.ps1, openwrt/install.sh or linux/install.sh), then removes
# the copy. Linux: sudo is used when you do not sign in as root (it may ask
# for your password). OpenWrt: sign in as root. Windows: the OpenSSH Server
# feature must be on, and the account must be in the Administrators group.
# Running it again updates the recorder and keeps its cameras, accounts,
# settings and recordings. The first install prints the first sign-in.
#
# Used by the portal (Recordings → Install recorder) with:
#   --password-env       the SSH password (also used for sudo) is in the
#                        environment variable SPREC_SSH_PASSWORD; never asked
#                        on a terminal and never written to disk
#   --known-hosts FILE   remember site host keys in FILE (new hosts accepted)
#   --create-portal-key  create a portal access key, printed as PORTAL_KEY=...
#   --site-name NAME     the recorder's site name (Storage page)
#   --no-windows         refuse Windows PCs (the portal installs those with the
#                        Windows setup, Gundil-Recorder-Setup.exe)
#   --ffmpeg-cache DIR   where to keep static ffmpeg builds (below)
#
# Linux and OpenWrt: when the site machine's ffmpeg has no H.264 decoder
# (OpenWrt's never has; Fedora's ffmpeg-free; minimal builds), a static ffmpeg
# build for its processor is downloaded HERE, on this computer
# (johnvansickle.com, MD5 checked, kept in the cache folder, default
# ~/.cache/gundilnvr-recorder-ffmpeg, for later installs) and copied to the
# site machine, so it needs no internet access for it. If this computer cannot
# download it either, the site machine tries itself.
set -euo pipefail

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")"

TARGET=""
SSH_PORT=""
REC_DIR=""
PORT=""
PASSWORD_ENV=0
KNOWN_HOSTS=""
NEW_KEY=0
SITE_NAME=""
NO_WINDOWS=0
FF_CACHE="${XDG_CACHE_HOME:-${HOME:-/tmp}/.cache}/gundilnvr-recorder-ffmpeg"
while [ $# -gt 0 ]; do
  case "$1" in
    --recordings-dir) REC_DIR="${2:?--recordings-dir needs a folder}"; shift ;;
    --port) PORT="${2:?--port needs a number}"; shift ;;
    --ssh-port) SSH_PORT="${2:?--ssh-port needs a number}"; shift ;;
    --password-env) PASSWORD_ENV=1 ;;
    --known-hosts) KNOWN_HOSTS="${2:?--known-hosts needs a file}"; shift ;;
    --create-portal-key) NEW_KEY=1 ;;
    --site-name) SITE_NAME="${2:?--site-name needs a name}"; shift ;;
    --no-windows) NO_WINDOWS=1 ;;
    --ffmpeg-cache) FF_CACHE="${2:?--ffmpeg-cache needs a folder}"; shift ;;
    -h|--help) sed -n '2,35p' "$SELF"; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$TARGET" ] || { echo "Only one site machine, please." >&2; exit 2; }; TARGET="$1" ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
[ -n "$TARGET" ] || die "give the site machine, for example: recorder/deploy.sh pi@192.168.10.20"
[ -f sprec/server.py ] && [ -f linux/install.sh ] && [ -f windows/install.ps1 ] || die "the recorder folder is incomplete"
command -v ssh >/dev/null 2>&1 || die "ssh is not installed on this computer"
case "$PORT" in ""|*[!0-9]*) [ -z "$PORT" ] || die "--port must be a number" ;; esac
case "$TARGET" in -*) die "the site machine cannot start with -" ;; esac

# One SSH connection for every step, so a password (if any) is asked once.
CTRL="$(mktemp -u "${TMPDIR:-/tmp}/sp-rec-XXXXXX")"
SSH_OPTS=(-o ControlMaster=auto -o ControlPath="$CTRL" -o ControlPersist=120)
SSH_OPTS+=(-o ConnectTimeout=20)
ASKPASS_DIR=""
if [ "$PASSWORD_ENV" = 1 ]; then
  [ -n "${SPREC_SSH_PASSWORD:-}" ] || die "--password-env: SPREC_SSH_PASSWORD is empty"
  # ssh asks this helper for the password; it prints the variable, so the
  # password is never stored in a file.
  ASKPASS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sp-askpass-XXXXXX")"
  printf '#!/bin/sh\nprintf "%%s\\n" "$SPREC_SSH_PASSWORD"\n' > "$ASKPASS_DIR/askpass"
  chmod 700 "$ASKPASS_DIR/askpass"
  export SSH_ASKPASS="$ASKPASS_DIR/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}"
  SSH_OPTS+=(-o NumberOfPasswordPrompts=1 -o PreferredAuthentications=password,keyboard-interactive -o PubkeyAuthentication=no)
fi
if [ -n "$KNOWN_HOSTS" ]; then
  SSH_OPTS+=(-o UserKnownHostsFile="$KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new)
fi
SCP_OPTS=("${SSH_OPTS[@]}")
if [ -n "$SSH_PORT" ]; then SSH_OPTS+=(-p "$SSH_PORT"); SCP_OPTS+=(-P "$SSH_PORT"); fi
cleanup() {
  ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true
  [ -z "$ASKPASS_DIR" ] || rm -f "$ASKPASS_DIR/askpass"
  [ -z "$ASKPASS_DIR" ] || rmdir "$ASKPASS_DIR" 2>/dev/null || true
}
trap cleanup EXIT

# UTF-16LE + base64 for PowerShell -EncodedCommand (iconv, or node).
utf16_base64() {
  if command -v iconv >/dev/null 2>&1; then
    iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\n'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(Buffer.from(require("fs").readFileSync(0, "utf8"), "utf16le").toString("base64"))'
  else
    die "iconv is needed on this computer to run commands on Windows"
  fi
}

pack() {
  # COPYFILE_DISABLE: no macOS ._ resource files in the archive.
  COPYFILE_DISABLE=1 tar czf - --exclude=__pycache__ --exclude=./tests --exclude=./deploy.sh .
}

echo "Connecting to $TARGET ..."
# Windows (cmd or PowerShell as the SSH shell) prints Windows_NT for one of
# these; a Unix shell prints neither.
PROBE="$(ssh "${SSH_OPTS[@]}" "$TARGET" 'echo %OS% $env:OS')" || die "cannot connect to $TARGET (wrong address, password or SSH port?)"

# ---------------------------------------------------------------- Windows
if echo "$PROBE" | grep -q "Windows_NT"; then
  echo "Site machine runs Windows."
  [ "$NO_WINDOWS" = 0 ] || die "this is a Windows PC: install it with the Windows setup instead (portal: Settings, Recorders, Windows)"
  # PowerShell single-quoted string: double any single quote.
  psq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }
  args=""
  [ -z "$REC_DIR" ] || args="$args -RecordingsDir $(psq "$REC_DIR")"
  [ -z "$PORT" ] || args="$args -Port $PORT"
  [ "$NEW_KEY" = 0 ] || args="$args -CreatePortalKey"
  [ -z "$SITE_NAME" ] || args="$args -SiteName $(psq "$SITE_NAME")"
  echo "Copying the recorder ..."
  pack > "${CTRL}.tgz"
  scp -q "${SCP_OPTS[@]}" "${CTRL}.tgz" "$TARGET:sprec-install.tgz" || { rm -f "${CTRL}.tgz"; die "copying to the site machine failed"; }
  rm -f "${CTRL}.tgz"
  # Run as PowerShell, passed base64-encoded so neither cmd nor PowerShell (the
  # SSH shell) changes any quote or $ in it.
  script="\$ErrorActionPreference = 'Stop'
\$zip = Join-Path \$HOME 'sprec-install.tgz'
\$dir = Join-Path \$env:TEMP 'gundilnvr-recorder-install'
if (Test-Path \$dir) { Remove-Item -Recurse -Force \$dir }
New-Item -ItemType Directory -Path \$dir | Out-Null
tar -xzf \$zip -C \$dir
if (\$LASTEXITCODE -ne 0) { Write-Host 'ERROR: could not unpack the recorder (tar)'; exit 1 }
Remove-Item -Force \$zip
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path \$dir 'windows\install.ps1')$args
\$code = \$LASTEXITCODE
Remove-Item -Recurse -Force \$dir
exit \$code"
  encoded="$(printf '%s' "$script" | utf16_base64)"
  echo "Installing ..."
  status=0
  ssh "${SSH_OPTS[@]}" "$TARGET" "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded" || status=$?
  [ "$status" = 0 ] || die "the installer on $TARGET failed (see above). The account must be in the Administrators group."
  exit 0
fi

# ---------------------------------------------------------------- Linux / OpenWrt
INFO="$(ssh "${SSH_OPTS[@]}" "$TARGET" 'if [ -f /etc/openwrt_release ]; then echo openwrt; else echo linux; fi; id -u')" \
  || die "cannot connect to $TARGET"
KIND="$(echo "$INFO" | sed -n 1p)"
UID_REMOTE="$(echo "$INFO" | sed -n 2p)"
echo "Site machine runs $( [ "$KIND" = openwrt ] && echo OpenWrt || echo Linux )."
if [ "$KIND" = openwrt ] && [ "$UID_REMOTE" != 0 ]; then
  die "sign in to OpenWrt as root (root@...)"
fi

TMP="/tmp/gundilnvr-recorder-install"
echo "Copying the recorder ..."
pack | ssh "${SSH_OPTS[@]}" "$TARGET" "rm -rf $TMP && mkdir -p $TMP && tar xzf - -C $TMP" \
  || die "copying to the site machine failed"

# Bring a static ffmpeg when the site machine's cannot decode H.264.
if [ "$KIND" = openwrt ]; then
  FF_REMOTE=/usr/lib/.sprec-ffmpeg-upload/ffmpeg; FF_PLACE=/usr/lib/gundilnvr-recorder-ffmpeg; FF_DF=/usr/lib
else
  FF_REMOTE=$TMP/ffmpeg-static/ffmpeg; FF_PLACE=/opt/gundilnvr-recorder-ffmpeg; FF_DF=/opt
fi
FF_SENT=0
static_ffmpeg() {   # arch -> path of the cached ffmpeg, or nothing
  local arch="$1" dir="$FF_CACHE/$1" url
  url="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-$arch-static.tar.xz"
  if [ -x "$dir/ffmpeg" ]; then echo "$dir/ffmpeg"; return 0; fi
  command -v curl >/dev/null 2>&1 && command -v xz >/dev/null 2>&1 || { echo "  (curl and xz are needed on this computer to download it)" >&2; return 1; }
  mkdir -p "$dir" && rm -rf "$dir/.dl" && mkdir "$dir/.dl" || return 1
  echo "Downloading a static ffmpeg build ($arch, about 40 MB) on this computer ..." >&2
  if curl -fsSL --retry 2 -o "$dir/.dl/ff.tar.xz" "$url" && curl -fsSL --retry 2 -o "$dir/.dl/ff.md5" "$url.md5" \
      && [ "$(md5sum "$dir/.dl/ff.tar.xz" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$dir/.dl/ff.md5")" ] \
      && (cd "$dir/.dl" && xz -dc ff.tar.xz | tar -x) && f="$(ls "$dir"/.dl/*/ffmpeg 2>/dev/null | head -n 1)" && [ -n "$f" ]; then
    mv "$f" "$dir/ffmpeg.part" && cp "$(dirname "$f")/GPLv3.txt" "$dir/" 2>/dev/null || true
    chmod 755 "$dir/ffmpeg.part" && mv "$dir/ffmpeg.part" "$dir/ffmpeg"
    rm -rf "$dir/.dl"
    echo "$dir/ffmpeg"
  else
    rm -rf "$dir/.dl"
    echo "  (download failed or the checksum did not match: $url)" >&2
    return 1
  fi
}
FF_INFO="$(ssh "${SSH_OPTS[@]}" "$TARGET" "h() { \"\$1\" -hide_banner -decoders 2>/dev/null | grep -q ' h264 '; }
  uname -m
  if ! command -v ffmpeg >/dev/null 2>&1 && [ $KIND != openwrt ]; then echo unknown
  elif h ffmpeg || { [ -x $FF_PLACE/ffmpeg ] && h $FF_PLACE/ffmpeg; }; then echo has; else echo need; fi
  d=$FF_DF; [ -d \$d ] || d=/; df -k \$d | awk 'NR==2 {print \$4}'")" || FF_INFO=""
FF_MACHINE="$(echo "$FF_INFO" | sed -n 1p)"
if [ "$(echo "$FF_INFO" | sed -n 2p)" = need ]; then
  case "$FF_MACHINE" in
    aarch64|arm64) FF_ARCH=arm64 ;; x86_64) FF_ARCH=amd64 ;; armv7*|armv6*) FF_ARCH=armhf ;; i?86) FF_ARCH=i686 ;; *) FF_ARCH="" ;;
  esac
  FF_FREE="$(echo "$FF_INFO" | sed -n 3p)"
  if [ -z "$FF_ARCH" ]; then
    echo "The site machine's ffmpeg has no H.264 decoder, and there is no static build for $FF_MACHINE."
  elif [ "${FF_FREE:-0}" -lt 200000 ] 2>/dev/null; then
    echo "The site machine's ffmpeg has no H.264 decoder; a static build needs about 200 MB free there, it has $((${FF_FREE:-0} / 1024)) MB."
  else
    echo "The site machine's ffmpeg has no H.264 decoder: bringing a static ffmpeg build ($FF_ARCH)."
    if FF_LOCAL="$(static_ffmpeg "$FF_ARCH")"; then
      echo "Copying ffmpeg to the site machine ..."
      if gzip -c "$FF_LOCAL" | ssh "${SSH_OPTS[@]}" "$TARGET" "rm -rf ${FF_REMOTE%/*} && mkdir -p ${FF_REMOTE%/*} && gunzip -c > $FF_REMOTE && chmod 755 $FF_REMOTE"; then
        FF_SENT=1
      else
        echo "  (copying ffmpeg failed; the site machine will try to download it itself)"
      fi
    else
      echo "  The site machine will try to download it itself."
    fi
  fi
fi
if [ "$KIND" = openwrt ]; then
  RUN="sh $TMP/openwrt/install.sh"
else
  RUN="sh $TMP/linux/install.sh"
  if [ "$UID_REMOTE" != 0 ]; then
    # With --password-env, sudo reads the same password from stdin.
    if [ "$PASSWORD_ENV" = 1 ]; then RUN="sudo -S -p '' $RUN"; else RUN="sudo $RUN"; fi
  fi
fi
INSTALL_ARGS=()
[ "$NEW_KEY" = 0 ] || INSTALL_ARGS+=(--create-portal-key)
[ -z "$SITE_NAME" ] || INSTALL_ARGS+=(--site-name "$SITE_NAME")
[ -z "$REC_DIR" ] || INSTALL_ARGS+=(--recordings-dir "$REC_DIR")
[ -z "$PORT" ] || INSTALL_ARGS+=(--port "$PORT")
[ "$FF_SENT" = 0 ] || INSTALL_ARGS+=(--ffmpeg-file "$FF_REMOTE")
ARGS=""
[ ${#INSTALL_ARGS[@]} -eq 0 ] || ARGS="$(printf '%q ' "${INSTALL_ARGS[@]}")"

echo "Installing ..."
# -t: lets sudo ask for a password. The copy is removed afterwards either way.
status=0
if [ "$PASSWORD_ENV" = 1 ]; then
  if [ "$KIND" != openwrt ] && [ "$UID_REMOTE" != 0 ]; then
    printf '%s\n' "$SPREC_SSH_PASSWORD" | ssh "${SSH_OPTS[@]}" "$TARGET" "$RUN $ARGS; s=\$?; rm -rf $TMP; exit \$s" || status=$?
  else
    ssh "${SSH_OPTS[@]}" "$TARGET" "$RUN $ARGS; s=\$?; rm -rf $TMP; exit \$s" < /dev/null || status=$?
  fi
else
  ssh -t "${SSH_OPTS[@]}" "$TARGET" "$RUN $ARGS; s=\$?; rm -rf $TMP; exit \$s" || status=$?
fi
[ "$status" = 0 ] || die "the installer on $TARGET failed (see above)"
