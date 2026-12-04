"""Portal-pushed software updates: package checks, the launcher's choice of
version and its going back after a failed start, the API permissions, and
that the portal computes the same build id as the recorder."""
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
from sprec import server, update  # noqa: E402
from sprec.auth import Auth  # noqa: E402
from sprec.store import Store  # noqa: E402
from sprec.worker import Recorder  # noqa: E402

LAUNCHER = os.path.join(ROOT, "bin", "gundilnvr-recorder")


def package(overrides=None, extra=None):
    """A .tar.gz of this recorder's program, with some files replaced."""
    overrides = overrides or {}
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for rel, full in update.program_files(ROOT):
            with open(full, "rb") as fh:
                data = overrides.get(rel, fh.read())
            info = tarfile.TarInfo(rel)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for info, data in extra or []:
            tar.addfile(info, io.BytesIO(data) if data is not None else None)
    return buf.getvalue()


def with_version(v):
    return {"sprec/__init__.py": ('"""x"""\n__version__ = "%s"\n' % v).encode()}


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.data = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.data, ignore_errors=True)

    def test_install_and_previous_kept(self):
        v, b = update.install(self.data, package(with_version("2.0.0")))
        self.assertEqual(v, "2.0.0")
        self.assertEqual(b, update.build_id(os.path.join(self.data, "app")))
        self.assertTrue(os.path.exists(os.path.join(self.data, "app", ".pending")))
        self.assertEqual(oct(os.stat(os.path.join(self.data, "app")).st_mode & 0o777), oct(0o755))
        update.install(self.data, package(with_version("3.0.0")))
        self.assertTrue(os.path.isdir(os.path.join(self.data, "app.prev")))
        self.assertFalse(os.path.exists(os.path.join(self.data, "app.prev", ".pending")))
        self.assertEqual(update.read_state(self.data)["version"], "3.0.0")

    def test_bad_packages(self):
        cases = [
            (b"not a tar", "not a valid"),
            (package(extra=[(tarfile.TarInfo("../evil.py"), b"x")]), "unexpected path"),
            (package(extra=[(tarfile.TarInfo("etc/passwd"), b"x")]), "unexpected path"),
            (package(extra=[(tarfile.TarInfo("sprec/.hidden"), b"x")]), "unexpected path"),
            (package({"sprec/server.py": b"def broken(:\n"}), "does not run"),
        ]
        link = tarfile.TarInfo("sprec/link.py")
        link.type = tarfile.SYMTYPE
        link.linkname = "/etc/passwd"
        cases.append((package(extra=[(link, None)]), "only files"))
        # incomplete: only the package's __init__
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            info = tarfile.TarInfo("sprec/__init__.py")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"\n"))
        cases.append((buf.getvalue(), "incomplete"))
        for blob, msg in cases:
            with self.assertRaises(update.UpdateError) as cm:
                update.install(self.data, blob)
            self.assertIn(msg, str(cm.exception))
            self.assertFalse(os.path.exists(os.path.join(self.data, "app")))
            self.assertFalse(os.path.exists(os.path.join(self.data, "app.new")))

    def test_damaged_on_the_way(self):
        with self.assertRaises(update.UpdateError) as cm:
            update.install(self.data, package(), expected_build="000000000000")
        self.assertIn("damaged", str(cm.exception))

    def test_confirm(self):
        update.install(self.data, package(with_version("2.0.0")))
        app = os.path.join(self.data, "app")
        self.assertFalse(update.confirm(self.data, ROOT))     # not the version that runs
        self.assertTrue(update.confirm(self.data, app))
        self.assertFalse(os.path.exists(os.path.join(app, ".pending")))
        self.assertEqual(update.read_state(self.data)["state"], "ok")


