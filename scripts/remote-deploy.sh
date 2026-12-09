#!/usr/bin/env bash
# Server side of a deployment. Runs ON THE SERVER, started by scripts/deploy.sh
# on your computer after it has copied the files here. It can also be run by
# hand on the server, from the Gundil-NVR folder:
#
#   scripts/remote-deploy.sh [--public-host cams.example.com] [--https-domain cams.example.com]
#                            [--local-hosts "192.168.1.50 nvr.lan"]
#                            [--update-repo git@github.com:owner/repo.git]
#
# Keeps .env and the data volume (users, sites, cameras, recorders, activity
# log); builds and restarts the containers.
set -euo pipefail

cd "$(dirname "$0")/.."

PUBLIC_HOST_ARG=""
HTTPS_ARG=""
LOCAL_ARG=""
UPDATE_REPO_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --public-host) PUBLIC_HOST_ARG="${2:-}"; shift ;;
    --https-domain) HTTPS_ARG="${2:-}"; shift ;;
    --local-hosts) LOCAL_ARG="${2:-}"; shift ;;
    --update-repo) UPDATE_REPO_ARG="${2:-}"; shift ;;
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
# Self update: the folder the portal shows the update status from (mounted
# read-only into the app). Made here, so it belongs to this user, not root.
# .update/request is the app's only writable place here: the "Check for
# updates now" button leaves a file in it (the app runs as another user).
mkdir -p .update/request
chmod 777 .update/request
# Where releases come from (portal-v* tags). Set once from the deploying
# computer's git remote; UPDATE_REPO=off in .env turns updates off.
if [ -n "$UPDATE_REPO_ARG" ] && [ -z "$(env_value UPDATE_REPO)" ]; then
  set_env UPDATE_REPO "$UPDATE_REPO_ARG"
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
# Automatic HTTPS (Caddy): HTTPS_DOMAIN (Let's Encrypt) and/or LOCAL_HOSTS
# (local network addresses, Caddy's own certificate).
[ -z "$HTTPS_ARG" ] || set_env HTTPS_DOMAIN "$HTTPS_ARG"
[ -z "$LOCAL_ARG" ] || set_env LOCAL_HOSTS "$(printf '%s' "$LOCAL_ARG" | tr ',' ' ' | xargs)"
HTTPS_DOMAIN="$(env_value HTTPS_DOMAIN)"
NAME_RE='^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'
if [ -n "$HTTPS_DOMAIN" ]; then
  printf '%s' "$HTTPS_DOMAIN" | grep -qE "$NAME_RE" \
    || die "HTTPS_DOMAIN must be a DNS name such as cams.example.com (no https://, no port)."
  # The local network keeps working: the server's private IPv4 address on its
  # main interface (the one of the default route; not Docker's or a VPN's).
  if [ -z "$(env_value LOCAL_HOSTS)" ]; then
    LAN="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | grep -E '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' || true)"
    if [ -n "$LAN" ]; then
      set_env LOCAL_HOSTS "$LAN"
      echo "LOCAL_HOSTS=$LAN (this server's local network address; edit .env to change)."
    fi
  fi
fi
LOCAL_HOSTS="$(env_value LOCAL_HOSTS)"
for h in $LOCAL_HOSTS; do
  printf '%s' "$h" | grep -qE "$NAME_RE" || die "LOCAL_HOSTS: '$h' is not an IP address or a host name (separate them with spaces)."
  [ "$h" != "$HTTPS_DOMAIN" ] || die "LOCAL_HOSTS must not repeat HTTPS_DOMAIN ($h)."
done
if [ -n "$HTTPS_DOMAIN$LOCAL_HOSTS" ]; then
  # Caddy needs ports 80 and 443 of this server. Another web server (nginx,
  # Apache) on them stops it.
  # This portal's own Caddy (from an earlier deploy) is fine: found by its
  # compose labels, without asking Compose.
  PROJECT="$(env_value COMPOSE_PROJECT_NAME)"; PROJECT="${PROJECT:-gundil-nvr}"
  OWN_CADDY="$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=caddy 2>/dev/null || true)"
  if [ -z "$OWN_CADDY" ] && command -v ss >/dev/null 2>&1; then
    BUSY="$(ss -Hltn 2>/dev/null | awk '{print $4}' | grep -E '[:.](80|443)$' || true)"
    if [ -n "$BUSY" ]; then
      # Name what holds the ports: a Docker container, or a program (its name
      # shows only when this runs as root).
      WHO="$( { docker ps --filter publish=80 --format 'Docker container {{.Names}}'; docker ps --filter publish=443 --format 'Docker container {{.Names}}'; } 2>/dev/null | sort -u | tr '\n' ' ')"
      PROGS="$(ss -Hltnp 2>/dev/null | grep -E '[:.](80|443) ' | grep -o 'users:(("[^"]*"' | cut -d'"' -f2 | sort -u | tr '\n' ' ' || true)"
      [ -z "$PROGS" ] || WHO="$WHO program $PROGS"
      die "Ports 80 and 443 are used by another program on this server: ${WHO:-run 'sudo ss -ltnp sport = :443' to see which}. Caddy needs them. Stop it (nginx: sudo systemctl disable --now nginx; Apache: sudo systemctl disable --now apache2; a container: docker stop NAME and remove its restart policy), then deploy again. Or leave HTTPS_DOMAIN and LOCAL_HOSTS empty in .env."
    fi
  fi
  FILES="$FILES:docker-compose.https.yml"
  # Video (WebRTC) must be offered on every address browsers use.
  PH="$(env_value PUBLIC_HOST)"
  for h in $HTTPS_DOMAIN $LOCAL_HOSTS; do
    case ",$PH," in *",$h,"*) ;; *) PH="${PH:+$PH,}$h" ;; esac
  done
  [ "$PH" = "$(env_value PUBLIC_HOST)" ] || { set_env PUBLIC_HOST "$PH"; echo "PUBLIC_HOST=$PH (added the HTTPS addresses for video)."; }
  [ -z "$HTTPS_DOMAIN" ] || echo "HTTPS: https://$HTTPS_DOMAIN (Let's Encrypt certificate, made automatically)."
  for h in $LOCAL_HOSTS; do echo "HTTPS: https://$h (local network; Caddy's own certificate, browsers warn once)."; done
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
[ -z "$HTTPS_DOMAIN$LOCAL_HOSTS" ] || compose pull --quiet caddy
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
if [ -n "$HTTPS_DOMAIN" ]; then
  HTTPS_OK=""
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
for h in $LOCAL_HOSTS; do
  # Caddy's own certificate: not checked here (-k), only that it answers.
  code=""
  for _ in $(seq 1 15); do
    # A name: reach it on this server. An IP address is this server's own.
    case "$h" in *[!0-9.]*) R=(--resolve "$h:443:127.0.0.1") ;; *) R=() ;; esac
    code="$(curl -sk -o /dev/null -w '%{http_code}' "${R[@]}" "https://$h/api/status" 2>/dev/null || true)"
    { [ "$code" = 401 ] || [ "$code" = 200 ]; } && break
    sleep 2
  done
  if [ "$code" = 401 ] || [ "$code" = 200 ]; then echo "https://$h is up."; else echo "WARNING: https://$h does not answer yet. Caddy's log: docker logs $(compose ps -q caddy)"; fi
