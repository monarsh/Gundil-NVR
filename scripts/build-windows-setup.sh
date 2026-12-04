#!/usr/bin/env bash
# Build the Windows setup for Gundil Recorder (recorder-dist/
# Gundil-Recorder-Setup.exe) for a portal that runs without Docker. The
# Docker image builds it by itself. Needs NSIS (Debian/Ubuntu: apt install
# nsis; macOS: brew install makensis), curl and unzip. Python, ffmpeg and
# WinSW are downloaded once (pinned, checksums checked) to
# recorder-dist/bundle and packed into the setup.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v makensis >/dev/null 2>&1 || { echo "ERROR: makensis (NSIS) is not installed" >&2; exit 1; }
version="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' recorder/sprec/__init__.py)"
find recorder -name __pycache__ -prune -exec rm -rf {} +
mkdir -p recorder-dist
sh recorder/windows/fetch-bundled.sh "$PWD/recorder-dist/bundle"
makensis -V2 -DVERSION="$version" -DBUNDLE="$PWD/recorder-dist/bundle" -DOUTFILE="$PWD/recorder-dist/Gundil-Recorder-Setup.exe" recorder/windows/setup.nsi
echo "Built recorder-dist/Gundil-Recorder-Setup.exe (recorder $version)"