class LauncherTests(unittest.TestCase):
    """The launcher prints the main help (with the version) for --help."""

    def setUp(self):
        self.data = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.data, ignore_errors=True)

    def version_used(self, *args):
        out = subprocess.run([sys.executable, LAUNCHER, "--data", self.data, "--help"] + list(args),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
        for word in out.stdout.split():
            if word[:1].isdigit() and word.count(".") == 2:
                return word.rstrip(":")
        self.fail(out.stdout + out.stderr)

    def test_choice_and_going_back(self):
        from sprec import __version__ as installed
        self.assertEqual(self.version_used("serve"), installed)
        update.install(self.data, package(with_version("2.0.0")))
        self.assertEqual(self.version_used("serve"), "2.0.0")      # first start: on trial
        update.confirm(self.data, os.path.join(self.data, "app"))
        self.assertEqual(self.version_used("serve"), "2.0.0")
        self.assertEqual(self.version_used(), installed)          # other commands: installed program
        update.install(self.data, package(with_version("3.0.0")))
        self.assertEqual(self.version_used("serve"), "3.0.0")      # on trial
        self.assertEqual(self.version_used("serve"), "2.0.0")      # stopped before confirming: back to 2.0.0
        self.assertEqual(update.read_state(self.data)["state"], "rolled_back")
        self.assertTrue(os.path.isdir(os.path.join(self.data, "app.failed")))
        self.assertEqual(self.version_used("serve"), "2.0.0")
        # A folder others could write is ignored.
        os.chmod(os.path.join(self.data, "app"), 0o777)
        self.assertEqual(self.version_used("serve"), installed)

    def test_first_update_fails(self):
        from sprec import __version__ as installed
        update.install(self.data, package(with_version("2.0.0")))
        self.assertEqual(self.version_used("serve"), "2.0.0")
        self.assertEqual(self.version_used("serve"), installed)
        self.assertFalse(os.path.exists(os.path.join(self.data, "app")))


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
        cls.restarts = []
        server.APP.update(store=store, auth=auth, recorder=Recorder(store, lambda m: None), tls=False,
                          build=update.build_id(ROOT), self_update=True, restart=lambda: cls.restarts.append(1))
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        cls.port = s.getsockname()[1]
        s.close()
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", cls.port), server.Handler)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.local = auth.local_token
        cls.read_key, _ = auth.new_portal_key("read")
        cls.upd_key, cls.upd_entry = auth.new_portal_key("upd", allow_update=True)

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        shutil.rmtree(cls.data, ignore_errors=True)

    def call(self, method, path, token, body=None, raw=None, headers=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path), method=method, data=data)
        req.add_header("Authorization", "Bearer " + token)
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def test_01_info(self):
        code, info = self.call("GET", "/api/info", self.read_key)
        self.assertEqual(code, 200)
        self.assertEqual(info["build"], update.build_id(ROOT))
        self.assertFalse(info["can_update"])
        self.assertTrue(self.call("GET", "/api/info", self.upd_key)[1]["can_update"])

    def test_02_update_permissions(self):
        blob = package(with_version("2.0.0"))
        code, body = self.call("PUT", "/api/update", self.read_key, raw=blob)
        self.assertEqual(code, 403)
        self.assertIn("software updates", body["error"])
        same = update.build_id(ROOT)
        code, body = self.call("PUT", "/api/update", self.upd_key, raw=package(), headers={"X-Sprec-Build": same})
        self.assertEqual((code, body["restarting"]), (200, False))
        code, body = self.call("PUT", "/api/update", self.upd_key, raw=b"junk")
        self.assertEqual(code, 400)
        self.assertEqual(update.read_state(self.data)["state"], "failed")
        server.APP["self_update"] = False
        self.assertEqual(self.call("PUT", "/api/update", self.upd_key, raw=blob)[0], 409)
        server.APP["self_update"] = True
        code, body = self.call("PUT", "/api/update", self.upd_key, raw=blob)
        self.assertEqual((code, body["version"], body["restarting"]), (202, "2.0.0", True))
        time.sleep(1.5)
        self.assertEqual(self.restarts, [1])
        self.assertTrue(os.path.isdir(os.path.join(self.data, "app", "sprec")))

    def test_03_key_permissions(self):
        code, k = self.call("PUT", "/api/keys/" + self.upd_entry["id"], self.local, {"allow_update": False, "allow_delete": True})
        self.assertEqual((code, k["allow_update"], k["allow_delete"]), (200, False, True))
        self.assertNotIn("h", k)
        self.assertEqual(self.call("PUT", "/api/update", self.upd_key, raw=b"x")[0], 403)
        self.assertEqual(self.call("PUT", "/api/keys/" + self.upd_entry["id"], self.upd_key, {"allow_update": True})[0], 403)
        self.assertEqual(self.call("PUT", "/api/keys/" + self.upd_entry["id"], self.local, {"allow_update": "yes"})[0], 400)


class SiteNameTests(ApiTests):
    def test_02_update_permissions(self):  # not repeated here
        pass

    def test_03_key_permissions(self):
        pass

    def test_04_site_name(self):
        code, body = self.call("PUT", "/api/site-name", self.read_key, {"site_name": "X"})
        self.assertEqual(code, 403)
        _, k = self.call("PUT", "/api/keys/" + self.upd_entry["id"], self.local, {"allow_delete": True})
        code, body = self.call("PUT", "/api/site-name", self.upd_key, {"site_name": "  LRT \x07Abdullah Hukum  "})
        self.assertEqual((code, body["site_name"]), (200, "LRT  Abdullah Hukum"))
        self.assertEqual(self.call("GET", "/api/info", self.upd_key)[1]["site_name"], "LRT  Abdullah Hukum")
        self.assertEqual(self.call("PUT", "/api/site-name", self.upd_key, {"site_name": "  "})[0], 400)
        self.assertEqual(self.call("PUT", "/api/site-name", self.upd_key, {"site_name": 5})[0], 400)


