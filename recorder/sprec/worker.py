"""The recording engine: one ffmpeg process per enabled camera, plus storage
management. ffmpeg only copies the camera's video and audio packets into MP4
(-c copy); nothing is decoded or encoded, so CPU use stays low on small boards.
"""

import collections
import os
import re
import shutil
import signal
import subprocess
import threading
import time

from . import storage

# 5-minute files, aligned to the clock (00:00, 00:05, ...). The environment
# override exists for tests only.
SEGMENT_SECONDS = int(os.environ.get("SPREC_SEGMENT_SECONDS", "300"))
# Fragmented MP4: playable while it is being written and after a power cut
# (only the last fragment is lost), instead of unreadable without its index.
MOVFLAGS = "+frag_keyframe+empty_moov+default_base_moof"
STALL_SECONDS = 60          # no new data for this long: restart ffmpeg
STORAGE_CHECK_SECONDS = 30
AUDIO_REJECTED = re.compile(r"Could not find tag for codec (\S+)|codec not currently supported in container")


def ffmpeg_binary():
    return os.environ.get("SPREC_FFMPEG") or shutil.which("ffmpeg")


def ffmpeg_major(binary):
    """Major version of ffmpeg (RTSP timeout option was renamed in 5.0)."""
    try:
        out = subprocess.run([binary, "-version"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"ffmpeg version n?(\d+)\.", out)
    return int(m.group(1)) if m else None



# ffmpeg's last lines are often only a summary ("Error initializing output
# stream 0:0 --", "Conversion failed!"); the reason is on a line before.
_SUMMARY = re.compile(r"^(Error initializing output stream|Conversion failed|Exiting normally|"
                      r"Error while opening encoder|Nothing was written|Terminating thread)", re.I)


def explain(lines):
    """The ffmpeg error worth showing: the last line, with the line that
    gives the reason when the last one is only a summary."""
    lines = [l for l in lines if l.strip()]
    if not lines:
        return ""
    text = "\n".join(lines)
    if "dimensions not set" in text or "unspecified size" in text:
        # Seen with ffmpeg builds without a software decoder for the camera's
        # codec (e.g. OpenWrt builds with only h264_v4l2m2m): the picture size
        # cannot be read, and MP4 needs it.
        return ("ffmpeg cannot read the video size of this stream: this ffmpeg build has no "
                "software decoder for the camera's codec%s. Use an ffmpeg build that has one "
                "(on OpenWrt, whose packages leave the H.264/H.265 decoders out: a static ffmpeg "
                "build, set with uci set gundilnvr-recorder.main.ffmpeg=PATH)" % (
                    " (it tried the hardware decoder, which this device does not have)"
                    if "v4l2m2m" in text else ""))
    last = lines[-1]
    if not _SUMMARY.search(last):
        return last
    for l in reversed(lines[:-1]):
        if not _SUMMARY.search(l):
            return "%s: %s" % (last.rstrip(" -:"), l)
    return last

class CameraWorker(threading.Thread):
    def __init__(self, recorder, cam):
        super().__init__(daemon=True, name="cam-" + cam["id"])
        self.recorder = recorder
        self.cam = dict(cam)
        self.stopping = threading.Event()
        self.proc = None
        self.state = "starting"
        self.message = ""
        self.since = time.time()
        self.restarts = 0
        self.with_audio = True
        self.audio_note = ""
        self.stderr = collections.deque(maxlen=20)

    # -- helpers -------------------------------------------------------------
    def _set(self, state, message=""):
        if state == "recording" and self.state != "recording":
            self.recorder.log("camera %s: recording%s" % (
                self.cam["name"], " resumed" if self.restarts else " started"))
        if state != self.state or message != self.message:
            self.state, self.message, self.since = state, message, time.time()

    def command(self, out_dir):
        rec = self.recorder
        cmd = [rec.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "warning",
               "-rtsp_transport", self.cam.get("transport") or "tcp"]
        # Socket timeout in microseconds: give up on a dead camera after 10 s.
        cmd += ["-stimeout" if (rec.ffmpeg_major or 99) < 5 else "-timeout", "10000000"]
        cmd += ["-i", self.cam["url"], "-map", "0:v:0"]
        if self.with_audio:
            cmd += ["-map", "0:a:0?"]
        cmd += ["-c", "copy",
                "-f", "segment", "-segment_time", str(SEGMENT_SECONDS),
                "-segment_atclocktime", "1", "-reset_timestamps", "1", "-strftime", "1",
                "-segment_format", "mp4", "-segment_format_options", "movflags=" + MOVFLAGS,
                # "<camera name>_YYYYMMDD-HHMMSS.mp4" (folder_name() removes any %).
                os.path.join(out_dir, self.folder + "_%Y%m%d-%H%M%S.mp4")]
        return cmd

    @property
    def folder(self):
        return self.cam.get("folder") or self.cam["id"]

    def _read_stderr(self, pipe):
        for raw in iter(pipe.readline, b""):
            line = raw.decode("utf-8", "replace").strip()
            if line:
                self.stderr.append(line)
        pipe.close()

    def current_file(self):
        root, _ = self.recorder.root()
        if not root:
            return None
        newest = storage.newest_file(root, self.folder)
        if newest and self.state == "recording":
            return newest[1]
        return None

    # -- main loop -------------------------------------------------------------
    def run(self):
        backoff = 2
        while not self.stopping.is_set():
            root, err = self.recorder.root()
            if not root:
                self._set("error", err)
                self.stopping.wait(10)
                continue
            if not self.recorder.ffmpeg:
                self._set("error", "ffmpeg is not installed")
                self.stopping.wait(30)
                continue
            out_dir = os.path.join(root, self.folder)
            os.makedirs(out_dir, exist_ok=True)
            self._set("connecting")
            started = time.time()
            self.stderr.clear()
            try:
                self.proc = subprocess.Popen(
                    self.command(out_dir), stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                    # Windows: no console window per camera.
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            except OSError as e:
                self._set("error", "cannot start ffmpeg: %s" % e)
                self.stopping.wait(30)
                continue
            threading.Thread(target=self._read_stderr, args=(self.proc.stderr,), daemon=True).start()
            self._watch(out_dir, started)
            code = self.proc.wait()
            self._remove_stubs(out_dir, started)
            if self.stopping.is_set():
                break
            text = "\n".join(self.stderr)
            m = AUDIO_REJECTED.search(text)
            if self.with_audio and m:
                # MP4 cannot hold this audio codec (e.g. G.711) without
                # re-encoding, which this recorder never does: record video only.
                codec = m.group(1) or "this audio codec"
                self.with_audio = False
                self.audio_note = "%s audio cannot be stored in MP4 without re-encoding; recording video only" % codec
                self.recorder.log("camera %s: %s" % (self.cam["name"], self.audio_note))
                continue
            ran = time.time() - started
            last = explain(list(self.stderr)) or "ffmpeg exited with code %s" % code
            self._set("error", last)
            self.restarts += 1
            if ran > 60:
                backoff = 2
            self.recorder.log("camera %s: recording stopped (%s); retrying in %d s"
                              % (self.cam["name"], last, backoff))
            self.stopping.wait(backoff)
            backoff = min(backoff * 2, 60)
        self._set("stopped")

    def _watch(self, out_dir, started):
        """While ffmpeg runs: report 'recording' once data arrives, and restart
        it if no data has been written for STALL_SECONDS."""
        while self.proc.poll() is None:
            if self.stopping.wait(2):
                self._terminate()
                return
            newest = storage.newest_file(os.path.dirname(out_dir), self.folder)
            fresh = newest and newest[3] >= started - 1 and time.time() - newest[3] < STALL_SECONDS
            if fresh:
                self._set("recording", self.audio_note)
            elif time.time() - started > STALL_SECONDS:
                self.stderr.append("no data from the camera for %d s" % STALL_SECONDS)
                self._terminate()
                return

    @staticmethod
    def _remove_stubs(out_dir, started):
        """A run that failed before any video arrived leaves an empty file
        (no playable data); delete those so they do not show as recordings."""
        try:
            names = os.listdir(out_dir)
        except OSError:
            return
        for name in names:
            path = os.path.join(out_dir, name)
            try:
                st = os.stat(path)
                if st.st_mtime >= started - 1 and st.st_size < 1024 and storage.FILE_RE.match(name):
                    os.remove(path)
            except OSError:
                pass

    def _terminate(self):
        proc = self.proc
        if proc and proc.poll() is None:
            try:
                if os.name == "nt":
                    # Windows has no SIGINT for child processes. The files are
                    # fragmented MP4, so ending ffmpeg loses at most the last
                    # second or two.
                    proc.terminate()
                else:
                    proc.send_signal(signal.SIGINT)   # lets ffmpeg close the file cleanly
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
            except OSError:
                pass

    def stop(self):
        self.stopping.set()
        self._terminate()

    def status(self):
        return {
            "state": self.state,
            "message": self.message,
            "since": int(self.since),
            "restarts": self.restarts,
            "audio": self.with_audio,
            "file": self.current_file(),
        }


class Recorder:
    def __init__(self, store, log, is_openwrt=False):
        self.store = store
        self.log = log
        self.is_openwrt = is_openwrt
        self.workers = {}
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.ffmpeg = ffmpeg_binary()
        self.ffmpeg_major = ffmpeg_major(self.ffmpeg) if self.ffmpeg else None
        self.last_cleanup = {"at": None, "deleted": 0}
        # Moving recordings to a new folder (state: idle | running | done | failed).
        self.move = {"state": "idle"}

    def default_root(self):
        """The recordings folder when none is set: /root/recordings on OpenWrt
        (its data folder, /etc/gundilnvr-recorder, is in the configuration
        backups), else "recordings" in the data folder."""
        if self.is_openwrt:
            return "/root/recordings"
        return os.path.join(self.store.data_dir, "recordings")

    def root(self):
        """(recordings folder, None) or (None, reason it cannot be used)."""
        configured = (self.store.settings.get("recordings_dir") or "").strip()
        if not configured:
            configured = self.default_root()
            try:
                os.makedirs(configured, exist_ok=True)
            except OSError as e:
                return None, "Cannot create the recordings folder %s: %s" % (configured, e)
        if not os.path.isdir(configured):
            return None, ("Recordings folder %s does not exist or cannot be opened "
                          "(is the disk mounted? can the recorder's account open it?)" % configured)
        if not os.access(configured, os.W_OK):
            return None, "Recordings folder %s is not writable" % configured
        return configured, None

    def start(self):
        self.migrate_folders()
        if not self.ffmpeg:
            self.log("ffmpeg not found: install it, then restart the service")
        self.sync()
        threading.Thread(target=self._storage_loop, daemon=True, name="storage").start()

    def sync(self):
        """Match running workers to the camera list (after any change)."""
        with self.lock:
            wanted = {c["id"]: c for c in self.store.cameras if c.get("enabled", True)}
            for cam_id, worker in list(self.workers.items()):
                cam = wanted.get(cam_id)
                if cam is None or cam["url"] != worker.cam["url"] \
                        or cam.get("transport") != worker.cam.get("transport") \
                        or cam.get("folder") != worker.cam.get("folder"):
                    worker.stop()
                    del self.workers[cam_id]
                elif cam["name"] != worker.cam["name"]:
                    worker.cam["name"] = cam["name"]
            for cam_id, cam in wanted.items():
                if cam_id not in self.workers:
                    worker = CameraWorker(self, cam)
                    self.workers[cam_id] = worker
                    worker.start()

    def stop_camera(self, cam_id):
        """Stop one camera's recording (sync() starts it again)."""
        with self.lock:
            w = self.workers.pop(cam_id, None)
        if w:
            w.stop()
            w.join(timeout=15)

    def migrate_folders(self):
        """Make each camera's folder (and file names) match its name as
        folder_name() gives it now. Covers recorders from older versions
        (folder <camera id>, files YYYYMMDD-HHMMSS.mp4) and older naming rules
        (spaces kept). Folders are renamed here; files in the background, while
        recording already continues in the new folder."""
        root, _ = self.root()
        renames = []
        with self.store.lock:
            taken = set()
            for cam in self.store.cameras:
                want = storage.folder_name(cam["name"])
                if want.lower() in taken:
                    want = storage.folder_name("%s %s" % (cam["name"], cam["id"]))
                taken.add(want.lower())
                old = cam.get("folder") or cam["id"]
                if cam.get("folder") == want:
                    continue
                cam["folder"] = want
                renames.append((old, want))
                if root:
                    try:
                        storage.rename_folder(root, old, want)
                    except OSError as e:
                        self.log("storage: could not rename folder %s: %s" % (old, e))
            if renames:
                self.store.save()
        if not renames or not root:
            return

        def run():
            total = 0
            for old, want in renames:
                total += storage.rename_files(root, want, want, self.log, old_folder=old)
            if total:
                self.log("storage: renamed %d recording(s) to <camera_name>_<date-time>.mp4" % total)
        threading.Thread(target=run, daemon=True, name="migrate").start()

    def restart_all(self):
        """Restart every camera's ffmpeg, e.g. so it writes to a new folder."""
        with self.lock:
            workers = list(self.workers.values())
            self.workers.clear()
        for w in workers:
            w.stop()
        self.sync()

    def moving(self):
        return self.move.get("state") == "running"

    def start_move(self, old_root, new_root):
        """Move the recordings of old_root into new_root in the background."""
        count, size = storage.recordings_size(old_root)
        self.move = {"state": "running", "from": old_root, "to": new_root, "files": count,
                     "bytes": size, "moved": 0, "skipped": 0, "failed": 0, "done_bytes": 0,
                     "started": int(time.time())}
        self.log("storage: moving %d recording(s), %.1f MB, from %s to %s"
                 % (count, size / 1e6, old_root, new_root))

        def progress(moved, skipped, done):
            self.move.update(moved=moved, skipped=skipped, done_bytes=done)

        def run():
            try:
                moved, skipped, failed = storage.move_all(old_root, new_root, progress, self.log)
                self.move.update(state="failed" if failed else "done", moved=moved, skipped=skipped,
                                 failed=failed, finished=int(time.time()))
                self.log("storage: move finished: %d moved, %d already there, %d failed"
                         % (moved, skipped, failed))
            except Exception as e:  # never leave the state as "running"
                self.move.update(state="failed", error=str(e), finished=int(time.time()))
                self.log("storage: move stopped: %s" % e)
        threading.Thread(target=run, daemon=True, name="move").start()

    def busy_files(self):
        root, _ = self.root()
        busy = set()
        if not root:
            return busy
        with self.lock:
            workers = list(self.workers.values())
        for w in workers:
            newest = storage.newest_file(root, w.folder)
            if newest and w.proc and w.proc.poll() is None:
                busy.add(os.path.join(root, w.folder, newest[1]))
        return busy

    def recording_file(self, folder):
        """Name of the file being written in this camera folder, if any."""
        with self.lock:
            w = next((x for x in self.workers.values() if x.folder == folder), None)
        return w.current_file() if w else None

    def camera_status(self, cam):
        with self.lock:
            w = self.workers.get(cam["id"])
        if not cam.get("enabled", True):
            return {"state": "disabled", "message": "", "since": None, "restarts": 0, "audio": None, "file": None}
        if not w:
            return {"state": "starting", "message": "", "since": None, "restarts": 0, "audio": None, "file": None}
        return w.status()

    def cleanup_now(self):
        root, _ = self.root()
        if not root:
            return 0
        s = self.store.settings
        deleted = storage.cleanup(root, float(s.get("min_free_percent") or 0),
                                  self.busy_files(), self.log,
                                  max_files_per_camera=int(s.get("max_files_per_camera") or 0))
        self.last_cleanup = {"at": int(time.time()), "deleted": deleted}
        return deleted

    def _storage_loop(self):
        while not self.stopping.wait(STORAGE_CHECK_SECONDS):
            try:
                self.cleanup_now()
            except Exception as e:  # never let storage management die
                self.log("storage: check failed: %s" % e)

    def shutdown(self):
        self.stopping.set()
        with self.lock:
            workers = list(self.workers.values())
            self.workers.clear()
        for w in workers:
            w.stop()
