#!/bin/sh
# Download the programs bundled into the Windows setup, at pinned versions,
# and check their SHA-256:
#   - ffmpeg (Gyan's "essentials" build for Windows, GPLv3), ffmpeg.exe and
#     its LICENSE;
#   - WinSW (MIT), the service wrapper;
#   - Python 3.12 for Windows x64, portable (python-build-standalone,
#     PSF license), unpacked to OUTDIR/python without tests and Tk.
# Usage: recorder/windows/fetch-bundled.sh OUTDIR
# Files already in OUTDIR with the right checksum are not downloaded again.
# To move to a newer version, change the URL and its checksum below.
set -eu

FFMPEG_ZIP_URL="https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/ffmpeg-7.1.1-essentials_build.zip"
FFMPEG_ZIP_SHA256="04861d3339c5ebe38b56c19a15cf2c0cc97f5de4fa8910e4d47e5e6404e4a2d4"
WINSW_URL="https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe"
WINSW_SHA256="05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da"
PYTHON_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20250409/cpython-3.12.10+20250409-x86_64-pc-windows-msvc-install_only_stripped.tar.gz"
PYTHON_SHA256="08670ab68f041481b8127b2ea27e01ddf56131e61fcf845f489024fddcd3deec"

OUT="${1:?usage: fetch-bundled.sh OUTDIR}"
mkdir -p "$OUT"
die() { echo "ERROR: $*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || die "curl is needed"
command -v unzip >/dev/null 2>&1 || die "unzip is needed"
sha() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$1" | cut -d' ' -f1; }

fetch() {   # url sha256 file
  if [ -f "$3" ] && [ "$(sha "$3")" = "$2" ]; then return 0; fi
  echo "Downloading $1 ..."
  curl -fsSL --retry 3 -o "$3.part" "$1" || die "download failed: $1"
  got="$(sha "$3.part")"
  [ "$got" = "$2" ] || { rm -f "$3.part"; die "checksum mismatch for $1 (got $got)"; }
  mv "$3.part" "$3"
}

fetch "$FFMPEG_ZIP_URL" "$FFMPEG_ZIP_SHA256" "$OUT/ffmpeg-essentials.zip"
fetch "$WINSW_URL" "$WINSW_SHA256" "$OUT/WinSW-x64.exe"
fetch "$PYTHON_URL" "$PYTHON_SHA256" "$OUT/python.tar.gz"

rm -rf "$OUT/python"
tar xzf "$OUT/python.tar.gz" -C "$OUT"       # -> OUT/python
[ -f "$OUT/python/python.exe" ] || die "python.exe missing from the Python download"
# Not needed by the recorder: tests, Tk/IDLE, pip, C headers and libraries.
rm -rf "$OUT/python/include" "$OUT/python/libs" "$OUT/python/Scripts" "$OUT/python/Lib/test" "$OUT/python/Lib/idlelib" "$OUT/python/Lib/tkinter" \
  "$OUT/python/Lib/turtledemo" "$OUT/python/Lib/ensurepip" "$OUT/python/Lib/site-packages"/pip* \
  "$OUT/python/tcl" "$OUT/python/DLLs/_tkinter.pyd" "$OUT/python/DLLs/tcl"*.dll "$OUT/python/DLLs/tk"*.dll
find "$OUT/python" -name __pycache__ -prune -exec rm -rf {} +

tmp="$(mktemp -d "${TMPDIR:-/tmp}/sprec-ffmpeg-XXXXXX")"
unzip -q -o "$OUT/ffmpeg-essentials.zip" '*/bin/ffmpeg.exe' '*/LICENSE' -d "$tmp"
cp "$tmp"/*/bin/ffmpeg.exe "$OUT/ffmpeg.exe"
cp "$tmp"/*/LICENSE "$OUT/ffmpeg-LICENSE.txt"
rm -rf "$tmp"
echo "Bundled programs ready in $OUT: ffmpeg.exe, ffmpeg-LICENSE.txt, WinSW-x64.exe, python/"
