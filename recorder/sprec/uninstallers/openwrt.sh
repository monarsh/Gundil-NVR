#!/bin/sh
# Removes Gundil Recorder from OpenWrt. Started by the service (root) for
# an uninstall from the portal, from a copy in /tmp; also usable by hand:
#   sh /usr/lib/gundilnvr-recorder/sprec/uninstallers/openwrt.sh [--delete-data]
# Without --delete-data, settings, accounts and recordings are kept (a later
# install picks them up again).
DELETE=0
[ "${1:-}" = --delete-data ] && DELETE=1
sleep 2
DATA="$(uci -q get gundilnvr-recorder.main.data_dir || echo /etc/gundilnvr-recorder)"
/etc/init.d/gundilnvr-recorder stop 2>/dev/null
/etc/init.d/gundilnvr-recorder disable 2>/dev/null
rm -f /etc/init.d/gundilnvr-recorder /usr/bin/gundilnvr-recorder /lib/upgrade/keep.d/gundilnvr-recorder
rm -rf /usr/lib/gundilnvr-recorder /usr/lib/gundilnvr-recorder-ffmpeg
rm -rf /www/luci-static/resources/view/gundilnvr-recorder
rm -f /www/luci-static/resources/sprec.js /usr/libexec/rpcd/gundilnvr-recorder \
  /usr/share/luci/menu.d/luci-app-gundilnvr-recorder.json /usr/share/rpcd/acl.d/luci-app-gundilnvr-recorder.json
rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache 2>/dev/null
/etc/init.d/rpcd reload 2>/dev/null
if [ "$DELETE" = 1 ]; then
  rm -f /etc/config/gundilnvr-recorder
  case "$DATA" in /etc/gundilnvr-recorder|/etc/gundilnvr-recorder/) rm -rf /etc/gundilnvr-recorder ;; esac
  rmdir /root/recordings 2>/dev/null
  logger -t gundilnvr-recorder "Gundil Recorder was removed, with its data"
else
  logger -t gundilnvr-recorder "Gundil Recorder was removed; settings and recordings are kept in $DATA"
fi
rm -f "$0"