class CameraKeyTests(SiteNameTests):
    def test_04_site_name(self):  # covered above
        pass

    def test_05_cameras(self):
        self.assertEqual(self.call("GET", "/api/cameras", self.read_key)[0], 403)
        self.assertEqual(self.call("POST", "/api/cameras", self.read_key, {"name": "x", "url": "rtsp://h/s"})[0], 403)
        self.assertFalse(self.call("GET", "/api/info", self.read_key)[1]["can_cameras"])
        self.call("PUT", "/api/keys/" + self.upd_entry["id"], self.local, {"allow_cameras": True})
        self.assertTrue(self.call("GET", "/api/info", self.upd_key)[1]["can_cameras"])
        code, cam = self.call("POST", "/api/cameras", self.upd_key, {"name": "Gate", "url": "rtsp://u:p@192.0.2.1/s", "enabled": False})
        self.assertEqual((code, cam["url"]), (201, "rtsp://u:p@192.0.2.1/s"))
        code, cam = self.call("PUT", "/api/cameras/" + cam["id"], self.upd_key, {"name": "Gate 2"})
        self.assertEqual((code, cam["folder"]), (200, "Gate_2"))
        self.assertEqual(self.call("DELETE", "/api/cameras/" + cam["id"], self.upd_key)[0], 200)
        self.assertEqual(self.call("GET", "/api/cameras", self.upd_key)[1], [])


class RevokeKeyTests(ApiTests):
    def test_02_update_permissions(self):
        pass

    def test_03_key_permissions(self):
        pass

    def test_06_revoke_old_key(self):
        auth = server.APP["auth"]
        old, _ = auth.new_portal_key("old portal key")
        new, _ = auth.new_portal_key("new portal key")
        self.assertEqual(self.call("GET", "/api/info", old)[0], 200)
        self.assertEqual(self.call("POST", "/api/keys/revoke", new, {"key": new})[0], 400)     # not itself
        self.assertEqual(self.call("POST", "/api/keys/revoke", new, {"key": "sprk_nope"})[0], 404)
        self.assertEqual(self.call("POST", "/api/keys/revoke", new, {"key": old})[0], 200)
        self.assertEqual(self.call("GET", "/api/info", old)[0], 401)
        self.assertEqual(self.call("GET", "/api/info", new)[0], 200)
        self.assertEqual(self.call("POST", "/api/keys/revoke", new, {"key": old})[0], 404)


class PortalSignInTests(ApiTests):
    def test_02_update_permissions(self):
        pass

    def test_03_key_permissions(self):
        pass

    def raw_get(self, path, cookie=None):
        import http.client
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request("GET", path, headers={"Cookie": cookie} if cookie else {})
        r = c.getresponse()
        r.read()
        c.close()
        return r.status, r.getheader("Location"), r.getheader("Set-Cookie")

    def test_07_sso_and_password(self):
        auth = server.APP["auth"]
        key, entry = auth.new_portal_key("portal")
        self.assertEqual(self.call("POST", "/api/sso", key, {"user": "hafiz"})[0], 403)
        self.call("PUT", "/api/keys/" + entry["id"], self.local, {"allow_signin": True})
        code, out = self.call("POST", "/api/sso", key, {"user": "hafiz"})
        self.assertEqual(code, 200)
        status, loc, cookie = self.raw_get(out["path"])
        self.assertEqual((status, loc), (302, "/"))
        self.assertIn("HttpOnly", cookie)
        self.assertEqual(self.raw_get(out["path"])[0], 403)           # one time only
        session = cookie.split(";")[0].split("=", 1)[1]
        code, me = self.call("GET", "/api/me", session)
        self.assertEqual((code, me["user"]["username"], me["user"]["via_portal"]), (200, "hafiz (portal)", True))
        self.assertEqual(self.call("GET", "/api/users", session)[0], 200)
        self.assertEqual(self.call("PUT", "/api/me/password", session, {"password": "Whatever-123"})[0], 400)
        # the portal sets the admin password: no forced change
        code, _ = self.call("PUT", "/api/users/admin/password", key, {"password": "Portal-set-123"})
        self.assertEqual(code, 200)
        self.assertFalse(server.APP["store"].user("admin").get("must_change_password"))
        # taking the permission away ends portal sessions
        self.call("PUT", "/api/keys/" + entry["id"], self.local, {"allow_signin": False})
        self.assertEqual(self.call("GET", "/api/me", session)[0], 401)
        self.assertEqual(self.call("PUT", "/api/users/admin/password", key, {"password": "Portal-set-456"})[0], 403)
        self.assertEqual(self.call("POST", "/api/sso", self.local, {})[0], 403)   # portal keys only