done

# 3c. Automatic portal updates (scripts/self-update.sh from cron: every minute it
# looks for a request from Settings, and checks GitHub once an hour).
UPDATE_REPO="$(env_value UPDATE_REPO)"
if [ -n "$UPDATE_REPO" ] && [ "$UPDATE_REPO" != off ] && ! command -v git >/dev/null 2>&1; then
  echo "WARNING: automatic updates need git on this server: sudo apt install git, then deploy again."
elif [ -n "$UPDATE_REPO" ] && [ "$UPDATE_REPO" != off ]; then
  KEY="$(env_value UPDATE_KEY)"; KEY="${KEY:-$HOME/.ssh/gundil-nvr-update}"
  if [ ! -f "$KEY" ]; then
    mkdir -p "$(dirname "$KEY")" && chmod 700 "$(dirname "$KEY")" || true
    ssh-keygen -q -t ed25519 -N "" -C "gundil-nvr-update@$(hostname)" -f "$KEY" </dev/null \
      || echo "WARNING: could not make the update key $KEY (is ssh-keygen installed? sudo apt install openssh-client)."
  fi
  if command -v crontab >/dev/null 2>&1; then
    LINE="* * * * * cd '$PWD' && bash scripts/self-update.sh --cron >> .update/update.log 2>&1 # gundil-nvr-self-update"
    { crontab -l 2>/dev/null | grep -v 'gundil-nvr-self-update' || true; echo "$LINE"; } | crontab -
    echo "Automatic updates: every hour, and within a minute of \"Check for updates now\" (releases portal-v* from $UPDATE_REPO)."
  else
    echo "WARNING: automatic updates need cron: sudo apt install cron, then deploy again."
  fi
  if GIT_SSH_COMMAND="ssh -i '$KEY' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20" \
       timeout 60 git ls-remote --tags --refs "$UPDATE_REPO" 'portal-v*' >/dev/null 2>&1; then
    echo "Automatic updates: the deploy key can read the releases."
    bash scripts/self-update.sh --check >> .update/update.log 2>&1 || true
  else
    echo
    echo "  Automatic updates need read access to the GitHub repository. Once, in GitHub:"
    echo "  repository → Settings → Deploy keys → Add deploy key; title: $(hostname);"
    echo "  leave \"Allow write access\" off; paste this key:"
    echo
    sed 's/^/    /' "$KEY.pub" 2>/dev/null || echo "    (no key: $KEY.pub is missing)"
    echo
    echo "  The server then finds new releases by itself within an hour."
  fi
fi

# 3d. Requests from the portal that need this server (Automations → Detector CPU
# cores): scripts/host-requests.sh from cron, every minute.
if command -v crontab >/dev/null 2>&1; then
  LINE="* * * * * cd '$PWD' && bash scripts/host-requests.sh >> .update/requests.log 2>&1 # gundil-nvr-host-requests"
  { crontab -l 2>/dev/null | grep -v 'gundil-nvr-host-requests' || true; echo "$LINE"; } | crontab -
else
  echo "WARNING: changing the detector's CPU cores from the portal needs cron: sudo apt install cron, then deploy again."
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

if [ -n "$HTTPS_DOMAIN$LOCAL_HOSTS" ]; then
  echo
  echo "Done. Open:"
  [ -z "$HTTPS_DOMAIN" ] || echo "  https://$HTTPS_DOMAIN"
  for h in $LOCAL_HOSTS; do echo "  https://$h   (local network: accept the browser's warning once)"; done
  echo "Keep ports 80, 443 (TCP, and UDP for HTTP/3) and 8189 (UDP and TCP) open in the firewall."
else
cat <<EOF

Done. The dashboard listens on 127.0.0.1:$PORT (HTTP_BIND in .env changes that).
For automatic HTTPS, set HTTPS_DOMAIN and/or LOCAL_HOSTS in .env (or pass
--https-domain / --local-hosts) and run this deploy again. Keep ports 80, 443 and
8189 (UDP and TCP) open in the firewall.
EOF
fi
