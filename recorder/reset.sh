#!/usr/bin/env bash
# Reset Gundil Recorder at a remote site to a fresh start, FROM YOUR
# COMPUTER over SSH. Works with the same machines as recorder/deploy.sh:
# Linux (x86_64, Raspberry Pi, Orange Pi, ...), OpenWrt and Windows.
#
#   recorder/reset.sh pi@192.168.10.20
#   recorder/reset.sh root@192.168.10.1 --delete-recordings
#   recorder/reset.sh admin@192.168.10.30 --ssh-port 2222 --yes
#
# Deletes the recorder's cameras, accounts, portal access keys and settings,
# then prints the new admin account (user admin and a one-time password).
# Kept: the recordings folder setting and, unless --delete-recordings, the
# recordings. A backup of the old configuration is saved on the site machine
# (<data folder>/backups). The portal needs a new access key afterwards.
set -euo pipefail

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")"

TARGET=""
SSH_PORT=""
YES=0
WIPE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --delete-recordings) WIPE="--delete-recordings" ;;
    --yes|-y) YES=1 ;;
    --ssh-port) SSH_PORT="${2:?--ssh-port needs a number}"; shift ;;
    -h|--help) sed -n '2,14p' "$SELF"; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$TARGET" ] || { echo "Only one site machine, please." >&2; exit 2; }; TARGET="$1" ;;
  esac
  shift
done

die() { echo "ERROR: $*" >&2; exit 1; }
[ -n "$TARGET" ] || die "give the site machine, for example: recorder/reset.sh pi@192.168.10.20"
command -v ssh >/dev/null 2>&1 || die "ssh is not installed on this computer"

if [ "$YES" != 1 ]; then
  echo "This deletes all cameras, accounts, portal access keys and settings of the"
  echo "recorder on $TARGET. Recordings are $( [ -n "$WIPE" ] && echo 'DELETED too' || echo 'kept' )."
  read -r -p "Type RESET to continue: " answer
  [ "$answer" = "RESET" ] || die "Cancelled; nothing was changed."
fi

CTRL="$(mktemp -u "${TMPDIR:-/tmp}/sp-rst-XXXXXX")"
SSH_OPTS=(-o ControlMaster=auto -o ControlPath="$CTRL" -o ControlPersist=120)
[ -z "$SSH_PORT" ] || SSH_OPTS+=(-p "$SSH_PORT")
trap 'ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true' EXIT

echo "Connecting to $TARGET ..."
PROBE="$(ssh "${SSH_OPTS[@]}" "$TARGET" 'echo %OS% $env:OS' 2>/dev/null)" || die "cannot connect to $TARGET"

# ---------------------------------------------------------------- Windows
if echo "$PROBE" | grep -q "Windows_NT"; then
  echo "Site machine runs Windows."
  command -v iconv >/dev/null 2>&1 || die "iconv is needed on this computer to run commands on Windows"
  script="\$ErrorActionPreference = 'Stop'
\$app = Join-Path \$env:ProgramFiles 'Gundil Recorder'
\$data = Join-Path \$env:ProgramData 'Gundil Recorder'
\$cli = Join-Path \$app 'gundilnvr-recorder.cmd'
if (-not (Test-Path \$cli)) { Write-Host 'ERROR: Gundil Recorder is not installed on this PC'; exit 1 }
Stop-Service -Name GundilRecorder -Force
(Get-Service GundilRecorder).WaitForStatus('Stopped', '00:00:30')
& \$cli --data \$data reset --yes $WIPE
\$ok = (\$LASTEXITCODE -eq 0)
Start-Service -Name GundilRecorder
if (-not \$ok) { Write-Host 'ERROR: the reset failed; the recorder was started again unchanged'; exit 1 }
\$pw = Join-Path \$data 'initial-admin-password'
for (\$i = 0; \$i -lt 30 -and -not (Test-Path \$pw); \$i++) { Start-Sleep -Seconds 1 }
if (-not (Test-Path \$pw)) { Write-Host 'ERROR: the service did not create the new admin; see the logs'; exit 1 }
Write-Host ('New admin account: user admin, password ' + (Get-Content \$pw).Trim())"
  encoded="$(printf '%s' "$script" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\n')"
  status=0
  ssh "${SSH_OPTS[@]}" "$TARGET" "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded" || status=$?
  [ "$status" = 0 ] || die "the reset on $TARGET failed (see above). The account must be in the Administrators group."
  echo "Sign in to the recorder with it (you will choose a new password), then create a new portal access key."
  exit 0
