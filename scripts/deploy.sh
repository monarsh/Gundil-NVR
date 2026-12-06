#!/usr/bin/env bash
# Deploy Gundil NVR FROM YOUR COMPUTER TO THE SERVER over SSH.
# Run it on your computer (Linux, macOS, or Windows with WSL / Git Bash), in
# this folder:
#
#   scripts/deploy.sh user@server
#   scripts/deploy.sh user@server --dir Gundil-NVR --public-host cams.example.com
#   scripts/deploy.sh user@server --https-domain cams.example.com   automatic HTTPS (Caddy)
#   scripts/deploy.sh user@server --local-hosts "192.168.1.50"      HTTPS on the local network
#   scripts/deploy.sh user@server --sudo          if your user is not in the docker group
#   scripts/deploy.sh user@server --ssh-port 2222
#
# It copies the files in this folder (not .git, .env, data or backups) to the
# folder on the server (default: Gundil-NVR in your home folder), then
# runs scripts/remote-deploy.sh there, which builds and restarts the
# containers. The server keeps its own .env and data volume (users, sites,
# cameras, recorders, settings, activity log). The server needs Docker, but
# not git or access to GitHub.
set -euo pipefail

cd "$(dirname "$0")/.."

TARGET=""
DIR="Gundil-NVR"
SUDO=""
SSH_OPTS=()
REMOTE_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?--dir needs a folder}"; shift ;;
    --public-host) REMOTE_ARGS+=(--public-host "${2:?--public-host needs a name}"); shift ;;
    --https-domain) REMOTE_ARGS+=(--https-domain "${2:?--https-domain needs a DNS name}"); shift ;;
    --local-hosts) REMOTE_ARGS+=(--local-hosts "${2:?--local-hosts needs addresses}"); shift ;;
    --sudo) SUDO="sudo" ;;
    --ssh-port) SSH_OPTS+=(-p "${2:?--ssh-port needs a number}"); shift ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$TARGET" ] || { echo "Only one server, please." >&2; exit 2; }; TARGET="$1" ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
[ -n "$TARGET" ] || die "give the server, for example: scripts/deploy.sh user@server"
[ -f docker-compose.yml ] && [ -f scripts/remote-deploy.sh ] || die "run this from the repository folder (Gundil-NVR)"
command -v ssh >/dev/null 2>&1 || die "ssh is not installed on this computer"
case "$DIR" in *"'"*) die "--dir cannot contain a quote" ;; esac

# Automatic updates read releases from this repository's GitHub remote (SSH
# form, for the server's read-only deploy key). The server keeps it in .env.
if [ -d .git ] && command -v git >/dev/null 2>&1; then
  ORIGIN="$(git remote get-url origin 2>/dev/null || true)"
  case "$ORIGIN" in
    https://github.com/*) ORIGIN="git@github.com:${ORIGIN#https://github.com/}" ;;
    *@github.com:*) ;;
    *) ORIGIN="" ;;
  esac
  case "$ORIGIN" in *.git|"") ;; *) ORIGIN="$ORIGIN.git" ;; esac
  [ -z "$ORIGIN" ] || REMOTE_ARGS+=(--update-repo "$ORIGIN")
fi

# What is being deployed (a warning only: uncommitted changes are deployed as they are).
if [ -d .git ] && command -v git >/dev/null 2>&1; then
  echo "Deploying $(git log -1 --format='%h %s' 2>/dev/null || echo 'local files')"
  [ -z "$(git status --porcelain --untracked-files=no 2>/dev/null)" ] || echo "Note: includes changes that are not committed."
fi

# One SSH connection for the copy and the deploy, so the password (if any) is asked once.
CTRL="$(mktemp -u "${TMPDIR:-/tmp}/sp-deploy-XXXXXX")"
SSH_OPTS+=(-o ControlMaster=auto -o ControlPath="$CTRL" -o ControlPersist=60)
trap 'ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true' EXIT

echo "Copying files to $TARGET:$DIR ..."
# COPYFILE_DISABLE: no macOS ._ resource files in the archive.
COPYFILE_DISABLE=1 tar czf - \
  --exclude=./.git --exclude=./.env --exclude=./data --exclude=./backups \
  --exclude='./portal-backup-*' --exclude=./recorder-dist --exclude=./.update --exclude=node_modules --exclude=__pycache__ \
  . | ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p '$DIR' && tar xzf - -C '$DIR'" \
  || die "copying to the server failed"

echo "Building and starting on the server ..."
# -t: lets the server ask for PUBLIC_HOST on a first install, and sudo for a password.
ssh -t "${SSH_OPTS[@]}" "$TARGET" "cd '$DIR' && $SUDO bash scripts/remote-deploy.sh ${REMOTE_ARGS[*]:+$(printf "%q " "${REMOTE_ARGS[@]}")}"
