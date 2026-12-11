#!/usr/bin/env bash
# Portal self update. Runs ON THE SERVER, in the Gundil-NVR folder:
#
#   scripts/self-update.sh          # install a newer release if there is one
#   scripts/self-update.sh --check  # only look, change nothing
#   scripts/self-update.sh --cron   # from cron, every minute: runs when an admin
#                                   # clicked "Check for updates now" in Settings
#                                   # (.update/request/now), else once an hour
#
# A release is a git tag portal-v<version> in the GitHub repository (UPDATE_REPO in
# .env, read with the read-only deploy key UPDATE_KEY). When its version is newer
# than package.json here, this:
#   1. saves the current files to .update/previous.tar.gz (not .env, not the data);
#   2. puts the release's files here and runs scripts/remote-deploy.sh (build, start,
#      wait until the dashboard answers);
#   3. if that fails, puts the saved files back and deploys them again, and does not
#      try that version again (a newer release is tried).
# The portal shows .update/status.json in Settings → Portal updates.
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
U="$DIR/.update"
mkdir -p "$U"

# --cron: most minutes there is nothing to do; decide before anything else.
REQUESTED=""
if [ "${1:-}" = "--cron" ]; then
  if [ -f "$U/request/now" ]; then
    REQUESTED=1
  elif [ -f "$U/status.json" ] && [ -z "$(find "$U/status.json" -mmin +59 2>/dev/null)" ]; then
    exit 0   # checked within the hour
  fi
fi
export GUNDIL_REQUESTED="${GUNDIL_REQUESTED:-$REQUESTED}"

# An update replaces this file while it runs; bash reads scripts as it goes,
# so run from a copy.
if [ "${GUNDIL_SELF_UPDATE_COPY:-}" != 1 ]; then
  cp "$0" "$U/self-update-run.sh"
  GUNDIL_SELF_UPDATE_COPY=1 exec bash "$U/self-update-run.sh" "$@"
fi

CHECK_ONLY=""
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

exec 9>"$U/lock"
flock -n 9 || { echo "Another update is running."; exit 0; }
# An admin asked: take the request, and try again a version that failed before.
if [ -n "${GUNDIL_REQUESTED:-}" ]; then
  echo "$(date -u +%FT%TZ) requested in Settings: $(head -c 200 "$U/request/now" 2>/dev/null | tr -d '\000-\037')"
  rm -f "$U/request/now" "$U/failed-version"
fi

# Keep the log small.
if [ -f "$U/update.log" ] && [ "$(wc -c < "$U/update.log")" -ge 1000000 ]; then
  tail -c 200000 "$U/update.log" > "$U/update.log.tmp" && mv -f "$U/update.log.tmp" "$U/update.log"
fi

env_value() { grep -E "^$1=" .env 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }
version_of() { sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$1" | head -n 1; }
json() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\000-\037'; }
CURRENT="$(version_of package.json)"
LATEST=""
status() {
  # status STATE MESSAGE: what the portal shows.
  printf '{"state":"%s","message":"%s","current":"%s","latest":"%s","checkedAt":"%s"}\n' \
    "$1" "$(json "$2")" "$(json "$(version_of package.json)")" "$(json "$LATEST")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$U/status.json.tmp"
  mv -f "$U/status.json.tmp" "$U/status.json"
  echo "$(date -u +%FT%TZ) $1: $2"
}

REPO="$(env_value UPDATE_REPO)"
if [ -z "$REPO" ] || [ "$REPO" = off ]; then
  status off "Automatic updates are off (UPDATE_REPO in .env)."
  exit 0
fi
KEY="$(env_value UPDATE_KEY)"; KEY="${KEY:-$HOME/.ssh/gundil-nvr-update}"
export GIT_SSH_COMMAND="ssh -i '$KEY' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20"

# 1. The newest release.
if ! TAGS="$(timeout 60 git ls-remote --tags --refs "$REPO" 'portal-v*' 2>"$U/git.err")"; then
  status error "Cannot read the releases: $(tail -n 1 "$U/git.err"). Is the deploy key added in GitHub (Settings → Deploy keys)?"
  exit 1
fi
# Versions are semantic: 1.19.0 (production) and 1.19.0-rc.1 (pre-release). A pre-release
# comes before its production version: sort with "-" as "~" (sort -V puts "~" first).
# UPDATE_CHANNEL=pre in .env also installs pre-releases; the default takes production only.
if [ "$(env_value UPDATE_CHANNEL)" = pre ]; then WANT='^[0-9]+(\.[0-9]+)*(-rc\.[0-9]+)?$'; else WANT='^[0-9]+(\.[0-9]+)*$'; fi
vsort() { tr '-' '~' | sort -V | tr '~' '-'; }
LATEST="$(printf '%s\n' "$TAGS" | sed -n 's#.*refs/tags/portal-v##p' | grep -E "$WANT" | vsort | tail -n 1 || true)"
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | vsort | tail -n 1)" = "$1" ]; }
if [ -z "$LATEST" ] || ! newer "$LATEST" "$CURRENT"; then
  status ok "Up to date (version $CURRENT)."
  exit 0
fi
if [ "$(cat "$U/failed-version" 2>/dev/null || true)" = "$LATEST" ]; then
  status failed "Version $LATEST failed to start earlier and was rolled back; waiting for a newer release. Log: .update/deploy.log"
  exit 0
fi
if [ -n "$CHECK_ONLY" ]; then
  status available "Version $LATEST is available (this server: $CURRENT)."
  exit 0
fi

# 2. Get it.
status updating "Installing version $LATEST ..."
[ -d "$U/repo.git" ] || git init -q --bare "$U/repo.git"
if ! timeout 600 git -C "$U/repo.git" fetch -q --depth 1 --force "$REPO" "refs/tags/portal-v$LATEST:refs/tags/portal-v$LATEST" 2>"$U/git.err"; then
  status error "Download of version $LATEST failed: $(tail -n 1 "$U/git.err")"
  exit 1
fi
rm -rf "$U/new" && mkdir -p "$U/new"
git -C "$U/repo.git" archive "portal-v$LATEST" | tar xf - -C "$U/new"
if [ "$(version_of "$U/new/package.json")" != "$LATEST" ] || [ ! -f "$U/new/scripts/remote-deploy.sh" ]; then
  echo "$LATEST" > "$U/failed-version"
  status failed "The release portal-v$LATEST does not hold version $LATEST in package.json."
  rm -rf "$U/new"
  exit 1
fi

# 3. Save the current files, install, deploy.
EXCLUDES=(--exclude=./.git --exclude=./.env --exclude=./data --exclude=./backups --exclude='./portal-backup-*'
  --exclude=./recorder-dist --exclude=./.update --exclude=node_modules)
tar czf "$U/previous.tar.gz" "${EXCLUDES[@]}" .
(cd "$U/new" && tar cf - .) | tar xf - -C "$DIR"
rm -rf "$U/new"
if bash scripts/remote-deploy.sh > "$U/deploy.log" 2>&1; then
  rm -f "$U/failed-version"
  status ok "Updated from $CURRENT to $LATEST."
  exit 0
fi

# 4. Roll back.
echo "$LATEST" > "$U/failed-version"
tar xzf "$U/previous.tar.gz" -C "$DIR"
if bash scripts/remote-deploy.sh > "$U/rollback.log" 2>&1; then
  status failed "Version $LATEST did not start; back on $CURRENT. Log: .update/deploy.log"
else
  status failed "Version $LATEST did not start, and going back to $CURRENT failed too. Logs: .update/deploy.log, .update/rollback.log"
fi
exit 1
