"""HTTP API and web front-end of the recorder.

Who can call what:
  - signed-in users (web UI cookie, or CLI bearer token): everything;
  - the local token (root-only file; CLI --local, OpenWrt LuCI): everything;
  - portal access keys (sprk_...): read-only - site info, status and
    recordings (list and play). Never camera URLs, settings or accounts.
    Keys may also be allowed to manage recordings (delete, per-camera file
    limit, site name), to manage cameras (with their RTSP addresses) and to
    install software updates.
"""

import copy
import json
import mimetypes
import os
import re
import secrets
import ssl
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, storage, system, update
from .auth import USERNAME_RE, Auth, password_problem, sha256
from .store import Store
from .worker import SEGMENT_SECONDS, Recorder

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
COOKIE = "sprec_sid"
MAX_BODY = 64 * 1024
URL_RE = re.compile(r"^rtsps?://\S+$", re.I)
def log(message):
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    print("%s %s" % (stamp, message), flush=True)


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


ROUTES = []


def route(method, pattern, who=("user", "local")):
    regex = re.compile("^" + re.sub(r"<(\w+)>", r"(?P<\1>[^/]+)", pattern) + "$")

    def deco(fn):
        ROUTES.append((method, regex, who, fn))
        return fn
    return deco


# Routes open to an account that must still change its password.
PENDING_OK = {"api_me", "api_me_password", "api_logout", "api_touch"}

APP = {}   # store, auth, recorder, tls (set in main)


def public_camera(cam, recorder, with_url):
    out = {"id": cam["id"], "name": cam["name"], "folder": cam.get("folder") or cam["id"],
           "enabled": cam.get("enabled", True), "status": recorder.camera_status(cam)}
    if with_url:
        out["url"] = cam["url"]
        out["transport"] = cam.get("transport", "tcp")
    return out


def all_cameras(store, root):
    """Configured cameras plus folders of removed cameras that still hold
    recordings. Recordings are addressed by `folder`."""
    cams = [{"id": c["id"], "name": c["name"], "folder": c.get("folder") or c["id"], "removed": False}
            for c in store.cameras]
    known = {c["folder"].lower() for c in cams}
    if root:
        for d in storage.camera_dirs(root):
            if d.lower() not in known and storage.newest_file(root, d):
                cams.append({"id": None, "name": "%s (removed)" % d, "folder": d, "removed": True})
    return cams


