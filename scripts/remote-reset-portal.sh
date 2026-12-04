#!/usr/bin/env bash
# Server side of a portal reset. Runs ON THE SERVER, started by
# scripts/reset-portal.sh on your computer. It can also be run by hand on the
# server, from the Gundil-NVR folder:
#
#   scripts/remote-reset-portal.sh          asks you to type RESET first
#   scripts/remote-reset-portal.sh --yes    no question
#
# Deletes every user, site, camera, recorder, setting and the activity log, then
# the app creates a new admin account. A backup of the data is written to
# backups/camera-data-<time>.tgz first.
set -euo pipefail

cd "$(dirname "$0")/.."

YES=0
case "${1:-}" in
  --yes|-y) YES=1 ;;
  -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
  "") ;;
  *) echo "Unknown option: $1" >&2; exit 2 ;;
esac

die() { echo "ERROR: $*" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || die "Docker is not installed."
docker info >/dev/null 2>&1 || die "Cannot talk to Docker. Run with sudo, or add this user to the 'docker' group."
# Docker Compose v2 ("docker compose") or v1 ("docker-compose"), whichever is installed.
if docker compose version >/dev/null 2>&1; then
  compose() { docker compose "$@"; }
elif command -v docker-compose >/dev/null 2>&1; then
  compose() { docker-compose "$@"; }
else
  die "Docker Compose is missing. Install it: sudo apt install docker-compose-v2 (or docker-compose-plugin)"
fi
# Log lines of the app container since a time (works with either Compose version).
app_logs_since() { docker logs --since "$1" "$(compose ps -q app)" 2>&1; }
[ -f docker-compose.yml ] || die "Run this from the Gundil-NVR folder."

if [ "$YES" != 1 ]; then
  echo "This deletes ALL users, sites, cameras, recorders, settings and the activity log."
  read -r -p "Type RESET to continue: " answer
  [ "$answer" = "RESET" ] || die "Cancelled; nothing was changed."
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="camera-data-$STAMP.tgz"
mkdir -p backups
# Under sudo, hand the backup to the user who ran sudo, so they can download it.
OWNER="${SUDO_UID:-$(id -u)}:${SUDO_GID:-$(id -g)}"
chown "$OWNER" backups

echo "Stopping the dashboard..."
compose stop app

# Back up, then remove the data files, inside a throw-away container that has
# the data volume mounted. The backup is handed to the user running this script.
echo "Backing up to backups/$BACKUP and clearing the data..."
compose run --rm --no-deps --user root --entrypoint sh \
  -v "$PWD/backups:/backup" app -c "
    set -e
    tar czf /backup/$BACKUP -C /data .
    chown $OWNER /backup/$BACKUP
    chmod 600 /backup/$BACKUP
    rm -f /data/db.json /data/db.json.tmp /data/activity.log /data/initial-admin-password
  "

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "Starting the dashboard..."
compose up -d app

# The app creates the new admin as soon as it finds no users.
# The portal also keeps it in /data/initial-admin-password until it is changed.
for _ in $(seq 1 30); do
  if app_logs_since "$STARTED_AT" | grep -q "First run: created admin account"; then
    FIRST="$(compose exec -T app cat /data/initial-admin-password 2>/dev/null || true)"
    echo
    echo "Portal reset. New admin account:"
    if [ -n "$FIRST" ]; then
      printf '%s\n' "$FIRST" | sed 's/^/    /'
    else
      app_logs_since "$STARTED_AT" | grep -A2 "First run: created admin account" | tail -n 2
    fi
    echo "  Sign in with it; you will be asked to choose a new password straight away."
    echo "  Backup of the old data: backups/$BACKUP"
    exit 0
  fi
  sleep 1
done
die "The dashboard did not report a new admin. Check the log: docker logs $(compose ps -q app)"
