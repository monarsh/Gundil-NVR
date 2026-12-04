"""Recording files on disk: listing, and deleting the oldest when storage runs low.

Layout: <recordings dir>/<camera_name>/<camera_name>_YYYYMMDD-HHMMSS.mp4, the
time being the site's local time when the file started. Each file is about 5
minutes long. Names are made safe for any disk (see folder_name). Files from
older versions (<camera id>/YYYYMMDD-HHMMSS.mp4) are still read.
"""

import os
import re
import shutil
import time
from datetime import datetime

# "<prefix>_YYYYMMDD-HHMMSS.mp4", or just "YYYYMMDD-HHMMSS.mp4" (older files).
FILE_RE = re.compile(r"^(?:(.+)_)?(\d{8})-(\d{6})\.mp4$")
_UNSAFE = re.compile(r'[<>:"/\\|?*\x00-\x1f%]')
_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {"COM%d" % i for i in range(1, 10)} | {"LPT%d" % i for i in range(1, 10)}
_SKIP_DIRS = {"lost+found", "System Volume Information", "$RECYCLE.BIN"}


def folder_name(camera_name):
    """A folder/file-name-safe form of a camera name, valid on Linux, Windows
    and FAT/exFAT USB disks: spaces become "_"; no \\ / : * ? " < > | % or
    control characters; no leading/trailing dots; not a reserved Windows name."""
    s = _UNSAFE.sub(" ", str(camera_name or ""))
    # Spaces become "_" ("Gate North" -> "Gate_North").
    s = re.sub(r"\s+", "_", s.strip()).strip("_.")[:60].strip("_.")
    if not s:
        s = "camera"
    if s.split(".")[0].upper() in _RESERVED:
        s += "_"
    return s


def valid_folder(folder):
    """A recordings sub-folder name (one path component, nothing hidden)."""
    return bool(folder) and len(folder) <= 80 and folder not in (".", "..") \
        and not folder.startswith(".") and "/" not in folder and "\\" not in folder and "\x00" not in folder


def file_name(prefix, start):
    return "%s_%s.mp4" % (prefix, start.strftime("%Y%m%d-%H%M%S"))


def file_start(name):
    m = FILE_RE.match(name)
    if not m:
        return None
    try:
        return datetime.strptime(m.group(2) + m.group(3), "%Y%m%d%H%M%S")
    except ValueError:
        return None


def disk_usage(root):
    try:
        du = shutil.disk_usage(root)
    except OSError:
        return None
    return {"total": du.total, "used": du.used, "free": du.free,
            "free_percent": round(du.free * 100.0 / du.total, 1) if du.total else 0}


def camera_dirs(root):
    """Sub-folders that may hold recordings (only recording files inside them
    are ever listed, moved or deleted)."""
    try:
        return sorted(d for d in os.listdir(root)
                      if valid_folder(d) and d not in _SKIP_DIRS and os.path.isdir(os.path.join(root, d)))
    except OSError:
        return []


def _files(root, cam):
    d = os.path.join(root, cam)
    out = []
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for name in names:
        start = file_start(name)
        if start is None:
            continue
        try:
            st = os.stat(os.path.join(d, name))
        except OSError:
            continue
        out.append((start, name, st.st_size, st.st_mtime))
    out.sort()
    return out


def list_days(root, cam):
    days = {}
    for start, _, size, _ in _files(root, cam):
        key = start.strftime("%Y-%m-%d")
        entry = days.setdefault(key, {"date": key, "count": 0, "bytes": 0})
        entry["count"] += 1
        entry["bytes"] += size
    return sorted(days.values(), key=lambda d: d["date"], reverse=True)


def list_files(root, cam, date, segment_seconds, recording_file=None):
    """Files of one camera on one day (YYYY-MM-DD), oldest first. `end` is the
    next file's start (or start + segment length); the file being written
    right now is marked in_progress."""
    files = _files(root, cam)
    out = []
    for i, (start, name, size, mtime) in enumerate(files):
        if start.strftime("%Y-%m-%d") != date:
            continue
        nxt = files[i + 1][0] if i + 1 < len(files) else None
        in_progress = name == recording_file
        if in_progress:
            end = datetime.fromtimestamp(mtime)
        elif nxt is not None and (nxt - start).total_seconds() <= segment_seconds + 5:
            end = nxt
        else:
            # Last file before a gap: assume it ran until it was last written.
            end = max(start, datetime.fromtimestamp(mtime))
        out.append({
            "file": name,
            "start": start.strftime("%Y-%m-%dT%H:%M:%S"),
            "end": end.strftime("%Y-%m-%dT%H:%M:%S"),
            "seconds": max(0, int((end - start).total_seconds())),
            "size": size,
            "in_progress": in_progress,
        })
    return out


def file_path(root, cam, name):
    """Absolute path of a recording, or None if the name is not a recording."""
    if not valid_folder(cam) or not FILE_RE.match(name or "") or "/" in name or "\\" in name:
        return None
    path = os.path.join(root, cam, name)
    return path if os.path.isfile(path) else None