class Handler(BaseHTTPRequestHandler):
    server_version = "GundilRecorder/" + __version__
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep the journal for recording events
        pass

    # -- plumbing --------------------------------------------------------------
    def _headers(self, status, ctype, length, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                         "media-src 'self' blob:; frame-ancestors 'none'")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def send_json(self, status, body, extra=None):
        data = json.dumps(body).encode()
        self._headers(status, "application/json", len(data), extra)
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise HttpError(413, "Request too large")
        self.body_read = True
        raw = self.rfile.read(n) if n else b"{}"
        try:
            value = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            raise HttpError(400, "Invalid JSON")
        if not isinstance(value, dict):
            raise HttpError(400, "Invalid JSON")
        return value

    def token(self):
        h = self.headers.get("Authorization") or ""
        if h.startswith("Bearer "):
            return h[7:].strip(), "bearer"
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE:
                return v, "cookie"
        return None, None

    def client_ip(self):
        return self.client_address[0]

    def cookie(self, token, max_age):
        secure = "; Secure" if APP.get("tls") else ""
        return "%s=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=%d%s" % (COOKIE, token, max_age, secure)

    # -- dispatch ----------------------------------------------------------------
    def do_GET(self):
        self.dispatch("GET")

    def do_HEAD(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def raw_body(self, limit):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise HttpError(413, "Request too large")
        self.body_read = True
        return self.rfile.read(n) if n else b""

    def skip_body(self):
        """After an error, an unread request body would be taken for the next
        request on this connection: read it, or close if it is large."""
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if getattr(self, "body_read", False) or n == 0:
            return None
        if 0 < n <= MAX_BODY:
            self.rfile.read(n)
            return None
        self.close_connection = True
        return {"Connection": "close"}

    def dispatch(self, method):
        self.body_read = False
        url = urllib.parse.urlsplit(self.path)
        self.query = urllib.parse.parse_qs(url.query)
        try:
            if url.path == "/sso" and method == "GET":
                return self.sso()
            if not url.path.startswith("/api/"):
                if method != "GET":
                    raise HttpError(405, "Method not allowed")
                return self.static(url.path)
            token, via = self.token()
            # Cookie-authenticated changes need a header a cross-site page
            # cannot send without a CORS preflight (which is never granted).
            if method != "GET" and via == "cookie" and self.headers.get("X-Requested-With") != "sprec":
                raise HttpError(403, "Forbidden")
            for m, regex, who, fn in ROUTES:
                if m != method:
                    continue
                match = regex.match(url.path)
                if not match:
                    continue
                ctx = {"token": token, "via": via, "kind": None, "user": None, "key": None}
                if who != "public":
                    ident = APP["auth"].identify(token)
                    if not ident:
                        raise HttpError(401, "Please sign in")
                    kind, obj = ident
                    if kind not in who:
                        raise HttpError(403, "Not allowed with this kind of access")
                    ctx["kind"] = kind
                    ctx["user" if kind == "user" else "key"] = obj
                    if kind == "user" and obj.get("must_change_password") and fn.__name__ not in PENDING_OK:
                        raise HttpError(403, "Password change required")
                params = {k: urllib.parse.unquote(v) for k, v in match.groupdict().items()}
                return fn(self, ctx, **params)
            raise HttpError(404, "Not found")
        except HttpError as e:
            self.send_json(e.status, {"error": str(e)}, self.skip_body())
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # pragma: no cover - last resort
            log("http: %s %s failed: %r" % (method, url.path, e))
            try:
                self.send_json(500, {"error": "Internal error"})
            except OSError:
                pass

    def sso(self):
        """One-time link from the portal (/sso?t=...): sign in, then open the
        web interface."""
        token = APP["auth"].use_sso((self.query.get("t") or [""])[0])
        if not token:
            data = ("<!doctype html><meta charset=utf-8><title>Gundil Recorder</title>"
                    "<p style='font-family:sans-serif'>This sign-in link has expired or was already used. "
                    "Open the recorder again from the portal, or <a href='/'>sign in</a>.</p>").encode()
            self._headers(403, "text/html; charset=utf-8", len(data))
            self.wfile.write(data)
            return
        self.send_response(302)
        self.send_header("Location", "/")
        self.send_header("Set-Cookie", self.cookie(token, int(float(APP["store"].settings.get("session_hours") or 12) * 3600)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        full = os.path.normpath(os.path.join(WEB_DIR, path.lstrip("/")))
        if not full.startswith(WEB_DIR + os.sep) or not os.path.isfile(full):
            raise HttpError(404, "Not found")
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        with open(full, "rb") as fh:
            data = fh.read()
        self._headers(200, ctype, len(data))
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_file(self, path, download_name=None):
        size = os.path.getsize(path)
        start, end, status = 0, size - 1, 200
        rng = self.headers.get("Range") or ""
        m = re.match(r"bytes=(\d*)-(\d*)$", rng)
        if m and size:
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            elif m.group(2):
                start = max(0, size - int(m.group(2)))
            end = min(end, size - 1)
            if start > end:
                self._headers(416, "text/plain", 0, {"Content-Range": "bytes */%d" % size})
                return
            status = 206
        extra = {"Accept-Ranges": "bytes"}
        if status == 206:
            extra["Content-Range"] = "bytes %d-%d/%d" % (start, end, size)
        if download_name:
            # ASCII fallback plus the exact (UTF-8) name for browsers.
            ascii_name = re.sub(r'[^A-Za-z0-9._ -]', "_", download_name)
            extra["Content-Disposition"] = "attachment; filename=\"%s\"; filename*=UTF-8''%s" % (
                ascii_name, urllib.parse.quote(download_name, safe=""))
        length = end - start + 1 if size else 0
        self._headers(status, "video/mp4", length, extra)
        if self.command == "HEAD":
            return
        with open(path, "rb") as fh:
            fh.seek(start)
            left = length
            while left > 0:
                chunk = fh.read(min(256 * 1024, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)


def need(cond, message, status=400):
    if not cond:
        raise HttpError(status, message)


NOT_MANAGE = ("This portal access key may not manage recordings. Create a key with "
              "\"Allow managing recordings\" on the recorder (Portal access).")


def can_manage(ctx):
    """Signed-in users and the local token: yes. Portal keys: only with the
    "manage recordings" permission (delete recordings, per-camera file limit)."""
    return ctx["kind"] != "portal" or bool(ctx["key"].get("allow_delete"))


NOT_UPDATE = ("This portal access key may not install software updates. On the recorder, open "
              "Portal access and tick \"Can update software\" for this key.")


NOT_CAMERAS = ("This portal access key may not manage cameras. On the recorder, open Portal access "
               "and tick \"Can manage cameras\" for this key.")


def can_cameras(ctx):
    """Portal keys with "manage cameras" may list cameras with their RTSP
    addresses (which hold the camera passwords) and add, edit or remove them."""
    return ctx["kind"] != "portal" or bool(ctx["key"].get("allow_cameras"))


NOT_SIGNIN = ("This portal access key may not sign in to the recorder. On the recorder, open Portal access "
              "and tick \"Can sign in from the portal\" for this key.")


def can_signin(ctx):
    """Portal keys with "portal sign-in" may open the web interface for a
    portal admin and set account passwords: full control of the recorder."""
    return ctx["kind"] != "portal" or bool(ctx["key"].get("allow_signin"))


def can_update(ctx):
    return ctx["kind"] != "portal" or bool(ctx["key"].get("allow_update"))


def software(ctx):
    """Version, build and the last portal update, for /api/info and /api/status."""
    return {"version": __version__, "build": APP.get("build"), "system": system.info(),
            "self_update": bool(APP.get("self_update")), "can_update": can_update(ctx),
            "can_cameras": can_cameras(ctx), "can_signin": can_signin(ctx),
            "update": update.overlay_status(APP["store"].data_dir)}


def who_label(ctx):
    if ctx["kind"] == "user":
        return ctx["user"]["username"]
    if ctx["kind"] == "portal":
        return "portal key %s" % ctx["key"]["name"]
    return "local admin"


# ---------------------------------------------------------------- auth routes
@route("POST", "/api/login", "public")
def api_login(h, ctx):
    body = h.body()
    token, err = APP["auth"].login(body.get("username"), body.get("password"), h.client_ip(),
                                   cli=body.get("client") == "cli")
    if err:
        log("sign-in failed for %r from %s" % (str(body.get("username"))[:40], h.client_ip()))
        raise HttpError(429 if "Too many" in err else 401, err)
    user = APP["store"].user(body.get("username"))
    log("%s signed in (%s)" % (user["username"], "CLI" if body.get("client") == "cli" else "web"))
    out = {"user": {"username": user["username"], "must_change_password": bool(user.get("must_change_password"))}}
    if body.get("client") == "cli":
        # The CLI keeps the token in a file only its user can read.
        out["token"] = token
        return h.send_json(200, out)
    hours = float(APP["store"].settings.get("session_hours") or 12)
    h.send_json(200, out, {"Set-Cookie": h.cookie(token, int(hours * 3600))})


@route("POST", "/api/logout", "public")
def api_logout(h, ctx):
    if ctx["token"]:
        APP["auth"].logout(ctx["token"])
    h.send_json(200, {"ok": True}, {"Set-Cookie": h.cookie("", 0)})


@route("GET", "/api/site", "public")
def api_site(h, ctx):
    """Shown on the sign-in page, before anyone signs in: the site name. The
    portal also reads it to see that a recorder answers and can be paired."""
    h.send_json(200, {"site_name": APP["store"].settings["site_name"], "recorder": "Gundil Recorder",
                      "version": __version__, "pairing_open": pairing_open()})


# ---------------------------------------------------------------- pairing
# A recorder installed with the Windows setup has no SSH: the portal pairs
# with it by its address. The setup opens pairing for a while; the first
# portal to pair gets a portal access key with every permission (every
# other key is revoked) and pairing closes. Running the setup again (or
# `gundilnvr-recorder --local pairing open`) opens it again.
PAIR_LOCK = threading.Lock()


def pairing_open():
    return float(APP["store"].settings.get("pairing_until") or 0) > time.time()


@route("POST", "/api/pairing/open")
def api_pairing_open(h, ctx):
    hours = h.body().get("hours", 24)
    need(isinstance(hours, (int, float)) and not isinstance(hours, bool) and 0 <= hours <= 168,
         "hours must be 0 (close) to 168")
    store = APP["store"]
    with store.lock:
        store.settings["pairing_until"] = int(time.time() + hours * 3600) if hours else 0
        store.save()
    log("%s %s" % (who_label(ctx), "opened pairing with a Gundil portal for %g hour(s)" % hours if hours else "closed pairing"))
    h.send_json(200, {"pairing_open": pairing_open(), "until": store.settings["pairing_until"]})


@route("POST", "/api/pairing", "public")
def api_pairing(h, ctx):
    """A portal pairs with this recorder (only while pairing is open, once)."""
    body = h.body()
    with PAIR_LOCK:
        need(pairing_open(), "Pairing is closed. Run the Gundil Recorder setup on this PC again to open it.", 403)
        store = APP["store"]
        key, entry = APP["auth"].new_portal_key("Gundil portal", True, True, True, True)
        others = revoke_other_keys(entry, {"kind": "local"})
        with store.lock:
            store.settings["pairing_until"] = 0
            store.save()
    who = re.sub(r"[^A-Za-z0-9._@ :/-]", "", str(body.get("portal") or ""))[:80] or "a Gundil portal"
    log("paired with %s from %s (portal access key ...%s; %d other key(s) revoked); pairing closed"
        % (who, h.client_ip(), entry["hint"], others))
    h.send_json(200, {"key": key, "site_name": store.settings["site_name"], "version": __version__})


@route("GET", "/api/me")
def api_me(h, ctx):
    user = ctx["user"]
    h.send_json(200, {
        "kind": ctx["kind"],
        "user": {"username": user["username"], "must_change_password": bool(user.get("must_change_password")),
                 "via_portal": bool(user.get("portal"))}
        if user else {"username": "local admin", "must_change_password": False},
        "site_name": APP["store"].settings["site_name"],
        "version": __version__,
        "idle_minutes": APP["store"].settings.get("idle_minutes") or 0,
    })


@route("POST", "/api/touch", ("user", "local"))
def api_touch(h, ctx):
    """The web page reports mouse/keyboard/touch input here, about once a
    minute while someone is using it. Background polling does not count."""
    if ctx["kind"] == "user":
        APP["auth"].touch(ctx["token"])
    h.send_json(200, {"ok": True, "idle_minutes": APP["store"].settings.get("idle_minutes") or 0})


@route("PUT", "/api/me/password", ("user",))
def api_me_password(h, ctx):
    body = h.body()
    user = ctx["user"]
    need(not user.get("portal"), "You are signed in through the Gundil portal; you have no password here. "
         "Change account passwords on the Users page.")
    auth = APP["auth"]
    if not user.get("must_change_password"):
        if auth.throttled(h.client_ip()):
            raise HttpError(429, "Too many failed attempts. Try again in a few minutes.")
        from .auth import verify_password
        if not verify_password(str(body.get("current") or ""), user):
            auth.record_failure(h.client_ip())
            raise HttpError(400, "Current password is wrong")
    problem = password_problem(body.get("password"), user["username"])
    need(not problem, problem)
    with APP["store"].lock:
        auth.set_password(user, body["password"])
        APP["store"].save()
    auth.drop_sessions(user["username"], keep_token=ctx["token"])
    if user["username"] == "admin":
        # The first-run password is no longer valid: remove its file.
        try:
            os.remove(os.path.join(APP["store"].data_dir, "initial-admin-password"))
        except OSError:
            pass
    log("%s changed their password" % user["username"])
    h.send_json(200, {"user": {"username": user["username"], "must_change_password": False}})


# ---------------------------------------------------------------- status
@route("GET", "/api/info", ("user", "local", "portal"))
def api_info(h, ctx):
    store, rec = APP["store"], APP["recorder"]
    root, _ = rec.root()
    can_delete = can_manage(ctx)
    out = {"site_name": store.settings["site_name"],
           "segment_seconds": SEGMENT_SECONDS, "cameras": all_cameras(store, root),
           "can_delete": can_delete, "can_manage": can_delete}
    out.update(software(ctx))
    h.send_json(200, out)


@route("GET", "/api/status", ("user", "local", "portal"))
def api_status(h, ctx):
    store, rec = APP["store"], APP["recorder"]
    root, err = rec.root()
    with_url = ctx["kind"] != "portal"
    out = software(ctx)
    out.update({
        "site_name": store.settings["site_name"],
        "time": storage.now_local(),
        "ffmpeg": rec.ffmpeg,
        "ffmpeg_version": rec.ffmpeg_major,
        "recordings_dir": root if with_url else None,
        "storage_error": err,
        "disk": storage.disk_usage(root) if root else None,
        "min_free_percent": store.settings["min_free_percent"],
        "max_files_per_camera": store.settings.get("max_files_per_camera") or 0,
        "last_cleanup": rec.last_cleanup,
        "move": rec.move if with_url else {"state": rec.move.get("state")},
        "cameras": [public_camera(c, rec, with_url) for c in store.cameras],
    })
    h.send_json(200, out)


# ---------------------------------------------------------------- cameras
def camera_fields(body, cam=None):
    name = str(body.get("name", cam["name"] if cam else "")).strip()
    url = str(body.get("url", cam["url"] if cam else "")).strip()
    transport = body.get("transport", (cam or {}).get("transport") or APP["store"].settings["rtsp_transport"])
    enabled = bool(body.get("enabled", cam.get("enabled", True) if cam else True))
    need(1 <= len(name) <= 60, "Name must be 1-60 characters")
    need(URL_RE.match(url) and len(url) <= 500, "Address must be an rtsp:// URL")
    need(transport in ("tcp", "udp"), "Transport must be tcp or udp")
    # The name is also the recordings folder and file name: one per camera.
    folder = storage.folder_name(name)
    other = next((c for c in APP["store"].cameras
                  if (c.get("folder") or "").lower() == folder.lower() and (not cam or c["id"] != cam["id"])), None)
    need(not other, "Camera \"%s\" already uses this name (recordings folder \"%s\"); choose another"
         % (other["name"], other.get("folder")) if other else "", 409)
    return {"name": name, "url": url, "transport": transport, "enabled": enabled, "folder": folder}


@route("GET", "/api/cameras", ("user", "local", "portal"))
def api_cameras(h, ctx):
    need(can_cameras(ctx), NOT_CAMERAS, 403)
    h.send_json(200, [public_camera(c, APP["recorder"], True) for c in APP["store"].cameras])


@route("POST", "/api/cameras", ("user", "local", "portal"))
def api_camera_add(h, ctx):
    need(can_cameras(ctx), NOT_CAMERAS, 403)
    fields = camera_fields(h.body())
    cam = {"id": secrets.token_hex(4)}
    cam.update(fields)
    with APP["store"].lock:
        APP["store"].cameras.append(cam)
        APP["store"].save()
    APP["recorder"].sync()
    log("%s added camera %s" % (who_label(ctx), cam["name"]))
    h.send_json(201, public_camera(cam, APP["recorder"], True))


@route("PUT", "/api/cameras/<cam_id>", ("user", "local", "portal"))
def api_camera_edit(h, ctx, cam_id):
    need(can_cameras(ctx), NOT_CAMERAS, 403)
    store = APP["store"]
    cam = store.camera(cam_id)
    need(cam, "Camera not found", 404)
    fields = camera_fields(h.body(), cam)
    rec = APP["recorder"]
    old_folder = cam.get("folder") or cam["id"]
    renamed = fields["folder"] != old_folder
    if renamed:
        # Stop recording, rename the folder, record into it again, then
        # rename its files in the background.
        rec.stop_camera(cam["id"])
        root, _ = rec.root()
        if root:
            try:
                storage.rename_folder(root, old_folder, fields["folder"])
            except OSError as e:
                log("storage: could not rename folder %s: %s" % (old_folder, e))
    with store.lock:
        cam.update(fields)
        store.save()
    rec.sync()
    if renamed:
        root, _ = rec.root()
        if root:
            threading.Thread(target=storage.rename_files, daemon=True,
                             args=(root, fields["folder"], fields["folder"], log),
                             kwargs={"old_folder": old_folder}).start()
        log("%s renamed camera folder \"%s\" to \"%s\"" % (who_label(ctx), old_folder, fields["folder"]))
    log("%s edited camera %s" % (who_label(ctx), cam["name"]))
    h.send_json(200, public_camera(cam, APP["recorder"], True))


@route("DELETE", "/api/cameras/<cam_id>", ("user", "local", "portal"))
def api_camera_delete(h, ctx, cam_id):
    need(can_cameras(ctx), NOT_CAMERAS, 403)
    store = APP["store"]
    cam = store.camera(cam_id)
    need(cam, "Camera not found", 404)
    with store.lock:
        store.data["cameras"] = [c for c in store.cameras if c["id"] != cam_id]
        store.save()
    APP["recorder"].sync()
    wipe = (h.query.get("delete_recordings") or ["0"])[0] == "1"
    if wipe:
        root, _ = APP["recorder"].root()
        storage.remove_camera_files(root, cam.get("folder") or cam_id)
    log("%s removed camera %s%s" % (who_label(ctx), cam["name"], " and its recordings" if wipe else ""))
    h.send_json(200, {"ok": True})


# ---------------------------------------------------------------- settings
@route("GET", "/api/settings")
def api_settings(h, ctx):
    h.send_json(200, APP["store"].settings)


@route("PUT", "/api/settings")
def api_settings_put(h, ctx):
    body = h.body()
    store = APP["store"]
    s = dict(store.settings)
    if "site_name" in body:
        s["site_name"] = str(body["site_name"]).strip()[:60]
        need(s["site_name"], "Site name is required")
    if "recordings_dir" in body:
        d = str(body["recordings_dir"] or "").strip()
        need(d == "" or os.path.isabs(d), "Recordings folder must be an absolute path")
        if d:
            need(os.path.isdir(d), "Folder %s does not exist, or the recorder's account cannot open it "
                 "(check the permissions of each folder above it)" % d)
            need(os.access(d, os.W_OK), "Folder %s is not writable by the recorder" % d)
        s["recordings_dir"] = d
    if "idle_minutes" in body:
        v = body["idle_minutes"]
        need(isinstance(v, int) and not isinstance(v, bool) and (v == 0 or 5 <= v <= 1440),
             "Sign out after inactivity: 0 (off) or 5-1440 minutes")
        s["idle_minutes"] = v
    for key, lo, hi in (("min_free_percent", 0, 90),
                         ("max_files_per_camera", 0, 10000000), ("session_hours", 1, 720)):
        if key in body:
            v = body[key]
            need(isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi,
                 "%s must be %s-%s" % (key, lo, hi))
            s[key] = int(v) if key != "min_free_percent" else round(float(v), 1)
    if "rtsp_transport" in body:
        need(body["rtsp_transport"] in ("tcp", "udp"), "Transport must be tcp or udp")
        s["rtsp_transport"] = body["rtsp_transport"]
    rec = APP["recorder"]
    old_root = rec.root()[0]
    move = False
    if s["recordings_dir"] != store.settings.get("recordings_dir"):
        need(not rec.moving(), "Recordings are still being moved to the current folder; "
             "change the folder again when that has finished", 409)
        move = body.get("move_recordings") is True
    if move and not old_root:
        # No usable folder yet (first setup, e.g. OpenWrt without a disk), or
        # its disk is gone: nothing can be moved, so just use the new folder.
        move = False
    if move:
        new_root = s["recordings_dir"] or rec.default_root()
        os.makedirs(new_root, exist_ok=True)
        a, b = os.path.realpath(old_root), os.path.realpath(new_root)
        need(a != b, "That is the same folder")
        need(not b.startswith(a + os.sep) and not a.startswith(b + os.sep),
             "The new folder cannot be inside the current one (or the other way round)")
        count, size = storage.recordings_size(old_root)
        if count and not storage.same_disk(old_root, new_root):
            du = storage.disk_usage(new_root)
            keep = du["total"] * float(s["min_free_percent"]) / 100.0
            need(du["free"] - size >= keep,
                 "Not enough space in %s to move the recordings: they need %.1f GB, it has %.1f GB free "
                 "and %.1f GB must stay free (Keep this much disk free). Free up space, lower that "
                 "setting, or change the folder without moving." % (new_root, size / 1e9, du["free"] / 1e9, keep / 1e9))
    with store.lock:
        changed = [k for k in s if s[k] != store.settings.get(k)]
        store.settings.update(s)
        store.save()
    if "recordings_dir" in changed:
        # Running ffmpeg processes still write to the old folder: restart them.
        rec.restart_all()
        if move:
            log("recordings folder is now %s; moving the recordings from %s" % (rec.root()[0], old_root))
            rec.start_move(old_root, rec.root()[0])
        elif old_root:
            log("recordings folder is now %s; files already in %s stay there" % (rec.root()[0], old_root))
        else:
            log("recordings folder is now %s" % rec.root()[0])
    if changed:
        log("%s changed settings: %s" % (who_label(ctx), ", ".join(changed)))
        threading.Thread(target=APP["recorder"].cleanup_now, daemon=True).start()
    h.send_json(200, store.settings)


@route("PUT", "/api/storage/limits", ("user", "local", "portal"))
def api_storage_limits(h, ctx):
    """Only the maximum number of files per camera; open to portal keys that
    may manage recordings (the portal shows and changes it)."""
    need(can_manage(ctx), NOT_MANAGE, 403)
    v = h.body().get("max_files_per_camera")
    need(isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 10000000,
         "Maximum files per camera must be a whole number, 0 (no limit) or more")
    store = APP["store"]
    with store.lock:
        old = store.settings.get("max_files_per_camera") or 0
        store.settings["max_files_per_camera"] = v
        store.save()
    if v != old:
        log("%s changed the maximum files per camera from %s to %s" % (who_label(ctx), old or "no limit", v or "no limit"))
        threading.Thread(target=APP["recorder"].cleanup_now, daemon=True).start()
    h.send_json(200, {"max_files_per_camera": v})


@route("PUT", "/api/site-name", ("user", "local", "portal"))
def api_site_name(h, ctx):
    """Only the site name; open to portal keys that may manage recordings
    (the portal shows and changes it)."""
    need(can_manage(ctx), NOT_MANAGE, 403)
    v = h.body().get("site_name")
    need(isinstance(v, str), "Site name is required")
    v = re.sub(r"[\x00-\x1f\x7f]", " ", v).strip()[:60]
    need(v, "Site name is required")
    store = APP["store"]
    with store.lock:
        old = store.settings["site_name"]
        store.settings["site_name"] = v
        store.save()
    if v != old:
        log("%s changed the site name from %s to %s" % (who_label(ctx), old, v))
    h.send_json(200, {"site_name": v})


@route("POST", "/api/storage/cleanup")
def api_cleanup(h, ctx):
    deleted = APP["recorder"].cleanup_now()
    h.send_json(200, {"deleted": deleted})


# ---------------------------------------------------------------- recordings
def rec_root():
    root, err = APP["recorder"].root()
    need(root, err or "No recordings folder", 503)
    return root


def rec_folder(folder):
    """A camera's recordings folder from the URL (by folder name)."""
    need(storage.valid_folder(folder), "Camera not found", 404)
    return folder


@route("GET", "/api/recordings/<folder>/days", ("user", "local", "portal"))
def api_days(h, ctx, folder):
    h.send_json(200, storage.list_days(rec_root(), rec_folder(folder)))


@route("GET", "/api/recordings/<folder>", ("user", "local", "portal"))
def api_files(h, ctx, folder):
    rec_folder(folder)
    date = (h.query.get("date") or [""])[0]
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", date), "date must be YYYY-MM-DD")
    files = storage.list_files(rec_root(), folder, date, SEGMENT_SECONDS,
                               APP["recorder"].recording_file(folder))
    h.send_json(200, files)


@route("GET", "/api/recordings/<folder>/<name>", ("user", "local", "portal"))
def api_file(h, ctx, folder, name):
    path = storage.file_path(rec_root(), rec_folder(folder), name)
    need(path, "Recording not found", 404)
    download = (h.query.get("download") or ["0"])[0] == "1"
    h.send_file(path, name if download else None)


@route("DELETE", "/api/recordings", ("user", "local", "portal"))
def api_delete_all(h, ctx):
    """Delete all recordings, or one camera's (?camera=<folder>). Portal keys
    need the "allow deleting recordings" permission."""
    need(can_manage(ctx), NOT_MANAGE, 403)
    root = rec_root()
    folder = (h.query.get("camera") or [""])[0]
    folders = None
    if folder:
        folders = [rec_folder(folder)]
    rec = APP["recorder"]
    count, size = storage.delete_recordings(root, folders, rec.busy_files(), log)
    log("%s deleted %d recording(s), %.1f MB, %s" % (who_label(ctx), count, size / 1e6,
                                                     "of camera folder %s" % folder if folder else "of all cameras"))
    h.send_json(200, {"deleted": count, "bytes": size})


@route("DELETE", "/api/recordings/<folder>/<name>")
def api_file_delete(h, ctx, folder, name):
    path = storage.file_path(rec_root(), rec_folder(folder), name)
    need(path, "Recording not found", 404)
    need(path not in APP["recorder"].busy_files(), "This file is still being recorded", 409)
    os.remove(path)
    log("%s deleted recording %s/%s" % (who_label(ctx), folder, name))
    h.send_json(200, {"ok": True})


# ---------------------------------------------------------------- users
@route("GET", "/api/users")
def api_users(h, ctx):
    h.send_json(200, [{"username": u["username"], "must_change_password": bool(u.get("must_change_password"))}
                      for u in APP["store"].users])


@route("PUT", "/api/users/<username>/password", ("user", "local", "portal"))
def api_user_password(h, ctx, username):
    """The admin account's password (the only account)."""
    need(can_signin(ctx), NOT_SIGNIN, 403)
    store = APP["store"]
    user = store.user(username) if username == "admin" else None
    need(user, "User not found", 404)
    body = h.body()
    problem = password_problem(body.get("password"), user["username"])
    need(not problem, problem)
    with store.lock:
        APP["auth"].set_password(user, body["password"])
        if ctx["kind"] == "portal":
            # Chosen by a portal admin for this recorder: no forced change.
            user.pop("must_change_password", None)
        elif not (ctx["kind"] == "user" and ctx["user"]["username"] == user["username"]):
            user["must_change_password"] = True
        store.save()
    if ctx["kind"] == "portal" and user["username"] == "admin":
        try:
            os.remove(os.path.join(store.data_dir, "initial-admin-password"))
        except OSError:
            pass
    APP["auth"].drop_sessions(user["username"], keep_token=ctx["token"])
    log("%s set the password of %s" % (who_label(ctx), user["username"]))
    h.send_json(200, {"ok": True})


# ---------------------------------------------------------------- portal keys
@route("GET", "/api/keys")
def api_keys(h, ctx):
    h.send_json(200, [{k: v for k, v in key.items() if k != "h"} for key in APP["store"].data["portal_keys"]])


@route("POST", "/api/keys")
def api_key_add(h, ctx):
    body = h.body()
    name = str(body.get("name") or "").strip()[:60]
    need(name, "Name is required")
    allow_delete = body.get("allow_delete") is True
    allow_update = body.get("allow_update") is True
    allow_cameras = body.get("allow_cameras") is True
    allow_signin = body.get("allow_signin") is True
    key, entry = APP["auth"].new_portal_key(name, allow_delete, allow_update, allow_cameras, allow_signin)
    log("%s created portal access key %s%s" % (who_label(ctx), name, key_rights(entry)))
    if body.get("replace_others") is True:
        # Used by installations from the portal: the new key is the only one.
        n = revoke_other_keys(entry, ctx)
        if n:
            log("%s revoked %d other portal access key(s)" % (who_label(ctx), n))
    out = {k: v for k, v in entry.items() if k != "h"}
    out["key"] = key   # shown once; only its hash is stored
    h.send_json(201, out)


def key_rights(key):
    rights = [r for r, on in (("may manage recordings", key.get("allow_delete")),
                              ("may manage cameras", key.get("allow_cameras")),
                              ("may sign in from the portal", key.get("allow_signin")),
                              ("may install software updates", key.get("allow_update"))) if on]
    return " (%s)" % ", ".join(rights) if rights else " (read only)"


@route("PUT", "/api/keys/<key_id>")
def api_key_edit(h, ctx, key_id):
    """Change what an existing key may do."""
    store = APP["store"]
    key = next((k for k in store.data["portal_keys"] if k["id"] == key_id), None)
    need(key, "Key not found", 404)
    body = h.body()
    with store.lock:
        for field in ("allow_delete", "allow_update", "allow_cameras", "allow_signin"):
            if field in body:
                need(isinstance(body[field], bool), "%s must be true or false" % field)
                key[field] = body[field]
        store.save()
    log("%s changed portal access key %s%s" % (who_label(ctx), key["name"], key_rights(key)))
    h.send_json(200, {k: v for k, v in key.items() if k != "h"})


# ---------------------------------------------------------------- software update
UPDATE_LOCK = threading.Lock()


@route("PUT", "/api/update", ("user", "local", "portal"))
def api_update(h, ctx):
    """Install a new recorder program (.tar.gz of sprec/ and bin/, as the
    portal builds it) and restart. Header X-Sprec-Build: the build id the
    sender computed, checked after unpacking."""
    need(can_update(ctx), NOT_UPDATE, 403)
    need(APP.get("self_update"), "This recorder was not started by its service, so it cannot restart into "
         "a new version. Update it with deploy.sh.", 409)
    blob = h.raw_body(update.MAX_PACKAGE)
    need(blob, "The update package is missing")
    expected = (h.headers.get("X-Sprec-Build") or "").strip() or None
    need(expected is None or re.match(r"^[0-9a-f]{12}$", expected), "Invalid X-Sprec-Build")
    if expected and expected == APP.get("build"):
        return h.send_json(200, {"version": __version__, "build": expected, "restarting": False,
                                 "message": "Already up to date"})
    need(UPDATE_LOCK.acquire(blocking=False), "An update is already being installed", 409)
    try:
        data_dir = APP["store"].data_dir
        try:
            version, build = update.install(data_dir, blob, expected)
        except (update.UpdateError, OSError) as e:
            update.write_state(data_dir, state="failed", error=str(e), build=expected)
            log("%s: software update refused: %s" % (who_label(ctx), e))
            raise HttpError(400, str(e))
        log("%s installed software update %s (build %s, was %s build %s); restarting"
            % (who_label(ctx), version, build, __version__, APP.get("build")))
        h.send_json(202, {"version": version, "build": build, "restarting": True})
        try:
            h.wfile.flush()
        except OSError:
            pass
        # Answer first, then restart; the service manager starts it again.
        threading.Timer(1.0, APP["restart"]).start()
    finally:
        UPDATE_LOCK.release()


# ---------------------------------------------------------------- configuration backup
CONFIG_PARTS = ("settings", "cameras", "users", "portal_keys")


@route("GET", "/api/config-backup", ("user", "local", "portal"))
def api_config_backup(h, ctx):
    """This recorder's configuration for the portal's backup: settings,
    cameras, the admin account and portal keys (both hashed), without
    sign-in sessions. Recordings are not included. Full control needed."""
    need(can_signin(ctx), NOT_SIGNIN, 403)
    store = APP["store"]
    with store.lock:
        data = {k: copy.deepcopy(store.data.get(k)) for k in CONFIG_PARTS}
    log("%s downloaded the configuration backup" % who_label(ctx))
    h.send_json(200, {"format": "sprec-config", "version": __version__, "config": data})


@route("PUT", "/api/config-backup", ("user", "local", "portal"))
def api_config_restore(h, ctx):
    """Replaces settings, cameras, accounts and portal keys with a backup.
    Everyone signs in again. A recordings folder that does not exist here is
    not taken over."""
    need(can_signin(ctx), NOT_SIGNIN, 403)
    raw = h.raw_body(4 * 1024 * 1024)
    try:
        body = json.loads(raw.decode("utf-8"))
    except ValueError:
        raise HttpError(400, "Invalid JSON")
    cfg = body.get("config") if isinstance(body, dict) else None
    need(isinstance(cfg, dict) and body.get("format") == "sprec-config", "Not a recorder configuration backup")
    need(isinstance(cfg.get("settings"), dict) and all(isinstance(cfg.get(k), list) for k in CONFIG_PARTS[1:]),
         "The configuration backup is incomplete")
    need(all(isinstance(c, dict) and c.get("id") and c.get("name") and c.get("url") for c in cfg["cameras"]),
         "The configuration backup has an invalid camera")
    need(any(isinstance(u, dict) and u.get("username") == "admin" for u in cfg["users"]),
         "The configuration backup has no admin account")
    store = APP["store"]
    with store.lock:
        settings = dict(store.settings)
        new = dict(cfg["settings"])
        folder = (new.get("recordings_dir") or "").strip()
        if folder and not os.path.isdir(folder):
            new["recordings_dir"] = settings.get("recordings_dir", "")
        settings.update({k: v for k, v in new.items() if k in settings or k == "recordings_dir"})
        store.data["settings"] = settings
        store.data["cameras"] = cfg["cameras"]
        store.data["users"] = [u for u in cfg["users"] if isinstance(u, dict) and u.get("username") == "admin"]
        store.data["portal_keys"] = [k for k in cfg["portal_keys"] if isinstance(k, dict)]
        store.data["sessions"] = []
        store.save()
    rec = APP["recorder"]
    rec.restart_all()
    rec.sync()
    log("%s restored the configuration from a backup (%d camera(s))" % (who_label(ctx), len(cfg["cameras"])))
    h.send_json(200, {"ok": True, "cameras": len(cfg["cameras"])})


# ---------------------------------------------------------------- uninstall
@route("POST", "/api/uninstall", ("user", "local", "portal"))
def api_uninstall(h, ctx):
    """Remove the recorder from this machine (service and program). With
    delete_data, also its recordings, settings and accounts. Portal keys need
    full control (portal sign-in)."""
    from . import uninstall
    need(can_signin(ctx), NOT_SIGNIN, 403)
    body = h.body()
    delete_data = body.get("delete_data") is True
    store = APP["store"]
    why = uninstall.problem(store.data_dir)
    need(not why, why, 409)
    rec = APP["recorder"]
    root = rec.root()[0]
    folders = [c.get("folder") or c["id"] for c in store.cameras]
    log("%s: uninstalling the recorder%s" % (who_label(ctx), " and deleting its data" if delete_data else ""))
    h.send_json(202, {"ok": True, "platform": uninstall.platform(), "delete_data": delete_data})
    try:
        h.wfile.flush()
    except OSError:
        pass

    def go():
        rec.shutdown()   # ffmpeg closes its files
        if delete_data:
            n = uninstall.delete_recordings(root, folders, log)
            log("uninstall: %d recording(s) deleted" % n)
        try:
            uninstall.start(store.data_dir, delete_data, log)
        except Exception as e:
            log("uninstall failed: %s" % e)
    threading.Timer(1.0, go).start()


@route("POST", "/api/sso", ("portal",))
def api_sso(h, ctx):
    """The portal asks for a one-time link that signs its admin in to this
    web interface (valid for a minute)."""
    need(can_signin(ctx), NOT_SIGNIN, 403)
    who = re.sub(r"[^A-Za-z0-9._@ -]", "", str(h.body().get("user") or ""))[:40] or "admin"
    label = "%s (portal)" % who
    token = APP["auth"].new_sso(label, ctx["key"]["id"])
    log("portal key %s: one-time sign-in link for %s" % (ctx["key"]["name"], label))
    h.send_json(200, {"path": "/sso?t=" + token, "expires_in": APP["auth"].SSO_SECONDS})


def revoke_other_keys(keep, ctx):
    """Remove every portal access key except `keep`. Their portal sign-in
    sessions end with them."""
    store = APP["store"]
    with store.lock:
        others = [k for k in store.data["portal_keys"] if k is not keep]
        store.data["portal_keys"] = [keep]
        store.save()
    for k in others:
        log("%s revoked portal access key %s (...%s)" % (who_label(ctx), k["name"], k["hint"]))
    return len(others)


@route("POST", "/api/keys/revoke-others", ("portal",))
def api_key_revoke_others(h, ctx):
    """The portal keeps only its own key (after updating a recorder): every
    other portal access key is revoked. Needs portal sign-in (full control)."""
    need(can_signin(ctx), NOT_SIGNIN, 403)
    n = revoke_other_keys(ctx["key"], ctx)
    h.send_json(200, {"revoked": n})


@route("POST", "/api/keys/revoke", ("user", "local", "portal"))
def api_key_revoke(h, ctx):
    """Revoke the portal access key given in the body. Whoever holds a key may
    revoke it: the portal uses this after reinstalling a recorder, with its
    new key, to remove the key it used before."""
    key = str(h.body().get("key") or "")
    need(key.startswith("sprk_"), "Give the key to revoke")
    store = APP["store"]
    hashed = sha256(key)
    entry = next((k for k in store.data["portal_keys"] if k["h"] == hashed), None)
    need(entry, "Key not found (already revoked?)", 404)
    need(not (ctx["kind"] == "portal" and ctx["key"] is entry), "A key cannot revoke itself here; revoke it on the recorder")
    with store.lock:
        store.data["portal_keys"] = [k for k in store.data["portal_keys"] if k is not entry]
        store.save()
    log("%s revoked portal access key %s (...%s)" % (who_label(ctx), entry["name"], entry["hint"]))
    h.send_json(200, {"ok": True, "id": entry["id"]})


@route("DELETE", "/api/keys/<key_id>")
def api_key_delete(h, ctx, key_id):
    store = APP["store"]
    key = next((k for k in store.data["portal_keys"] if k["id"] == key_id), None)
    need(key, "Key not found", 404)
    with store.lock:
        store.data["portal_keys"] = [k for k in store.data["portal_keys"] if k is not key]
        store.save()
    log("%s revoked portal access key %s" % (who_label(ctx), key["name"]))
    h.send_json(200, {"ok": True})


# ---------------------------------------------------------------- main
def serve(listen, data_dir, tls_cert=None, tls_key=None):
    host, _, port = listen.rpartition(":")
    store = Store(data_dir)
    store.load()
    auth = Auth(store)
    auth.ensure_admin(log)
    auth.only_admin(log)
    auth.ensure_local_token()
    recorder = Recorder(store, log, is_openwrt=os.path.exists("/etc/openwrt_release"))
    if recorder.is_openwrt and hasattr(os, "geteuid") and os.geteuid() == 0 and os.path.isdir("/www/luci-static"):
        try:
            from . import luci_sync
            luci_sync.sync(log)
        except Exception as e:   # never stop the recorder for this
            log("LuCI pages: %s" % e)
    running_root = update.program_root()
    APP.update(store=store, auth=auth, recorder=recorder, tls=bool(tls_cert),
               build=update.build_id(running_root), self_update=os.environ.get("SPREC_LAUNCHER") == "1")
    httpd = ThreadingHTTPServer((host or "0.0.0.0", int(port)), Handler)
    httpd.daemon_threads = True
    if tls_cert:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(tls_cert, tls_key)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    recorder.start()
    log("Gundil Recorder %s (build %s) listening on %s://%s:%s (data in %s)"
        % (__version__, APP["build"], "https" if tls_cert else "http", host or "0.0.0.0", port, data_dir))
    log("system: %s; Python %s" % (system.summary(), system.info()["python"]))
    import signal
    exit_code = [0]

    def stop(*_):
        log("stopping")
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    def restart():
        log("restarting for the software update")
        exit_code[0] = update.EXIT_RESTART
        stop()
    APP["restart"] = restart
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    def confirm():
        try:
            if update.confirm(data_dir, running_root):
                log("software update %s (build %s) is running fine" % (__version__, APP["build"]))
        except OSError as e:
            log("software update: could not confirm: %s" % e)
    confirm_timer = threading.Timer(update.CONFIRM_SECONDS, confirm)
    confirm_timer.daemon = True
    confirm_timer.start()
    try:
        httpd.serve_forever()
    finally:
        confirm_timer.cancel()
        recorder.shutdown()
        httpd.server_close()
    return exit_code[0]


if __name__ == "__main__":  # pragma: no cover
    sys.exit(serve(sys.argv[1] if len(sys.argv) > 1 else "0.0.0.0:8090", "./data"))
