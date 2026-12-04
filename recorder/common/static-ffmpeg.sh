# Sourced by linux/install.sh and openwrt/install.sh (POSIX sh, BusyBox too).
#
# Many cameras send H.264 whose picture size only an H.264 decoder can read,
# and MP4 needs it. Some ffmpeg packages have no such decoder: OpenWrt's
# (patents), Fedora's ffmpeg-free, minimal builds. Then a static ffmpeg build
# (johnvansickle.com) is used instead, from, in this order:
#   1. one installed earlier in $1;
#   2. FF_FILE: one deploy.sh or the portal copied here (no internet needed);
#   3. a download from here, MD5 checked (unless FF_DOWNLOAD=0).
# Usage: static_ffmpeg_setup DIR   ->  sets FFMPEG_OPT to its path, or "" when
# the system's ffmpeg is fine (or nothing worked: a warning is printed).

has_h264() { "$1" -hide_banner -decoders 2>/dev/null | grep -q " h264 "; }

_sf_fetch() {   # url file
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else uclient-fetch -q -O "$2" "$1"; fi
}

_sf_arch() {
  case "$(uname -m)" in
    aarch64|arm64) echo arm64 ;;
    x86_64|amd64) echo amd64 ;;
    armv7*|armv6*) echo armhf ;;
    i?86) echo i686 ;;
  esac
}

_sf_warn() {
  echo "WARNING: $* Cameras whose video size only a decoder can read will fail with \"ffmpeg cannot read the video size\"; see the recorder README to install a static ffmpeg by hand."
}

static_ffmpeg_setup() {
  dir="$1"
  FFMPEG_OPT=""
  if command -v ffmpeg >/dev/null 2>&1 && has_h264 ffmpeg; then
    echo "ffmpeg: $(command -v ffmpeg) (has an H.264 decoder)"
    return 0
  fi
  if [ -x "$dir/ffmpeg" ] && has_h264 "$dir/ffmpeg"; then
    FFMPEG_OPT="$dir/ffmpeg"
    echo "ffmpeg: $FFMPEG_OPT (static build, installed earlier)"
    return 0
  fi
  if [ -n "${FF_FILE:-}" ] && [ -f "$FF_FILE" ] && chmod 755 "$FF_FILE" && has_h264 "$FF_FILE"; then
    rm -rf "$dir" && mkdir -p "$dir" && mv "$FF_FILE" "$dir/ffmpeg" || { _sf_warn "could not put ffmpeg in $dir."; return 0; }
    FFMPEG_OPT="$dir/ffmpeg"
    echo "ffmpeg: $FFMPEG_OPT (static build, $("$FFMPEG_OPT" -version | head -n 1 | cut -d' ' -f1-3))"
    return 0
  fi
  if [ "${FF_DOWNLOAD:-1}" != 1 ]; then
    _sf_warn "this system's ffmpeg has no H.264 decoder (--no-ffmpeg-download given)."
    return 0
  fi
  arch="$(_sf_arch)"
  parent="$(dirname "$dir")"
  mkdir -p "$parent"
  free_kb="$(df -k "$parent" | awk 'NR==2 {print $4}')"
  if [ -z "$arch" ]; then
    _sf_warn "this system's ffmpeg has no H.264 decoder, and there is no static build for $(uname -m)."
    return 0
  fi
  if [ "${free_kb:-0}" -lt 250000 ] 2>/dev/null; then
    _sf_warn "this system's ffmpeg has no H.264 decoder; a static build needs about 250 MB free in $parent during the download, there is $((${free_kb:-0} / 1024)) MB."
    return 0
  fi
  url="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-$arch-static.tar.xz"
  echo "This system's ffmpeg has no H.264 decoder: downloading a static ffmpeg build ($arch, about 40 MB) ..."
  if ! command -v xz >/dev/null 2>&1; then
    if command -v apk >/dev/null 2>&1; then apk add xz >/dev/null 2>&1
    elif command -v opkg >/dev/null 2>&1; then opkg install xz >/dev/null 2>&1
    elif command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -q xz-utils >/dev/null 2>&1
    elif command -v dnf >/dev/null 2>&1; then dnf install -y xz >/dev/null 2>&1
    elif command -v pacman >/dev/null 2>&1; then pacman -S --noconfirm xz >/dev/null 2>&1
    fi || true
  fi
  tmp="$parent/.sprec-ffmpeg-download"
  rm -rf "$tmp"; mkdir -p "$tmp"
  if _sf_fetch "$url" "$tmp/ff.tar.xz" && _sf_fetch "$url.md5" "$tmp/ff.md5" \
      && [ "$(md5sum "$tmp/ff.tar.xz" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$tmp/ff.md5")" ] \
      && (cd "$tmp" && if command -v xz >/dev/null 2>&1; then xz -dc ff.tar.xz | tar -x; else tar -xJf ff.tar.xz; fi \
          && rm -f ff.tar.xz && ls ./*/ffmpeg >/dev/null) \
      && chmod 755 "$tmp"/*/ffmpeg && has_h264 "$tmp"/*/ffmpeg; then
    rm -rf "$dir"; mkdir -p "$dir"
    mv "$tmp"/*/ffmpeg "$dir/ffmpeg"
    cp "$tmp"/*/GPLv3.txt "$dir/" 2>/dev/null || true
    FFMPEG_OPT="$dir/ffmpeg"
    echo "ffmpeg: $FFMPEG_OPT ($("$FFMPEG_OPT" -version | head -n 1 | cut -d' ' -f1-3))"
  else
    _sf_warn "could not download or unpack the static ffmpeg build ($url)."
  fi
  rm -rf "$tmp"
}
