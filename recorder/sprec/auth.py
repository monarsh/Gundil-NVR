"""Accounts, sessions, portal access keys and the local (root-only) token."""

import hashlib
import hmac
import os
import re
import secrets
import threading
import time

# PBKDF2 rounds. Kept moderate so a sign-in stays quick on a MIPS router or a
# Raspberry Pi Zero; the count is stored with each hash, so it can be raised.
ITERATIONS = 60000
USERNAME_RE = re.compile(r"^[a-z0-9_.-]{2,32}$")
MIN_PASSWORD = 8
MAX_PASSWORD = 256

LOCAL_TOKEN_FILE = "local.token"
INITIAL_PASSWORD_FILE = "initial-admin-password"


def hash_password(password, iterations=ITERATIONS):
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), iterations)
    return {"salt": salt, "iterations": iterations, "hash": dk.hex()}


def verify_password(password, user):
    try:
        dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(user["salt"]),
                                 int(user["iterations"]))
    except (KeyError, ValueError, TypeError):
        return False
    return hmac.compare_digest(dk.hex(), user["hash"])


_DUMMY = hash_password(secrets.token_hex(8))


def password_problem(password, username):
    """Why a NEW password is not acceptable, or None."""
    if not isinstance(password, str):
        return "Password must be text"
    if len(password) < MIN_PASSWORD:
        return "Password must be at least %d characters" % MIN_PASSWORD
    if len(password) > MAX_PASSWORD:
        return "Password is too long"
    if password.strip().lower() == (username or "").strip().lower():
        return "Password cannot be the same as the username"
    return None


def sha256(text):
    return hashlib.sha256(text.encode()).hexdigest()


