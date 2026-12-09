#!/usr/bin/env bash
# Requests from the portal that need the server itself. Runs ON THE SERVER, in the
# Gundil-NVR folder, from cron every minute (scripts/remote-deploy.sh adds it).
#
# The portal runs in a container: it leaves a file in .update/request (its only
# writable place here), and this script applies it and writes the result to
# .update/<name>.json, which the portal shows.
#
#   detector-cpus  CPU cores the detector may use (Automations page). Saved as
#                  DETECTOR_CPUS in .env (kept by the next deploy) and applied at
#                  once with "docker update --cpus" (no restart).
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

cd "$(dirname "$0")/.."
U=.update
R="$U/request"
[ -f "$R/detector-cpus" ] || exit 0   # most minutes: nothing to do

exec 8>"$U/requests.lock"
flock -n 8 || exit 0

json() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\000-\037'; }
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

WANT="$(head -c 20 "$R/detector-cpus" | tr -dc '0-9.')"
rm -f "$R/detector-cpus"
result() {
  # result STATE MESSAGE: what the portal shows.
  printf '{"value":"%s","state":"%s","message":"%s","at":"%s"}\n' "$(json "$WANT")" "$1" "$(json "$2")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$U/detector-cpus.json.tmp"
  mv -f "$U/detector-cpus.json.tmp" "$U/detector-cpus.json"
  echo "$(date -u +%FT%TZ) detector CPU cores $WANT: $1: $2"
}

CORES="$(nproc)"
if ! awk -v v="$WANT" -v n="$CORES" 'BEGIN { exit !(v ~ /^[0-9]+(\.[0-9]+)?$/ && v + 0 >= 0.1 && v + 0 <= n + 0) }'; then
  result failed "CPU cores must be 0.1-$CORES (this server has $CORES)"
  exit 0
fi

set_env DETECTOR_CPUS "$WANT"
ID="$(docker compose ps -q detector 2>/dev/null || true)"
if [ -z "$ID" ]; then
  result saved "Saved; the detector is not running, so it gets $WANT cores when it starts"
elif OUT="$(docker update --cpus "$WANT" "$ID" 2>&1)"; then
  result applied "The detector may now use $WANT CPU cores"
else
  result failed "Saved in .env, but not applied now: $(printf '%s' "$OUT" | tail -n 1)"
fi
