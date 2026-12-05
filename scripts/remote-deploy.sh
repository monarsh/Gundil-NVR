#!/usr/bin/env bash
# Server side of a deployment. Runs ON THE SERVER, started by scripts/deploy.sh
# on your computer after it has copied the files here. It can also be run by
# hand on the server, from the Gundil-NVR folder:
#
#   scripts/remote-deploy.sh [--public-host cams.example.com] [--https-domain cams.example.com]
#
# Keeps .env and the data volume (users, sites, cameras, recorders, activity
# log); builds and restarts the containers.
set -euo pipefail

cd "$(dirname "$0")/.."

PUBLIC_HOST_ARG=""
HTTPS_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --public-host) PUBLIC_HOST_ARG="${2:-}"; shift ;;
    --https-domain) HTTPS_ARG="${2:-}"; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
env_value() { grep -E "^$1=" .env 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }
set_env() {
  # set_env KEY VALUE: replace the line if present, otherwise append it.
  if grep -qE "^$1=" .env; then
    local tmp; tmp="$(mktemp)"
    awk -v k="$1" -v v="$2" 'BEGIN { FS = OFS = "=" } $1 == k { print k, v; next } { print }' .env > "$tmp"
    cat "$tmp" > .env && rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >> .env
  fi
}

command -v docker >/dev/null 2>&1 || die "Docker is not installed. See https://docs.docker.com/engine/install/"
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

# 1. Configuration (.env). Created once from .env.example; later deploys only add
# the settings that are new in .env.example.
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  echo "Created .env from .env.example."
fi
# Settings added to .env.example after .env was made (e.g. DETECTOR_GPU): add
# them with their comments and default values; existing lines stay as they are.
MISSING="$(awk -F= 'NR == FNR { if ($0 ~ /^[A-Z_]+=/) have[$1] = 1; next }
  /^#/ { note = note $0 "\n"; next }
  /^[A-Z_]+=/ { if (!have[$1]) printf "%s%s\n", note, $0; note = ""; next }
  { note = "" }' .env .env.example)"
if [ -n "$MISSING" ]; then
  printf '\n%s\n' "$MISSING" >> .env
  echo "Added new settings to .env: $(printf '%s\n' "$MISSING" | grep -E '^[A-Z_]+=' | cut -d= -f1 | tr '\n' ' ')"
fi
if [ -n "$PUBLIC_HOST_ARG" ]; then
  set_env PUBLIC_HOST "$PUBLIC_HOST_ARG"
elif [ -z "$(env_value PUBLIC_HOST)" ] || [ "$(env_value PUBLIC_HOST)" = "192.168.1.50" ]; then
  if [ -t 0 ]; then
    read -r -p "Address browsers use to reach this server (IP or DNS name): " answer
    [ -n "$answer" ] || die "PUBLIC_HOST is required."
    set_env PUBLIC_HOST "$answer"
  else
    die "Set PUBLIC_HOST in .env or pass --public-host."
  fi
fi
echo "PUBLIC_HOST=$(env_value PUBLIC_HOST)"

# Person detector: a shared secret with the portal, made once.
if [ -z "$(env_value DETECTOR_TOKEN)" ]; then
  set_env DETECTOR_TOKEN "$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)"
  echo "Created DETECTOR_TOKEN in .env."
fi
# Compose files (COMPOSE_FILE in .env): docker-compose.yml, plus the GPU and
# HTTPS files when they are turned on.
FILES="docker-compose.yml"
# AI on an NVIDIA GPU (DETECTOR_GPU=1) needs the NVIDIA Container Toolkit.
if [ "$(env_value DETECTOR_GPU)" = 1 ]; then
  docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia \
    || die "DETECTOR_GPU=1 needs the NVIDIA Container Toolkit on this server (docker info lists no nvidia runtime). Install it, or set DETECTOR_GPU=0."
  FILES="$FILES:docker-compose.gpu.yml"
  echo "Person detector: built for NVIDIA GPUs (choose GPU in Settings to use it)."
fi
# Automatic HTTPS (Caddy) for HTTPS_DOMAIN.
[ -z "$HTTPS_ARG" ] || set_env HTTPS_DOMAIN "$HTTPS_ARG"
HTTPS_DOMAIN="$(env_value HTTPS_DOMAIN)"
if [ -n "$HTTPS_DOMAIN" ]; then
  printf '%s' "$HTTPS_DOMAIN" | grep -qE '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' \
    || die "HTTPS_DOMAIN must be a DNS name such as cams.example.com (no https://, no port)."
  # Caddy needs ports 80 and 443 of this server. Another web server (nginx,
  # Apache) on them stops it.
  if [ -z "$(COMPOSE_FILE="$FILES:docker-compose.https.yml" compose ps -q caddy 2>/dev/null)" ] && command -v ss >/dev/null 2>&1; then
    BUSY="$(ss -Hltn 2>/dev/null | awk '{print $4}' | grep -E '[:.](80|443)$' || true)"
    [ -z "$BUSY" ] || die "Port 80 or 443 is used by another program on this server ($(printf '%s' "$BUSY" | tr '\n' ' ')). Stop it (for example: sudo systemctl disable --now nginx), or leave HTTPS_DOMAIN empty in .env."
  fi
  FILES="$FILES:docker-compose.https.yml"
  echo "HTTPS: Caddy for https://$HTTPS_DOMAIN (the certificate is made automatically)."
fi
[ "$(env_value COMPOSE_FILE)" = "$FILES" ] || set_env COMPOSE_FILE "$FILES"
export COMPOSE_FILE="$FILES"

