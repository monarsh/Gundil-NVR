#!/bin/sh
# Removes Gundil Recorder from a Linux machine (systemd). Run as root:
#   sudo sh /opt/gundilnvr-recorder/sprec/uninstallers/linux.sh [--delete-data]
# For an uninstall from the portal, the service (which runs as the
# unprivileged "sprec" account) writes /var/lib/gundilnvr-recorder/uninstall-request
# and the root unit gundilnvr-recorder-uninstall.path starts this script
# (--from-request: "delete" in that file means --delete-data). Only fixed
# paths are removed; recordings in other folders were deleted by the service
# itself beforehand when asked to.
DATA=/var/lib/gundilnvr-recorder
DELETE=0
case "${1:-}" in
  --delete-data) DELETE=1 ;;
  --from-request) grep -qx delete "$DATA/uninstall-request" 2>/dev/null && DELETE=1 ;;
esac
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
sleep 2
systemctl disable --now gundilnvr-recorder.service gundilnvr-recorder-uninstall.path >/dev/null 2>&1
rm -f /etc/systemd/system/gundilnvr-recorder.service /etc/systemd/system/gundilnvr-recorder-uninstall.path \
  /etc/systemd/system/gundilnvr-recorder-uninstall.service /usr/local/bin/gundilnvr-recorder /etc/default/gundilnvr-recorder
rm -rf /opt/gundilnvr-recorder /opt/gundilnvr-recorder-ffmpeg
systemctl daemon-reload
rm -f "$DATA/uninstall-request"
if [ "$DELETE" = 1 ]; then
  rm -rf "$DATA"
  userdel sprec 2>/dev/null
  echo "Gundil Recorder was removed, with its data."
else
  echo "Gundil Recorder was removed; settings and recordings are kept in $DATA."
fi