class Auth:
    """All state lives in the Store, so sessions survive a restart."""

    WINDOW = 15 * 60
    MAX_FAILURES = 10

    def __init__(self, store):
        self.store = store
        self._failures = {}
        self._lock = threading.Lock()
        self._sso = {}   # sha256(one-time token) -> (expires, label, key id)
        self.local_token = None

    # -- first run ---------------------------------------------------------
    def ensure_admin(self, log):
        """Create the first admin with a random password when there is no user.
        The password goes to a root-only file and the log; it must be changed
        at first sign-in (web or CLI)."""
        with self.store.lock:
            if self.store.users:
                return
            password = secrets.token_urlsafe(9)
            user = {"username": "admin", "must_change_password": True}
            user.update(hash_password(password))
            self.store.users.append(user)
            self.store.save()
        path = os.path.join(self.store.data_dir, INITIAL_PASSWORD_FILE)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(password + "\n")
        log("First run: created user 'admin' with password %s (also in %s). "
            "It must be changed at first sign-in." % (password, path))

    def only_admin(self, log):
        """The recorder has one account, "admin" (portal admins sign in from
        the portal). Accounts from older versions are removed; if there was
        no "admin", one is created with a new first password."""
        with self.store.lock:
            others = [u["username"] for u in self.store.users if u["username"] != "admin"]
            if not others:
                return
            had_admin = self.store.user("admin") is not None
            self.store.data["users"] = [u for u in self.store.users if u["username"] == "admin"]
            self.store.data["sessions"] = [s for s in self.store.data["sessions"]
                                           if s.get("portal") or s.get("user") == "admin"]
            self.store.save()
        log("Only the admin account is used now: removed account(s) %s" % ", ".join(others))
        if not had_admin:
            self.ensure_admin(log)

    def ensure_local_token(self):
        """A token in a file only the service account (and root) can read. The
        CLI's --local option and the OpenWrt LuCI app use it; anyone who can
        read it already controls this machine."""
        path = os.path.join(self.store.data_dir, LOCAL_TOKEN_FILE)
        token = secrets.token_urlsafe(32)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(token + "\n")
        self.local_token = token

    # -- throttle ----------------------------------------------------------
    def throttled(self, ip):
        now = time.time()
        with self._lock:
            hits = [t for t in self._failures.get(ip, []) if now - t < self.WINDOW]
            self._failures[ip] = hits
            return len(hits) >= self.MAX_FAILURES

    def record_failure(self, ip):
        with self._lock:
            self._failures.setdefault(ip, []).append(time.time())

    # -- sign-in -----------------------------------------------------------
    IDLE_GRACE = 120   # seconds; covers the browser reporting input once a minute

    def login(self, username, password, ip, cli=False):
        if self.throttled(ip):
            return None, "Too many failed attempts. Try again in a few minutes."
        user = self.store.user(username)
        ok = verify_password(str(password or ""), user or _DUMMY) and user is not None
        if not ok:
            self.record_failure(ip)
            return None, "Wrong username or password"
        token = secrets.token_urlsafe(32)
        hours = float(self.store.settings.get("session_hours") or 12)
        with self.store.lock:
            now = time.time()
            self.store.data["sessions"] = [s for s in self.store.data["sessions"] if s["exp"] > now]
            self.store.data["sessions"].append(
                {"h": sha256(token), "user": user["username"], "exp": now + hours * 3600,
                 "seen": now, "cli": bool(cli)})
            self.store.save()
        return token, None

    # -- sign-in from the Gundil portal -------------------------------
    SSO_SECONDS = 60

    def new_sso(self, label, key_id):
        """A one-time sign-in link for a portal admin, valid for a minute."""
        token = secrets.token_urlsafe(32)
        now = time.time()
        with self._lock:
            self._sso = {h: v for h, v in self._sso.items() if v[0] > now}
            self._sso[sha256(token)] = (now + self.SSO_SECONDS, label, key_id)
        return token

    def use_sso(self, token):
        """Exchange a one-time link for a session token (or None)."""
        with self._lock:
            entry = self._sso.pop(sha256(token or ""), None)
        if not entry or entry[0] < time.time():
            return None
        _, label, key_id = entry
        token = secrets.token_urlsafe(32)
        hours = float(self.store.settings.get("session_hours") or 12)
        with self.store.lock:
            now = time.time()
            self.store.data["sessions"] = [s for s in self.store.data["sessions"] if s["exp"] > now]
            self.store.data["sessions"].append(
                {"h": sha256(token), "user": None, "portal": label, "key": key_id,
                 "exp": now + hours * 3600, "seen": now, "cli": False})
            self.store.save()
        return token

    def touch(self, token, session=None):
        """Record user activity on a session (web: reported mouse/keyboard input)."""
        h = sha256(token or "")
        with self.store.lock:
            s = session or next((x for x in self.store.data["sessions"] if x["h"] == h), None)
            if s is None:
                return
            now = time.time()
            stale = now - s.get("seen", 0) > 60
            s["seen"] = now
            if stale:       # write to disk at most once a minute per session
                self.store.save()

    def logout(self, token):
        with self.store.lock:
            h = sha256(token or "")
            self.store.data["sessions"] = [s for s in self.store.data["sessions"] if s["h"] != h]
            self.store.save()

    def drop_sessions(self, username, keep_token=None):
        keep = sha256(keep_token) if keep_token else None
        with self.store.lock:
            self.store.data["sessions"] = [
                s for s in self.store.data["sessions"]
                if s["user"] != username or s["h"] == keep]
            self.store.save()

    def identify(self, token):
        """Who is behind a token: ("user", user) | ("portal", key) | ("local", None) | None."""
        if not token:
            return None
        if self.local_token and hmac.compare_digest(token, self.local_token):
            return ("local", None)
        h = sha256(token)
        if token.startswith("sprk_"):
            key = next((k for k in self.store.data["portal_keys"] if hmac.compare_digest(k["h"], h)), None)
            return ("portal", key) if key else None
        session = next((s for s in self.store.data["sessions"] if s["h"] == h), None)
        now = time.time()
        if not session or session["exp"] < now:
            return None
        idle = float(self.store.settings.get("idle_minutes") or 0)
        if idle and now - session.get("seen", now) > idle * 60 + self.IDLE_GRACE:
            self.logout(token)
            return None
        if session.get("cli"):
            # Every CLI command is the user at work.
            self.touch(token, session)
        if session.get("portal"):
            # Signed in from the portal: valid while the portal key that made
            # it exists and may still sign in.
            key = next((k for k in self.store.data["portal_keys"] if k["id"] == session.get("key")), None)
            if not key or not key.get("allow_signin"):
                self.logout(token)
                return None
            return ("user", {"username": session["portal"], "portal": True, "must_change_password": False})
        user = self.store.user(session["user"])
        return ("user", user) if user else None

    # -- users ---------------------------------------------------------------
    def set_password(self, user, password):
        user.update(hash_password(password))
        user.pop("must_change_password", None)

    # -- portal access keys ----------------------------------------------------
    def new_portal_key(self, name, allow_delete=False, allow_update=False, allow_cameras=False, allow_signin=False):
        """A portal access key: read-only (site info, status, recordings), and
        with allow_delete ("manage recordings") also allowed to delete
        recordings and change the maximum number of files per camera; with
        allow_update also allowed to install software updates; with allow_cameras also allowed to
        list (with RTSP addresses), add, edit and remove cameras; with
        allow_signin also allowed to sign portal admins in to the web
        interface and to set account passwords (full control)."""
        key = "sprk_" + secrets.token_urlsafe(30)
        entry = {"id": secrets.token_hex(4), "name": name, "h": sha256(key),
                 "created": int(time.time()), "hint": key[-4:], "allow_delete": bool(allow_delete),
                 "allow_update": bool(allow_update), "allow_cameras": bool(allow_cameras),
                 "allow_signin": bool(allow_signin)}
        with self.store.lock:
            self.store.data["portal_keys"].append(entry)
            self.store.save()
        return key, entry