class OnlyAdminTests(unittest.TestCase):
    def test_other_accounts_removed(self):
        from sprec.auth import hash_password
        data = tempfile.mkdtemp()
        try:
            store = Store(data)
            store.load()
            for name in ("admin", "tech", "guard"):
                u = {"username": name}
                u.update(hash_password("Pass-word-1"))
                store.users.append(u)
            store.data["sessions"] = [{"h": "a", "user": "tech", "exp": 9e9}, {"h": "b", "user": "admin", "exp": 9e9}]
            store.save()
            msgs = []
            Auth(store).only_admin(msgs.append)
            self.assertEqual([u["username"] for u in store.users], ["admin"])
            self.assertEqual([s["user"] for s in store.data["sessions"]], ["admin"])
            self.assertIn("tech, guard", msgs[0])
            # no admin before: one is created
            store.data["users"] = [dict(username="tech", **hash_password("Pass-word-1"))]
            Auth(store).only_admin(msgs.append)
            self.assertEqual([u["username"] for u in store.users], ["admin"])
            self.assertTrue(store.users[0]["must_change_password"])
        finally:
            shutil.rmtree(data, ignore_errors=True)


class RevokeOthersTests(ApiTests):
    def test_02_update_permissions(self):
        pass

    def test_03_key_permissions(self):
        pass

    def test_08_only_one_key(self):
        auth = server.APP["auth"]
        a, _ = auth.new_portal_key("a")
        b, _ = auth.new_portal_key("b", allow_signin=True)
        code, k = self.call("POST", "/api/keys", self.local, {"name": "new", "allow_signin": True, "replace_others": True})
        self.assertEqual(code, 201)
        names = [x["name"] for x in self.call("GET", "/api/keys", self.local)[1]]
        self.assertEqual(names, ["new"])
        self.assertEqual(self.call("GET", "/api/info", b)[0], 401)
        # revoke-others from the portal key itself
        c, _ = auth.new_portal_key("c")
        d, _ = auth.new_portal_key("d")
        self.assertEqual(self.call("POST", "/api/keys/revoke-others", c)[0], 403)      # no portal sign-in
        code, out = self.call("POST", "/api/keys/revoke-others", k["key"])
        self.assertEqual((code, out["revoked"]), (200, 2))
        self.assertEqual([x["name"] for x in self.call("GET", "/api/keys", self.local)[1]], ["new"])


class PairingTests(ApiTests):
    def test_02_update_permissions(self):
        pass

    def test_03_key_permissions(self):
        pass

    def public(self, method, path, body=None):
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path), method=method,
                                     data=json.dumps(body or {}).encode() if method == "POST" else None)
        req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def test_09_pairing(self):
        self.assertFalse(self.public("GET", "/api/site")[1]["pairing_open"])
        self.assertEqual(self.public("POST", "/api/pairing", {"portal": "p"})[0], 403)      # closed
        self.assertEqual(self.call("POST", "/api/pairing/open", self.read_key, {"hours": 24})[0], 403)  # not for keys
        code, out = self.call("POST", "/api/pairing/open", self.local, {"hours": 24})
        self.assertTrue(out["pairing_open"])
        self.assertTrue(self.public("GET", "/api/site")[1]["pairing_open"])
        code, out = self.public("POST", "/api/pairing", {"portal": "portal.example"})
        self.assertEqual(code, 200)
        key = out["key"]
        info = self.call("GET", "/api/info", key)[1]
        self.assertTrue(info["can_cameras"] and info["can_signin"] and info["can_update"] and info["can_manage"])
        self.assertEqual(self.call("GET", "/api/info", self.read_key)[0], 401)            # other keys revoked
        self.assertEqual(self.public("POST", "/api/pairing", {"portal": "attacker"})[0], 403)  # once only
        self.assertFalse(self.public("GET", "/api/site")[1]["pairing_open"])
        # expired window
        server.APP["store"].settings["pairing_until"] = int(time.time()) - 1
        self.assertEqual(self.public("POST", "/api/pairing", {})[0], 403)


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class PortalBuildIdTests(unittest.TestCase):
    def test_same_build_id_and_package(self):
        js = ("const p = require(process.argv[1]).get();"
              "process.stdout.write(JSON.stringify({build: p.build, version: p.version, tgz: p.tgz.toString('base64')}))")
        out = subprocess.run(["node", "-e", js, os.path.join(os.path.dirname(ROOT), "server", "recorder-package.js")],
                             stdout=subprocess.PIPE, check=True, timeout=60).stdout
        p = json.loads(out)
        from sprec import __version__
        self.assertEqual((p["build"], p["version"]), (update.build_id(ROOT), __version__))
        import base64
        data = tempfile.mkdtemp()
        try:
            v, b = update.install(data, base64.b64decode(p["tgz"]), expected_build=p["build"])
            self.assertEqual((v, b), (__version__, p["build"]))
        finally:
            shutil.rmtree(data, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