# 2. Build and start. Images left over from earlier deploys are removed
# first (the running containers keep theirs); the build needs about 1 GB
# (the person detector adds about 400 MB, or about 2 GB with DETECTOR_GPU=1).
free_mb() { df -Pm "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)" 2>/dev/null | awk 'NR==2 {print $4}'; }
docker image prune -f >/dev/null 2>&1 || true
FREE="$(free_mb || true)"
if [ -n "$FREE" ] && [ "$FREE" -lt 1500 ]; then
  echo "Only ${FREE} MB free for Docker: removing all build cache and unused images ..."
  docker builder prune -af >/dev/null 2>&1 || true
  docker image prune -af >/dev/null 2>&1 || true
  FREE="$(free_mb || true)"
  echo "Now ${FREE:-?} MB free."
  [ -z "$FREE" ] || [ "$FREE" -ge 1000 ] || die "Only ${FREE} MB free on the server's disk; the build needs about 1 GB. Something other than Docker images fills the disk: see df -h and sudo du -xh / --max-depth=2 | sort -h | tail -20, free some space, and deploy again."
fi
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "Building and starting the containers..."
# Memory: the portal and detector images build at the same time and need
# about 1.5 GB free (RAM + swap); with less, the build is killed (exit 137).
MEM_MB="$(awk '/^(MemAvailable|SwapFree):/ {s += $2} END {print int(s / 1024)}' /proc/meminfo 2>/dev/null || true)"
if [ -n "$MEM_MB" ] && [ "$MEM_MB" -lt 1500 ]; then
  die "WARNING: only ${MEM_MB} MB of memory free on the server (RAM + swap); the build needs about 1500 MB. Add RAM (or swap) and deploy again. Nothing was built; the running containers are not changed."
fi
compose pull --quiet mediamtx
[ -z "$HTTPS_DOMAIN" ] || compose pull --quiet caddy
compose up -d --build --remove-orphans
docker image prune -f >/dev/null 2>&1 || true

# 3. Wait until the dashboard answers (401 "please sign in" means it is up).
PORT="$(env_value HTTP_PORT)"; PORT="${PORT:-3000}"
echo -n "Waiting for the dashboard on 127.0.0.1:$PORT "
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/status" || true)"
  if [ "$code" = 401 ] || [ "$code" = 200 ]; then echo " up."; break; fi
  echo -n "."; sleep 1
done
[ "${code:-}" = 401 ] || [ "${code:-}" = 200 ] || die "The dashboard did not start. Check the log: docker logs $(compose ps -q app)"

# 3b. HTTPS: Caddy gets the certificate at the first start (a few seconds).
HTTPS_OK=""
if [ -n "$HTTPS_DOMAIN" ]; then
  echo -n "Waiting for https://$HTTPS_DOMAIN "
  for _ in $(seq 1 45); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --resolve "$HTTPS_DOMAIN:443:127.0.0.1" "https://$HTTPS_DOMAIN/api/status" || true)"
    if [ "$code" = 401 ] || [ "$code" = 200 ]; then HTTPS_OK=1; echo " up, with a valid certificate."; break; fi
    echo -n "."; sleep 2
  done
  if [ -z "$HTTPS_OK" ]; then
    echo
    echo "WARNING: https://$HTTPS_DOMAIN has no valid certificate yet. Check that:"
    echo "  - the DNS name $HTTPS_DOMAIN points to this server's public IP address;"
    echo "  - ports 80 and 443 (TCP) reach this server (firewall, router port forward)."
    echo "  Caddy retries by itself. Its log: docker logs $(compose ps -q caddy)"
  fi
fi

# 4. The first admin account, while its first password is not changed yet.
# The portal keeps it in /data/initial-admin-password until then (also when the
# account was created by an earlier deploy).
initial_password() { compose exec -T app cat /data/initial-admin-password 2>/dev/null || true; }
FIRST=""
for _ in $(seq 1 15); do
  FIRST="$(initial_password)"
  [ -z "$FIRST" ] || break
  # Created in an earlier deploy and already changed: nothing to wait for.
  app_logs_since "$STARTED_AT" | grep -q "First run: created admin account" || break
  sleep 1
done
if [ -n "$FIRST" ]; then
  echo
  echo "  First admin account (temporary password):"
  printf '%s\n' "$FIRST" | sed 's/^/    /'
  echo "  Sign in with it; you will be asked to choose a new password straight away."
elif app_logs_since "$STARTED_AT" | grep -q "First run: created admin account"; then
  echo
  app_logs_since "$STARTED_AT" | grep -A2 "First run: created admin account"
  echo "  Sign in with it; you will be asked to choose a new password straight away."
elif [ "$(compose exec -T app node -e "const d=require('/data/db.json');process.stdout.write(String(d.users.some((u)=>u.role==='admin'&&u.mustChangePassword)))" 2>/dev/null || true)" = true ]; then
  echo
  echo "  An admin account still has its first password, but this portal no longer shows it."
  echo "  If you do not know it, run scripts/reset-portal.sh from your computer: it prints a new one."
fi

if [ -n "$HTTPS_DOMAIN" ]; then
cat <<EOF

Done. Open https://$HTTPS_DOMAIN
Keep ports 80, 443 (TCP, and UDP for HTTP/3) and 8189 (UDP and TCP) open in the firewall.
EOF
else
cat <<EOF

Done. The dashboard listens on 127.0.0.1:$PORT (HTTP_BIND in .env changes that).
For automatic HTTPS, set HTTPS_DOMAIN in .env (or pass --https-domain) and run this
deploy again. Keep ports 80, 443 and 8189 (UDP and TCP) open in the firewall.
EOF
fi
