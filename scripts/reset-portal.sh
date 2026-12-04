#!/usr/bin/env bash
# Reset the portal on the server to a fresh start, FROM YOUR COMPUTER over SSH.
# Deletes every user, site, camera, recorder, setting and the activity log on
# the server; the portal then creates a new admin account, printed at the end.
# Recordings stored on Gundil Recorders at the sites are not touched.
#
#   scripts/reset-portal.sh user@server
#   scripts/reset-portal.sh user@server --download-backup   also copy the backup here
#   scripts/reset-portal.sh user@server --sudo              if your user is not in the docker group
#   scripts/reset-portal.sh user@server --dir Gundil-NVR --ssh-port 2222 --yes
#
# A backup is written on the server first: backups/camera-data-<time>.tgz in
# the Gundil-NVR folder. It contains camera passwords; keep it private.
set -euo pipefail

cd "$(dirname "$0")/.."

TARGET=""
DIR="Gundil-NVR"
SUDO=""
YES=0
DOWNLOAD=0
SSH_OPTS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?--dir needs a folder}"; shift ;;
    --sudo) SUDO="sudo" ;;
    --ssh-port) SSH_OPTS+=(-p "${2:?--ssh-port needs a number}"); shift ;;
    --yes|-y) YES=1 ;;
    --download-backup) DOWNLOAD=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$TARGET" ] || { echo "Only one server, please." >&2; exit 2; }; TARGET="$1" ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
[ -n "$TARGET" ] || die "give the server, for example: scripts/reset-portal.sh user@server"
[ -f scripts/remote-reset-portal.sh ] || die "run this from the repository folder (Gundil-NVR)"
command -v ssh >/dev/null 2>&1 || die "ssh is not installed on this computer"
case "$DIR" in *"'"*) die "--dir cannot contain a quote" ;; esac

if [ "$YES" != 1 ]; then
  echo "This deletes ALL users, sites, cameras, recorders, settings and the activity log"
  echo "of the portal on $TARGET (folder $DIR). A backup is made on the server first."
  read -r -p "Type RESET to continue: " answer
  [ "$answer" = "RESET" ] || die "Cancelled; nothing was changed."
fi

# One SSH connection for every step, so a password (if any) is asked once.
CTRL="$(mktemp -u "${TMPDIR:-/tmp}/sp-reset-XXXXXX")"
SSH_OPTS+=(-o ControlMaster=auto -o ControlPath="$CTRL" -o ControlPersist=60)
OUT="$(mktemp)"
trap 'ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true; rm -f "$OUT"' EXIT

# The server runs the reset script from this folder, so it matches this version.
ssh "${SSH_OPTS[@]}" "$TARGET" "test -f '$DIR/docker-compose.yml' && mkdir -p '$DIR/scripts' && cat > '$DIR/scripts/remote-reset-portal.sh'" \
  < scripts/remote-reset-portal.sh \
  || die "no Gundil NVR installation in $DIR on $TARGET (use --dir, or deploy first)"

# -t: lets sudo ask for a password. The output is also kept to find the backup's name.
ssh -t "${SSH_OPTS[@]}" "$TARGET" "cd '$DIR' && $SUDO bash scripts/remote-reset-portal.sh --yes" | tee "$OUT"
[ "${PIPESTATUS[0]}" = 0 ] || die "the reset on the server failed (see above)"

if [ "$DOWNLOAD" = 1 ]; then
  BACKUP="$(tr -d '\r' < "$OUT" | sed -n 's/.*Backup of the old data: \(backups\/camera-data-[0-9-]*\.tgz\).*/\1/p' | tail -n 1)"
  [ -n "$BACKUP" ] || die "could not find the backup's name in the output; it is on the server in $DIR/backups"
  mkdir -p backups
  ssh "${SSH_OPTS[@]}" "$TARGET" "cat '$DIR/$BACKUP'" > "$BACKUP" || die "downloading the backup failed; it is still on the server"
  chmod 600 "$BACKUP"
  echo "  Backup downloaded to $(pwd)/$BACKUP (contains camera passwords; keep it private)."
fi
