"""HTTP API: sign-in, forced password change, permissions of portal keys and
the local token, and range requests. Runs the real server on a free port with
a temporary data folder (no cameras are recorded)."""
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sprec import server  # noqa: E402
from sprec.auth import Auth  # noqa: E402
from sprec.store import Store  # noqa: E402
from sprec.worker import Recorder  # noqa: E402


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = tempfile.mkdtemp()
        store = Store(cls.data)
        store.load()
        auth = Auth(store)
        auth.ensure_admin(lambda m: None)
        auth.ensure_local_token()
        os.environ["SPREC_FFMPEG"] = "/nonexistent/ffmpeg"
        rec = Recorder(store, lambda m: None)
        server.APP.update(store=store, auth=auth, recorder=rec, tls=False)
        cls.port = free_port()
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", cls.port), server.Handler)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        with open(os.path.join(cls.data, "initial-admin-password")) as fh:
            cls.initial = fh.read().strip()
        cls.local = auth.local_token
        # one recording file for the read tests
        root, _ = rec.root()
        os.makedirs(os.path.join(root, "abcd1234"))
        with open(os.path.join(root, "abcd1234", "20260101-120000.mp4"), "wb") as fh:
            fh.write(bytes(range(256)) * 4)

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        shutil.rmtree(cls.data, ignore_errors=True)

    def call(self, method, path, body=None, token=None, headers=None):
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path), method=method,
                                     data=json.dumps(body).encode() if body is not None else None)
        req.add_header("Content-Type", "application/json")
        if token:
            req.add_header("Authorization", "Bearer " + token)
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req) as res:
                raw = res.read()
                return res.status, (json.loads(raw) if res.headers.get("Content-Type", "").startswith("application/json") else raw), res.headers
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), e.headers

    def login(self, username, password):
        code, body, _ = self.call("POST", "/api/login", {"username": username, "password": password, "client": "cli"})
        return code, body

    def test_01_forced_password_change(self):
        code, body = self.login("admin", self.initial)
        self.assertEqual(200, code)
        self.assertTrue(body["user"]["must_change_password"])
        token = body["token"]
        self.assertEqual(403, self.call("GET", "/api/cameras", token=token)[0])
        self.assertEqual(400, self.call("PUT", "/api/me/password", {"password": "ADMIN"}, token)[0])
        self.assertEqual(400, self.call("PUT", "/api/me/password", {"password": "short"}, token)[0])
        self.assertEqual(200, self.call("PUT", "/api/me/password", {"password": "Admin-pass-1"}, token)[0])
        self.assertEqual(200, self.call("GET", "/api/cameras", token=token)[0])
        self.assertFalse(os.path.exists(os.path.join(self.data, "initial-admin-password")))
        self.assertEqual(401, self.login("admin", self.initial)[0])

    def test_02_cookie_writes_need_header(self):
        code, body, headers = self.call("POST", "/api/login", {"username": "admin", "password": "Admin-pass-1"})
        cookie = headers["Set-Cookie"].split(";")[0]
        self.assertIn("HttpOnly", headers["Set-Cookie"])
        self.assertNotIn("token", body)
        self.assertEqual(403, self.call("POST", "/api/cameras", {"name": "x", "url": "rtsp://x/1"}, headers={"Cookie": cookie})[0])
        self.assertEqual(201, self.call("POST", "/api/cameras", {"name": "Cam", "url": "rtsp://10.0.0.1/1", "enabled": False},
                                        headers={"Cookie": cookie, "X-Requested-With": "sprec"})[0])

    def test_03_portal_key_is_read_only(self):
        _, body = self.login("admin", "Admin-pass-1")
        code, key, _ = self.call("POST", "/api/keys", {"name": "Portal"}, body["token"])
        self.assertEqual(201, code)
        k = key["key"]
        self.assertTrue(k.startswith("sprk_"))
        code, status, _ = self.call("GET", "/api/status", token=k)
        self.assertEqual(200, code)
        self.assertIsNone(status["recordings_dir"])
        self.assertTrue(all("url" not in c for c in status["cameras"]))
        for method, path in (("GET", "/api/cameras"), ("GET", "/api/settings"), ("GET", "/api/users"),
                             ("GET", "/api/keys"), ("POST", "/api/cameras"), ("PUT", "/api/settings"),
                             ("DELETE", "/api/recordings/abcd1234/20260101-120000.mp4")):
            self.assertEqual(403, self.call(method, path, {} if method != "GET" else None, k)[0], path)
        self.assertEqual(200, self.call("GET", "/api/recordings/abcd1234/days", token=k)[0])
        code, raw, headers = self.call("GET", "/api/recordings/abcd1234/20260101-120000.mp4", token=k, headers={"Range": "bytes=10-19"})
        self.assertEqual(206, code)
        self.assertEqual(bytes(range(10, 20)), raw)
        self.assertEqual("bytes 10-19/1024", headers["Content-Range"])
        self.assertEqual(401, self.call("GET", "/api/info", token="sprk_" + "x" * 40)[0])

    def test_04_local_token(self):
        self.assertEqual(200, self.call("GET", "/api/settings", token=self.local)[0])
        self.assertEqual(401, self.call("GET", "/api/settings", token=self.local + "x")[0])

    def test_05_validation(self):
        bad = [({"name": "x", "url": "http://cam/1"}, "rtsp"), ({"name": "", "url": "rtsp://c/1"}, "Name")]
        for body, word in bad:
            code, res, _ = self.call("POST", "/api/cameras", body, self.local)
            self.assertEqual(400, code)
            self.assertIn(word, res["error"])
        self.assertEqual(400, self.call("PUT", "/api/settings", {"recordings_dir": "relative/path"}, self.local)[0])
        self.assertEqual(400, self.call("PUT", "/api/settings", {"min_free_percent": 95}, self.local)[0])
        self.assertEqual(404, self.call("GET", "/api/recordings/abcd1234/..%2f..%2fconfig.json", token=self.local)[0])

    def test_05b_camera_names_are_folders(self):
        code, cam, _ = self.call("POST", "/api/cameras", {"name": "Gate: North", "url": "rtsp://10.0.0.2/1", "enabled": False}, self.local)
        self.assertEqual(201, code)
        self.assertEqual("Gate_North", cam["folder"])
        code, res, _ = self.call("POST", "/api/cameras", {"name": "gate north", "url": "rtsp://10.0.0.3/1", "enabled": False}, self.local)
        self.assertEqual(409, code)
        self.assertIn("already uses this name", res["error"])
        root = server.APP["recorder"].root()[0]
        os.makedirs(os.path.join(root, "Gate_North"))
        with open(os.path.join(root, "Gate_North", "Gate_North_20260102-080000.mp4"), "wb") as fh:
            fh.write(b"y" * 10)
        # Rename: folder and files follow.
        code, cam2, _ = self.call("PUT", "/api/cameras/" + cam["id"], {"name": "Main Gate"}, self.local)
        self.assertEqual("Main_Gate", cam2["folder"])
        import time as _t
        for _ in range(30):
            if os.path.exists(os.path.join(root, "Main_Gate", "Main_Gate_20260102-080000.mp4")):
                break
            _t.sleep(0.1)
        self.assertEqual(["Main_Gate_20260102-080000.mp4"], os.listdir(os.path.join(root, "Main_Gate")))
        self.assertFalse(os.path.exists(os.path.join(root, "Gate_North")))
        # Listed, played and downloaded by folder name (URL-encoded).
        info = self.call("GET", "/api/info", token=self.local)[1]
        self.assertIn("Main_Gate", [c["folder"] for c in info["cameras"]])
        files = self.call("GET", "/api/recordings/Main_Gate?date=2026-01-02", token=self.local)[1]
        self.assertEqual("Main_Gate_20260102-080000.mp4", files[0]["file"])
        code, raw, headers = self.call("GET", "/api/recordings/Main_Gate/Main_Gate_20260102-080000.mp4?download=1", token=self.local)
        self.assertEqual(200, code)
        self.assertIn('filename="Main_Gate_20260102-080000.mp4"', headers["Content-Disposition"])
        self.assertEqual(404, self.call("GET", "/api/recordings/..%2F..%2Fetc/passwd", token=self.local)[0])
        self.call("DELETE", "/api/cameras/" + cam["id"] + "?delete_recordings=1", token=self.local)
        self.assertFalse(os.path.exists(os.path.join(root, "Main_Gate")))

    def test_05c_delete_recordings(self):
        root = server.APP["recorder"].root()[0]
        for folder in ("Cam_A", "Cam_B"):
            os.makedirs(os.path.join(root, folder), exist_ok=True)
            for t in ("080000", "080500"):
                with open(os.path.join(root, folder, "%s_20260103-%s.mp4" % (folder, t)), "wb") as fh:
                    fh.write(b"z" * 10)
        ro = self.call("POST", "/api/keys", {"name": "read only"}, self.local)[1]["key"]
        rw = self.call("POST", "/api/keys", {"name": "can delete", "allow_delete": True}, self.local)[1]
        self.assertTrue(rw["allow_delete"])
        rw = rw["key"]
        self.assertFalse(self.call("GET", "/api/info", token=ro)[1]["can_delete"])
        self.assertTrue(self.call("GET", "/api/info", token=rw)[1]["can_delete"])
        code, res, _ = self.call("DELETE", "/api/recordings", token=ro)
        self.assertEqual(403, code)
        self.assertIn("may not manage recordings", res["error"])
        # The per-camera file limit: same permission.
        self.assertEqual(403, self.call("PUT", "/api/storage/limits", {"max_files_per_camera": 5}, ro)[0])
        self.assertEqual(400, self.call("PUT", "/api/storage/limits", {"max_files_per_camera": -1}, rw)[0])
        self.assertEqual(400, self.call("PUT", "/api/storage/limits", {"max_files_per_camera": "5"}, rw)[0])
        code, res, _ = self.call("PUT", "/api/storage/limits", {"max_files_per_camera": 2016}, rw)
        self.assertEqual((200, 2016), (code, res["max_files_per_camera"]))
        self.assertEqual(2016, self.call("GET", "/api/status", token=ro)[1]["max_files_per_camera"])
        self.assertEqual(403, self.call("PUT", "/api/settings", {"min_free_percent": 50}, rw)[0])   # nothing else
        self.call("PUT", "/api/storage/limits", {"max_files_per_camera": 0}, self.local)
        # One camera; the file being written is kept.
        busy = os.path.join(root, "Cam_A", "Cam_A_20260103-080500.mp4")
        with mock.patch.object(server.APP["recorder"], "busy_files", return_value={busy}):
            code, res, _ = self.call("DELETE", "/api/recordings?camera=Cam_A", token=rw)
        self.assertEqual((200, 1), (code, res["deleted"]))
        self.assertEqual(["Cam_A_20260103-080500.mp4"], os.listdir(os.path.join(root, "Cam_A")))
        self.assertEqual(2, len(os.listdir(os.path.join(root, "Cam_B"))))
        # Everything.
        code, res, _ = self.call("DELETE", "/api/recordings", token=self.local)
        self.assertEqual(200, code)
        self.assertFalse(os.path.exists(os.path.join(root, "Cam_B")))
        self.assertFalse(os.path.exists(os.path.join(root, "abcd1234")))
        self.assertEqual(404, self.call("DELETE", "/api/recordings?camera=..", token=self.local)[0])
        # Put back the file the other tests use.
        os.makedirs(os.path.join(root, "abcd1234"))
        with open(os.path.join(root, "abcd1234", "20260101-120000.mp4"), "wb") as fh:
            fh.write(bytes(range(256)) * 4)

    def test_06_users(self):
        # One account only: no adding or deleting accounts.
        self.assertIn(self.call("POST", "/api/users", {"username": "tech", "password": "Tech-pass-1"}, self.local)[0], (404, 405))
        self.assertIn(self.call("DELETE", "/api/users/admin", token=self.local)[0], (404, 405))
        self.assertEqual(404, self.call("PUT", "/api/users/tech/password", {"password": "Tech-pass-1"}, self.local)[0])
        users = self.call("GET", "/api/users", token=self.local)[1]
        self.assertEqual([u["username"] for u in users], ["admin"])

    def test_06b_idle_sign_out(self):
        _, body = self.login("admin", "Admin-pass-1")
        token = body["token"]
        store = server.APP["store"]
        self.assertEqual(30, self.call("GET", "/api/me", token=token)[1]["idle_minutes"])
        sess = next(s for s in store.data["sessions"] if s["h"] == __import__("sprec.auth").auth.sha256(token))
        sess["cli"] = False                        # a web session: requests alone do not count
        sess["seen"] -= 31 * 60
        self.assertEqual(200, self.call("GET", "/api/status", token=token)[0])   # inside the 2 min leeway
        self.assertEqual(200, self.call("POST", "/api/touch", {}, token)[0])     # input reported
        sess["seen"] -= 33 * 60
        self.assertEqual(401, self.call("GET", "/api/status", token=token)[0])
        # CLI sessions: each command counts as activity.
        _, body = self.login("admin", "Admin-pass-1")
        cli = next(s for s in store.data["sessions"] if s["h"] == __import__("sprec.auth").auth.sha256(body["token"]))
        cli["seen"] -= 20 * 60
        self.assertEqual(200, self.call("GET", "/api/status", token=body["token"])[0])
        self.assertLess(__import__("time").time() - cli["seen"], 5)
        # Setting: 0 = off, else 5-1440.
        for bad in (4, 1441, "30", True):
            self.assertEqual(400, self.call("PUT", "/api/settings", {"idle_minutes": bad}, self.local)[0], bad)
        self.assertEqual(200, self.call("PUT", "/api/settings", {"idle_minutes": 0}, self.local)[0])
        cli["seen"] -= 10 * 3600
        cli["cli"] = False
        self.assertEqual(200, self.call("GET", "/api/status", token=body["token"])[0])
        self.call("PUT", "/api/settings", {"idle_minutes": 30}, self.local)

    def test_06c_move_recordings(self):
        import time as _t
        from sprec import storage as st
        rec = server.APP["recorder"]
        old_root = rec.root()[0]
        with open(os.path.join(old_root, "abcd1234", "20260101-120500.mp4"), "wb") as fh:
            fh.write(b"x" * 100)
        new = tempfile.mkdtemp()
        # Not enough space on another disk: refused, nothing changes.
        with mock.patch.object(st, "same_disk", return_value=False), \
                mock.patch.object(st, "disk_usage", return_value={"total": 1000, "used": 950, "free": 50, "free_percent": 5}):
            code, res, _ = self.call("PUT", "/api/settings", {"recordings_dir": new, "move_recordings": True}, self.local)
        self.assertEqual(400, code)
        self.assertIn("Not enough space", res["error"])
        self.assertEqual(old_root, rec.root()[0])
        # Inside the current folder: refused.
        inner = os.path.join(old_root, "sub")
        os.makedirs(inner)
        self.assertEqual(400, self.call("PUT", "/api/settings", {"recordings_dir": inner, "move_recordings": True}, self.local)[0])
        # Normal move.
        code, _, _ = self.call("PUT", "/api/settings", {"recordings_dir": new, "move_recordings": True}, self.local)
        self.assertEqual(200, code)
        for _ in range(300):   # up to 30 s: the move runs in the background
            if rec.move.get("state") != "running":
                break
            _t.sleep(0.1)
        self.assertEqual("done", rec.move["state"])
        self.assertEqual(2, rec.move["moved"])
        self.assertEqual(["20260101-120000.mp4", "20260101-120500.mp4"], sorted(os.listdir(os.path.join(new, "abcd1234"))))
        self.assertEqual(2, len(self.call("GET", "/api/recordings/abcd1234?date=2026-01-01", token=self.local)[1]))
        self.assertEqual("done", self.call("GET", "/api/status", token=self.local)[1]["move"]["state"])
        # Back again without moving: files stay in the new folder.
        self.call("PUT", "/api/settings", {"recordings_dir": old_root}, self.local)
        self.assertEqual(2, len(os.listdir(os.path.join(new, "abcd1234"))))
        self.call("PUT", "/api/settings", {"recordings_dir": new}, self.local)

    def test_06d_move_without_current_folder(self):
        # No usable current folder (OpenWrt before a disk is chosen, or the
        # disk is gone): "move" is ignored and the new folder is used.
        rec = server.APP["recorder"]
        back = rec.root()[0]
        with mock.patch.object(rec, "root", return_value=(None, "no folder")):
            target = tempfile.mkdtemp()
            code, res, _ = self.call("PUT", "/api/settings", {"recordings_dir": target, "move_recordings": True}, self.local)
        self.assertEqual(200, code, res)
        self.assertEqual(target, res["recordings_dir"])
        self.assertNotEqual("running", rec.move.get("state"))
        self.call("PUT", "/api/settings", {"recordings_dir": back}, self.local)

    def test_06e_uninstall(self):
        from sprec import uninstall
        # A portal key without full control may not.
        code, key, _ = self.call("POST", "/api/keys", {"name": "Updates only", "allow_update": True}, self.local)
        self.assertEqual(201, code)
        self.assertEqual(403, self.call("POST", "/api/uninstall", {}, key["key"])[0])
        # Not possible on this machine: refused with the reason, nothing done.
        with mock.patch.object(uninstall, "problem", return_value="Install it again once"):
            code, res, _ = self.call("POST", "/api/uninstall", {}, self.local)
        self.assertEqual(409, code)
        self.assertIn("Install it again", res["error"])
        # The recordings: only the cameras' *.mp4 files go.
        root = tempfile.mkdtemp()
        os.makedirs(os.path.join(root, "cam1"))
        os.makedirs(os.path.join(root, "other"))
        for n in ("cam1/a.mp4", "cam1/b.mp4", "cam1/notes.txt", "other/c.mp4"):
            open(os.path.join(root, n), "w").close()
        self.assertEqual(2, uninstall.delete_recordings(root, ["cam1", "../x", ""], lambda m: None))
        self.assertEqual(["notes.txt"], os.listdir(os.path.join(root, "cam1")))
        self.assertTrue(os.path.exists(os.path.join(root, "other", "c.mp4")))
        # Possible: answered first, then the recorder stops and hands over.
        import time as _t
        calls = []
        with mock.patch.object(uninstall, "problem", return_value=""), \
                mock.patch.object(uninstall, "start", side_effect=lambda d, dd, log: calls.append(dd)):
            code, res, _ = self.call("POST", "/api/uninstall", {"delete_data": False}, self.local)
            self.assertEqual(202, code)
            for _ in range(30):
                if calls:
                    break
                _t.sleep(0.1)
        self.assertEqual([False], calls)
        server.APP["recorder"].stopping.clear()

    def test_06f_config_backup(self):
        code, key, _ = self.call("POST", "/api/keys", {"name": "No signin", "allow_update": True}, self.local)
        self.assertEqual(403, self.call("GET", "/api/config-backup", token=key["key"])[0])
        code, backup, _ = self.call("GET", "/api/config-backup", token=self.local)
        self.assertEqual(200, code)
        self.assertEqual("sprec-config", backup["format"])
        self.assertNotIn("sessions", backup["config"])
        names = [c["name"] for c in backup["config"]["cameras"]]
        # Change something, then restore: it comes back.
        cam = backup["config"]["cameras"][0]
        self.assertEqual(200, self.call("PUT", "/api/cameras/%s" % cam["id"], {"name": "Renamed"}, self.local)[0])
        backup["config"]["settings"]["recordings_dir"] = "/nonexistent/folder"
        code, res, _ = self.call("PUT", "/api/config-backup", backup, self.local)
        self.assertEqual(200, code, res)
        code, cams, _ = self.call("GET", "/api/cameras", token=self.local)
        self.assertEqual(names, [c["name"] for c in cams])
        self.assertNotEqual("/nonexistent/folder", self.call("GET", "/api/settings", token=self.local)[1]["recordings_dir"])
        # Garbage is refused.
        self.assertEqual(400, self.call("PUT", "/api/config-backup", {"format": "x"}, self.local)[0])

    def test_07_throttle(self):
        for _ in range(10):
            self.login("nobody", "wrong-password")
        self.assertEqual(429, self.login("admin", "Admin-pass-1")[0])


if __name__ == "__main__":
    unittest.main()