def cleanup(root, min_free_percent, busy, log, max_files_per_camera=0):
    """Delete the oldest recordings until both rules hold:
      - each camera has at most `max_files_per_camera` files (0 = no limit);
      - free space is at least `min_free_percent` of the disk (0 = off).
    Per-camera first, then the oldest files of all cameras for free space.
    Files in `busy` (being written) are never deleted. Returns how many were."""
    usage = disk_usage(root)
    if usage is None:
        return 0
    state = {"deleted": 0, "freed": 0}
    reasons = set()

    def remove(path, size, reason):
        try:
            os.remove(path)
        except OSError as e:
            log("storage: could not delete %s: %s" % (path, e))
            return False
        state["deleted"] += 1
        state["freed"] += size
        reasons.add(reason)
        return True

    everything = []
    for cam in camera_dirs(root):
        files = []
        count = 0
        for start, name, size, _ in _files(root, cam):
            path = os.path.join(root, cam, name)
            count += 1
            if path not in busy:
                files.append((start, path, size))
        # files is oldest first
        if max_files_per_camera:
            while files and count > max_files_per_camera:
                start, path, size = files.pop(0)
                if remove(path, size, "max %d files per camera" % max_files_per_camera):
                    count -= 1
        everything.extend(files)
    everything.sort()

    free = usage["free"] + state["freed"]
    need_free = usage["total"] * float(min_free_percent) / 100.0
    for start, path, size in everything:
        if not (min_free_percent and free < need_free):
            break
        if remove(path, size, "keep %s%% free" % min_free_percent):
            free += size
    if state["deleted"]:
        log("storage: deleted %d oldest file(s), %.1f MB (%s)"
            % (state["deleted"], state["freed"] / 1e6, ", ".join(sorted(reasons))))
    return state["deleted"]


def recordings_size(root):
    """(number of files, total bytes) of all recordings under root."""
    count = size = 0
    for cam in camera_dirs(root):
        for _, _, fsize, _ in _files(root, cam):
            count += 1
            size += fsize
    return count, size


def same_disk(a, b):
    try:
        return os.stat(a).st_dev == os.stat(b).st_dev
    except OSError:
        return False


def move_all(old_root, new_root, progress, log):
    """Move every recording from old_root to new_root, keeping the camera
    sub-folders. Same disk: a rename. Another disk: copy, check the size,
    then delete the original, one file at a time, so a failure part-way
    never loses a file. A file that already exists at the destination is
    left in place. `progress(moved, skipped, bytes_done)` is called as it
    goes. Returns (moved, skipped, failed)."""
    moved = skipped = failed = done = 0
    for cam in camera_dirs(old_root):
        src_dir = os.path.join(old_root, cam)
        dst_dir = os.path.join(new_root, cam)
        os.makedirs(dst_dir, exist_ok=True)
        for _, name, size, _ in _files(old_root, cam):
            src = os.path.join(src_dir, name)
            dst = os.path.join(dst_dir, name)
            if os.path.exists(dst):
                skipped += 1
                continue
            tmp = dst + ".moving"
            try:
                try:
                    os.rename(src, dst)          # same disk: instant
                except OSError:
                    shutil.copy2(src, tmp)
                    if os.path.getsize(tmp) != size:
                        raise OSError("size mismatch after copying")
                    os.replace(tmp, dst)
                    os.remove(src)
                moved += 1
                done += size
            except OSError as e:
                failed += 1
                log("storage: could not move %s: %s" % (src, e))
                try:
                    os.remove(tmp)
                except OSError:
                    pass
            progress(moved, skipped, done)
        try:
            os.rmdir(src_dir)                    # only if now empty
        except OSError:
            pass
    return moved, skipped, failed


def delete_recordings(root, folders, busy, log):
    """Delete every recording in the given camera folders (None = all). Files
    being written (busy) are kept. Empty folders of removed cameras go too.
    Returns (files deleted, bytes freed)."""
    count = size = 0
    for folder in (camera_dirs(root) if folders is None else folders):
        if not valid_folder(folder):
            continue
        for _, name, fsize, _ in _files(root, folder):
            path = os.path.join(root, folder, name)
            if path in busy:
                continue
            try:
                os.remove(path)
                count += 1
                size += fsize
            except OSError as e:
                log("storage: could not delete %s: %s" % (path, e))
        try:
            os.rmdir(os.path.join(root, folder))     # only if now empty
        except OSError:
            pass
    return count, size


def remove_camera_files(root, cam):
    if valid_folder(cam) and root:
        shutil.rmtree(os.path.join(root, cam), ignore_errors=True)


def rename_folder(root, old, new):
    """Rename a camera's folder (fast, before recording restarts). If the new
    folder already exists, the old one is left for rename_files to empty."""
    if not (root and valid_folder(old) and valid_folder(new)) or old == new:
        return
    src, dst = os.path.join(root, old), os.path.join(root, new)
    if os.path.isdir(src) and not os.path.exists(dst):
        os.rename(src, dst)
    elif os.path.isdir(src) and old.lower() == new.lower():
        os.rename(src, src + ".renaming")        # case-only change on Windows/FAT
        os.rename(src + ".renaming", dst)


def rename_files(root, folder, prefix, log, old_folder=None):
    """Give every recording in `folder` (and in `old_folder`, moving them
    across) the name <prefix>_YYYYMMDD-HHMMSS.mp4. Returns how many changed."""
    changed = 0
    for src_folder in [f for f in (old_folder, folder) if f and valid_folder(f)]:
        src_dir = os.path.join(root, src_folder)
        dst_dir = os.path.join(root, folder)
        for start, name, _, _ in _files(root, src_folder):
            want = file_name(prefix, start)
            if src_folder == folder and name == want:
                continue
            dst = os.path.join(dst_dir, want)
            if os.path.exists(dst):
                continue
            try:
                os.makedirs(dst_dir, exist_ok=True)
                os.rename(os.path.join(src_dir, name), dst)
                changed += 1
            except OSError as e:
                log("storage: could not rename %s: %s" % (os.path.join(src_dir, name), e))
        if src_folder != folder:
            try:
                os.rmdir(src_dir)
            except OSError:
                pass
    return changed


def newest_file(root, cam):
    files = _files(root, cam)
    return files[-1] if files else None


def now_local():
    return time.strftime("%Y-%m-%dT%H:%M:%S")
