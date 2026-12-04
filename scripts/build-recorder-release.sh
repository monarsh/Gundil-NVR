#!/usr/bin/env bash
# Build the Gundil Recorder release files for Linux, OpenWrt and Windows.
# Run it from any folder; the files go to recorder-dist/release/:
#
#   scripts/build-recorder-release.sh
#
#   gundilnvr-recorder-<version>-linux.tar.gz   Linux: unpack, then
#                                               sudo sh linux/install.sh
#   gundilnvr-recorder-<version>-openwrt.tar.gz OpenWrt: unpack on the router,
#                                               then sh openwrt/install.sh
#   Gundil-Recorder-Setup-<version>.exe         Windows setup (Python, ffmpeg
#                                               and WinSW inside)
#   SHA256SUMS                                  checksums of the files
#
# Needs bash, python3, tar, gzip, sha256sum, and for the Windows setup either
# makensis + curl + unzip, or Docker (it then builds the setup in the
# Dockerfile's winsetup stage).
#
# It stops when a source file or a release file contains an old product name.
set -euo pipefail

cd "$(dirname "$0")/.."
die() { echo "ERROR: $*" >&2; exit 1; }

VERSION="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' recorder/sprec/__init__.py)"
[ -n "$VERSION" ] || die "no __version__ in recorder/sprec/__init__.py"
OUT="recorder-dist/release"
LINUX="gundilnvr-recorder-$VERSION-linux"
OPENWRT="gundilnvr-recorder-$VERSION-openwrt"
WIN="Gundil-Recorder-Setup-$VERSION.exe"
# Old product names. Written in parts, so this script does not match itself.
OLD_NAMES="snatch[ _-]?park|camera[ _-]?""streaming"

check_names() {   # check_names DIR...: stop if a text file holds an old name
  local hits
  hits="$(grep -rIniE "$OLD_NAMES" "$@" 2>/dev/null || true)"
  [ -z "$hits" ] || { echo "$hits" >&2; die "old product names found (above)"; }
}

echo "== Gundil Recorder $VERSION"
echo "== Checking the sources for old product names"
if [ -d .git ] && command -v git >/dev/null 2>&1; then
  hits="$(git grep -n -i -I -E "$OLD_NAMES" -- . ':!scripts/build-recorder-release.sh' || true)"
  [ -z "$hits" ] || { echo "$hits" >&2; die "old product names found (above)"; }
else
  check_names recorder server public scripts/*.sh *.md
fi

echo "== Recorder unit tests"
(cd recorder && python3 -m unittest discover -s tests -q)

rm -rf "$OUT"
mkdir -p "$OUT"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

echo "== Linux package"
mkdir -p "$STAGE/$LINUX"
cp -R recorder/sprec recorder/bin recorder/linux recorder/common recorder/README.md "$STAGE/$LINUX/"
find "$STAGE/$LINUX" \( -name __pycache__ -o -name '*.pyc' \) -prune -exec rm -rf {} +
chmod 755 "$STAGE/$LINUX/bin/gundilnvr-recorder" "$STAGE/$LINUX/linux/install.sh"
check_names "$STAGE/$LINUX"
tar -C "$STAGE" --owner=0 --group=0 -czf "$OUT/$LINUX.tar.gz" "$LINUX"

echo "== OpenWrt package"
mkdir -p "$STAGE/$OPENWRT"
cp -R recorder/sprec recorder/bin recorder/openwrt recorder/common recorder/README.md "$STAGE/$OPENWRT/"
find "$STAGE/$OPENWRT" \( -name __pycache__ -o -name '*.pyc' \) -prune -exec rm -rf {} +
chmod 755 "$STAGE/$OPENWRT/bin/gundilnvr-recorder" "$STAGE/$OPENWRT/openwrt/install.sh" \
  "$STAGE/$OPENWRT/openwrt/files/etc/init.d/gundilnvr-recorder"
check_names "$STAGE/$OPENWRT"
tar -C "$STAGE" --owner=0 --group=0 -czf "$OUT/$OPENWRT.tar.gz" "$OPENWRT"

echo "== Windows setup"
if command -v makensis >/dev/null 2>&1; then
  BUNDLE="${BUNDLE_CACHE:-$HOME/.cache/gundilnvr-recorder-windows-bundle}"
  sh recorder/windows/fetch-bundled.sh "$BUNDLE"
  cp -R recorder "$STAGE/src"
  find "$STAGE/src" \( -name __pycache__ -o -name '*.pyc' \) -prune -exec rm -rf {} +
  makensis -V2 -DVERSION="$VERSION" -DBUNDLE="$BUNDLE" -DOUTFILE="$(pwd)/$OUT/$WIN" "$STAGE/src/windows/setup.nsi"
elif command -v docker >/dev/null 2>&1; then
  DOCKER_BUILDKIT=1 docker build --target winsetup-file --output "type=local,dest=$STAGE/win" .
  mv "$STAGE/win/Gundil-Recorder-Setup.exe" "$OUT/$WIN"
else
  die "the Windows setup needs makensis (with curl and unzip) or Docker"
fi
[ -s "$OUT/$WIN" ] || die "the Windows setup was not built"

(cd "$OUT" && sha256sum "$LINUX.tar.gz" "$OPENWRT.tar.gz" "$WIN" > SHA256SUMS)
echo "== Done: $OUT"
ls -l "$OUT"
