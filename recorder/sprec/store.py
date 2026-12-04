"""Configuration and account store: one JSON file, written atomically."""

import copy
import json
import os
import socket
import threading

DEFAULT_SETTINGS = {
    "site_name": "",
    # Where the MP4 files go. Empty: <data dir>/recordings (not on OpenWrt,
    # where the internal flash is too small; a folder must be chosen there).
    "recordings_dir": "",
    # Storage management: delete the oldest files when the disk's free space
    # drops below this percentage...
    "min_free_percent": 10,
    # ...or when one camera has more files than this (0 = no limit). 12 files
    # are one hour, 288 one day.
    "max_files_per_camera": 0,
    "rtsp_transport": "tcp",   # default for new cameras: tcp | udp
    "session_hours": 12,
    # Sign out after this many minutes without mouse/keyboard input (web) or
    # without a command (CLI). 0 = never.
    "idle_minutes": 30,
}

EMPTY = {
    "version": 1,
    "settings": {},
    "cameras": [],
    "users": [],
    "sessions": [],
    "portal_keys": [],
}


class Store:
    def __init__(self, data_dir):
        self.data_dir = data_dir
        self.path = os.path.join(data_dir, "config.json")
        self.lock = threading.RLock()
        self.data = copy.deepcopy(EMPTY)

    def load(self):
        os.makedirs(self.data_dir, exist_ok=True)
        try:
            os.chmod(self.data_dir, 0o700)
        except OSError:
            pass
        with self.lock:
            if os.path.exists(self.path):
                with open(self.path, encoding="utf-8") as fh:
                    raw = json.load(fh)
                for key, value in EMPTY.items():
                    self.data[key] = raw.get(key, copy.deepcopy(value))
            settings = dict(DEFAULT_SETTINGS)
            settings.update(self.data.get("settings") or {})
            if not settings["site_name"]:
                settings["site_name"] = socket.gethostname()
            # Removed setting: a total file limit (all cameras) saved by an
            # older version must not keep deleting files unseen.
            settings.pop("max_files", None)
            self.data["settings"] = settings

    def save(self):
        with self.lock:
            tmp = self.path + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(self.data, fh, indent=2)
            os.replace(tmp, self.path)

    # Convenience accessors -------------------------------------------------
    @property
    def settings(self):
        return self.data["settings"]

    @property
    def cameras(self):
        return self.data["cameras"]

    @property
    def users(self):
        return self.data["users"]

    def camera(self, cam_id):
        return next((c for c in self.cameras if c["id"] == cam_id), None)

    def user(self, username):
        username = (username or "").strip().lower()
        return next((u for u in self.users if u["username"] == username), None)
