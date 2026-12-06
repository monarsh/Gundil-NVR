#!/usr/bin/env bash
# Builds the Android app and puts it where the portal serves it:
# public/download/gundil-nvr.apk (the sign-in page on Android links to it).
#
#   ANDROID_HOME=/path/to/android-sdk \
#   ANDROID_KEYSTORE=/path/to/gundil-nvr-release.jks ANDROID_KEYSTORE_PASSWORD=... \
#   android/build.sh
#
# Needs JDK 17+ and the Android SDK (platform 35). Keep the keystore safe and
# out of git: phones install an update only with the same signature. Without
# ANDROID_KEYSTORE the APK gets a debug signature (for tests only).
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK folder}"
echo "sdk.dir=$ANDROID_HOME" > local.properties
if [ -z "${ANDROID_KEYSTORE:-}" ]; then
  echo "WARNING: no ANDROID_KEYSTORE: debug signature, not for phones in use." >&2
else
  : "${ANDROID_KEYSTORE_PASSWORD:?Set ANDROID_KEYSTORE_PASSWORD}"
  export ANDROID_KEYSTORE="$(cd "$(dirname "$ANDROID_KEYSTORE")" && pwd)/$(basename "$ANDROID_KEYSTORE")"
fi
./gradlew --no-daemon -q assembleRelease
mkdir -p ../public/download
cp app/build/outputs/apk/release/app-release.apk ../public/download/gundil-nvr.apk
# The version for the app's self update (GET /api/app/android).
code="$(sed -n 's/^ *versionCode \([0-9]*\)/\1/p' app/build.gradle)"
name="$(sed -n "s/^ *versionName '\(.*\)'/\1/p" app/build.gradle)"
sum="$(sha256sum ../public/download/gundil-nvr.apk | cut -d' ' -f1)"
printf '{"versionCode":%s,"versionName":"%s","sha256":"%s","url":"/download/gundil-nvr.apk"}\n' "$code" "$name" "$sum" > ../public/download/gundil-nvr.json
echo "Built public/download/gundil-nvr.apk ($(du -k ../public/download/gundil-nvr.apk | cut -f1) KB)"
