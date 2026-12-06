#!/bin/sh
# Caddy's start in docker-compose.https.yml. Caddy keeps its local root
# certificate readable by root only; this copies it (a public certificate,
# not the key) to the caddy_ca volume, where the app offers it for download
# and the Android app checks it.
set -u
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
pid=$!
stop=0
trap 'stop=1; kill -TERM "$pid" 2>/dev/null' TERM INT
src=/data/caddy/pki/authorities/local/root.crt
while [ "$stop" = 0 ] && kill -0 "$pid" 2>/dev/null; do
  if [ -f "$src" ] && ! cmp -s "$src" /ca/root.crt; then
    cp "$src" /ca/root.crt.tmp && chmod 644 /ca/root.crt.tmp && mv /ca/root.crt.tmp /ca/root.crt
  fi
  sleep 10 &
  wait $! 2>/dev/null
done
wait "$pid"