fi

# ---------------------------------------------------------------- Linux / OpenWrt
INFO="$(ssh "${SSH_OPTS[@]}" "$TARGET" 'if [ -f /etc/openwrt_release ]; then echo openwrt; else echo linux; fi; id -u')" \
  || die "cannot connect to $TARGET"
KIND="$(echo "$INFO" | sed -n 1p)"
UID_REMOTE="$(echo "$INFO" | sed -n 2p)"
echo "Site machine runs $( [ "$KIND" = openwrt ] && echo OpenWrt || echo Linux )."
SUDO=""
if [ "$UID_REMOTE" != 0 ]; then
  [ "$KIND" = linux ] || die "sign in to OpenWrt as root (root@...)"
  SUDO="sudo"
fi

TMP="/tmp/gundilnvr-recorder-reset.sh"
ssh "${SSH_OPTS[@]}" "$TARGET" "cat > $TMP" <<EOF || die "could not reach $TARGET"
set -u
if [ -f /etc/openwrt_release ]; then
  DATA="\$(uci -q get gundilnvr-recorder.main.data_dir || echo /etc/gundilnvr-recorder)"
  PORT="\$(uci -q get gundilnvr-recorder.main.port || echo 8090)"
  STOP="/etc/init.d/gundilnvr-recorder stop"; START="/etc/init.d/gundilnvr-recorder start"
else
  DATA=/var/lib/gundilnvr-recorder
  PORT="\$(sed -n 's/^SPREC_LISTEN=.*:\([0-9]*\)\$/\1/p' /etc/default/gundilnvr-recorder 2>/dev/null)"
  STOP="systemctl stop gundilnvr-recorder"; START="systemctl start gundilnvr-recorder"
fi
CLI="\$(command -v gundilnvr-recorder || true)"
for c in /usr/local/bin/gundilnvr-recorder /usr/bin/gundilnvr-recorder; do [ -n "\$CLI" ] || { [ -x "\$c" ] && CLI="\$c"; }; done
[ -n "\$CLI" ] && [ -f "\$DATA/config.json" ] || { echo "ERROR: Gundil Recorder is not installed here"; exit 1; }
\$STOP
if ! "\$CLI" --data "\$DATA" --url "http://127.0.0.1:\${PORT:-8090}" reset --yes $WIPE; then
  \$START
  echo "ERROR: the reset failed; the recorder was started again unchanged"
  exit 1
fi
\$START
i=0
while [ \$i -lt 30 ] && [ ! -f "\$DATA/initial-admin-password" ]; do sleep 1; i=\$((i + 1)); done
[ -f "\$DATA/initial-admin-password" ] || { echo "ERROR: the service did not create the new admin; check its log"; exit 1; }
echo "New admin account: user admin, password \$(cat "\$DATA/initial-admin-password")"
EOF

# -t: lets sudo ask for a password. The script is removed afterwards either way.
status=0
ssh -t "${SSH_OPTS[@]}" "$TARGET" "$SUDO sh $TMP; s=\$?; rm -f $TMP; exit \$s" || status=$?
[ "$status" = 0 ] || die "the reset on $TARGET failed (see above)"
echo "Sign in to the recorder with it (you will choose a new password), then create a new portal access key."
