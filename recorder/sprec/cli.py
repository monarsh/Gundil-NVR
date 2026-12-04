"""Command-line interface. Every command except `serve` talks to the running
service over HTTP, signed in with a recorder account (`login`), or with
--local (root only: reads the service's local token file)."""

import argparse
import getpass
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

from . import __version__

DEFAULT_URL = os.environ.get("SPREC_URL", "http://127.0.0.1:8090")


def default_data_dir():
    if os.environ.get("SPREC_DATA"):
        return os.environ["SPREC_DATA"]
    if os.path.exists("/etc/openwrt_release"):
        return "/etc/gundilnvr-recorder"
    if os.name == "nt":
        return os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "Gundil Recorder")
    return "/var/lib/gundilnvr-recorder"


def session_file():
    if os.name == "nt":
        base = os.environ.get("APPDATA") or os.path.expanduser("~")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, "gundilnvr-recorder", "cli.json")


class CliError(Exception):
    pass


class Client:
    def __init__(self, url, token):
        self.url = url.rstrip("/")
        self.token = token

    def call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method)
        req.add_header("Content-Type", "application/json")
        if self.token:
            req.add_header("Authorization", "Bearer " + self.token)
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                return json.loads(res.read().decode() or "null")
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read().decode()).get("error")
            except Exception:
                msg = e.reason
            if e.code == 401 and path != "/api/login":
                msg = "%s - run: gundilnvr-recorder login" % msg
            raise CliError(msg)
        except urllib.error.URLError as e:
            raise CliError("cannot reach the recorder at %s (%s). Is the service running?" % (self.url, e.reason))


def load_session():
    try:
        with open(session_file()) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def save_session(data):
    path = session_file()
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(data, fh)


def client_for(args):
    if args.local:
        path = os.path.join(args.data or default_data_dir(), "local.token")
        try:
            with open(path) as fh:
                token = fh.read().strip()
        except OSError as e:
            raise CliError("--local needs read access to %s (run as root): %s" % (path, e.strerror))
        return Client(args.url or DEFAULT_URL, token)
    sess = load_session()
    if not sess.get("token"):
        raise CliError("not signed in - run: gundilnvr-recorder login")
    return Client(args.url or sess.get("url") or DEFAULT_URL, sess["token"])


def new_password(username):
    while True:
        pw = getpass.getpass("New password (at least 8 characters, not the username): ")
        if pw != getpass.getpass("Repeat new password: "):
            print("The two passwords do not match.", file=sys.stderr)
            continue
        if len(pw) < 8 or pw.strip().lower() == username.lower():
            print("At least 8 characters, and not the username.", file=sys.stderr)
            continue
        return pw


def table(rows, cols):
    if not rows:
        print("(none)")
        return
    widths = [max(len(c), *(len(str(r.get(c, ""))) for r in rows)) for c in cols]
    print("  ".join(c.upper().ljust(w) for c, w in zip(cols, widths)))
    for r in rows:
        print("  ".join(str(r.get(c, "")).ljust(w) for c, w in zip(cols, widths)))


def human_bytes(n):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return ("%.1f %s" % (n, unit)) if unit != "B" else "%d B" % n
        n /= 1024.0


# ---------------------------------------------------------------- commands
def cmd_login(args):
    url = args.url or DEFAULT_URL
    username = args.username or input("Username: ").strip()
    password = getpass.getpass("Password: ")
    res = Client(url, None).call("POST", "/api/login",
                                 {"username": username, "password": password, "client": "cli"})
    client = Client(url, res["token"])
    if res["user"]["must_change_password"]:
        print("This account must choose a new password first.")
        client.call("PUT", "/api/me/password", {"password": new_password(res["user"]["username"])})
        print("Password changed.")
    save_session({"url": url, "token": res["token"], "username": res["user"]["username"]})
    print("Signed in to %s as %s." % (url, res["user"]["username"]))


def cmd_logout(args):
    sess = load_session()
    if sess.get("token"):
        try:
            Client(sess.get("url") or DEFAULT_URL, sess["token"]).call("POST", "/api/logout", {})
        except CliError:
            pass
    try:
        os.remove(session_file())
    except OSError:
        pass
    print("Signed out.")


def cmd_passwd(args, c):
    me = c.call("GET", "/api/me")
    if me["kind"] != "user":
        raise CliError("use 'users passwd NAME' with --local")
    current = getpass.getpass("Current password: ")
    c.call("PUT", "/api/me/password", {"current": current, "password": new_password(me["user"]["username"])})
    print("Password changed. Your other sessions were signed out.")


def cmd_status(args, c):
    st = c.call("GET", "/api/status")
    if args.json:
        return print(json.dumps(st, indent=2))
    print("Site:        %s (recorder %s, build %s)" % (st["site_name"], st["version"], st.get("build") or "?"))
    sysinfo = st.get("system") or {}
    if sysinfo:
        print("System:      %s" % ", ".join(p for p in (sysinfo.get("os"), sysinfo.get("model"), sysinfo.get("arch")) if p))
    up = st.get("update") or {}
    if up.get("state") in ("failed", "rolled_back"):
        print("Update:      FAILED - %s" % (up.get("error") or ""))
    print("ffmpeg:      %s" % (st["ffmpeg"] or "NOT INSTALLED"))
    if st["storage_error"]:
        print("Storage:     PROBLEM - %s" % st["storage_error"])
    else:
        d = st["disk"]
        print("Storage:     %s  (%s free of %s, %s%% free)" % (
            st["recordings_dir"], human_bytes(d["free"]), human_bytes(d["total"]), d["free_percent"]))
    per_cam = st.get("max_files_per_camera")
    m = st.get("move") or {}
    if m.get("state") == "running":
        print("Moving:      %d of %d recordings to %s" % (m["moved"], m["files"], m["to"]))
    elif m.get("state") in ("done", "failed"):
        print("Last move:   %s, %d moved%s" % (m["state"], m.get("moved", 0),
                                              (", %d failed" % m["failed"]) if m.get("failed") else ""))
    print("Cleanup:     keep %s%% free%s" % (
        st["min_free_percent"], (", max %d files per camera" % per_cam) if per_cam else ""))
    print()
    table([{"id": cam["id"], "name": cam["name"], "state": cam["status"]["state"],
            "file": cam["status"]["file"] or "", "note": cam["status"]["message"]}
           for cam in st["cameras"]], ["id", "name", "state", "file", "note"])


def cmd_cameras(args, c):
    if args.action == "list":
        cams = c.call("GET", "/api/cameras")
        if args.json:
            return print(json.dumps(cams, indent=2))
        return table([{"id": x["id"], "name": x["name"], "enabled": "yes" if x["enabled"] else "no",
                       "transport": x["transport"], "state": x["status"]["state"], "url": x["url"]}
                      for x in cams], ["id", "name", "enabled", "transport", "state", "url"])
    if args.action == "add":
        if not args.name or not args.url:
            raise CliError("usage: cameras add --name NAME --url rtsp://...")
        body = {"name": args.name, "url": args.url, "enabled": not args.disable}
        if args.transport:
            body["transport"] = args.transport
        cam = c.call("POST", "/api/cameras", body)
        return print("Added camera %s (%s)." % (cam["name"], cam["id"]))
    if not args.id:
        raise CliError("give the camera id (see: cameras list)")
    if args.action == "edit":
        body = {}
        for key in ("name", "url", "transport"):
            if getattr(args, key):
                body[key] = getattr(args, key)
        if args.enable:
            body["enabled"] = True
        if args.disable:
            body["enabled"] = False
        cam = c.call("PUT", "/api/cameras/" + args.id, body)
        return print("Saved camera %s." % cam["name"])
    if args.action == "remove":
        q = "?delete_recordings=1" if args.delete_recordings else ""
        c.call("DELETE", "/api/cameras/" + args.id + q)
        return print("Removed camera %s%s." % (args.id, " and its recordings" if args.delete_recordings else ""))


def cmd_recordings(args, c):
    info = c.call("GET", "/api/info")
    want = (args.camera or "").lower()
    cams = [x for x in info["cameras"] if not want or want in ((x["id"] or "").lower(), x["folder"].lower(), x["name"].lower())]
    if args.camera and not cams:
        raise CliError("no camera %r (see: cameras list)" % args.camera)
    if args.delete:
        what = ("all recordings of %s" % cams[0]["name"]) if args.camera else "ALL recordings of all cameras"
        if not args.yes and input("Delete %s? Type DELETE to confirm: " % what).strip() != "DELETE":
            raise CliError("cancelled; nothing was deleted")
        q = ("?camera=" + urllib.parse.quote(cams[0]["folder"], safe="")) if args.camera else ""
        r = c.call("DELETE", "/api/recordings" + q)
        return print("Deleted %d recording(s), %s (files being recorded right now are kept)." % (r["deleted"], human_bytes(r["bytes"])))
    rows = []
    for cam in cams:
        if args.date:
            folder = urllib.parse.quote(cam["folder"], safe="")
            for f in c.call("GET", "/api/recordings/%s?date=%s" % (folder, args.date)):
                rows.append({"camera": cam["name"], "start": f["start"].replace("T", " "),
                             "seconds": f["seconds"], "size": human_bytes(f["size"]),
                             "file": cam["folder"] + "/" + f["file"] + (" (recording)" if f["in_progress"] else "")})
        else:
            for d in c.call("GET", "/api/recordings/%s/days" % urllib.parse.quote(cam["folder"], safe="")):
                rows.append({"camera": cam["name"], "date": d["date"], "files": d["count"],
                             "size": human_bytes(d["bytes"])})
    if args.json:
        return print(json.dumps(rows, indent=2))
    table(rows, ["camera", "start", "seconds", "size", "file"] if args.date else ["camera", "date", "files", "size"])


def cmd_storage(args, c):
    if args.action == "show":
        s = c.call("GET", "/api/settings")
        st = c.call("GET", "/api/status")
        if args.json:
            return print(json.dumps({"settings": s, "disk": st["disk"]}, indent=2))
        print("Recordings folder: %s" % (s["recordings_dir"] or "(default) " + (st["recordings_dir"] or "")))
        print("Keep free:         %s%%" % s["min_free_percent"])
        print("Max files/camera:  %s" % (s.get("max_files_per_camera") or "no limit"))
        print("Idle sign-out:     %s" % ("%s minutes" % s["idle_minutes"] if s.get("idle_minutes") else "off"))
        if st["disk"]:
            print("Disk free now:     %s%% (%s)" % (st["disk"]["free_percent"], human_bytes(st["disk"]["free"])))
        if st["storage_error"]:
            print("PROBLEM:           %s" % st["storage_error"])
        return
    if args.action == "cleanup":
        return print("Deleted %d file(s)." % c.call("POST", "/api/storage/cleanup", {})["deleted"])
    body = {}
    if args.recordings_dir is not None:
        body["recordings_dir"] = args.recordings_dir
        body["move_recordings"] = bool(args.move_recordings)
    elif args.move_recordings:
        raise CliError("--move-recordings goes with --recordings-dir")
    if args.min_free_percent is not None:
        body["min_free_percent"] = args.min_free_percent
    if args.max_files_per_camera is not None:
        body["max_files_per_camera"] = args.max_files_per_camera
    if args.site_name:
        body["site_name"] = args.site_name
    if args.idle_minutes is not None:
        body["idle_minutes"] = args.idle_minutes
    if not body:
        raise CliError("nothing to set (see: storage set --help)")
    c.call("PUT", "/api/settings", body)
    print("Saved.")


def cmd_pairing(args, c):
    out = c.call("POST", "/api/pairing/open", {"hours": args.hours if args.action == "open" else 0})
    if out["pairing_open"]:
        return print("Pairing is open for %g hour(s): in the portal, Settings > Recorders > Windows > "
                     "Add Windows recorder, with this PC's IP address." % args.hours)
    return print("Pairing is closed.")


def cmd_users(args, c):
    """The recorder has one account, admin: set its password (e.g. as root
    with --local when it is not known)."""
    if args.username and args.username != "admin":
        raise CliError("the recorder has only the admin account")
    c.call("PUT", "/api/users/admin/password", {"password": new_password("admin")})
    return print("Password set for admin; it must be changed at the next sign-in.")


def cmd_keys(args, c):
    if args.action == "list":
        return table([{"id": k["id"], "name": k["name"], "ends with": "..." + k["hint"],
                       "can manage": "yes" if k.get("allow_delete") else "no",
                       "can update": "yes" if k.get("allow_update") else "no",
                       "cameras": "yes" if k.get("allow_cameras") else "no",
                       "sign-in": "yes" if k.get("allow_signin") else "no"}
                      for k in c.call("GET", "/api/keys")], ["id", "name", "ends with", "can manage", "cameras", "can update", "sign-in"])
    if args.action == "add":
        if not args.name:
            raise CliError("usage: keys add --name 'Gundil portal'")
        k = c.call("POST", "/api/keys", {"name": args.name, "allow_delete": args.allow_delete == "yes",
                                         "allow_update": args.allow_update == "yes",
                                         "allow_cameras": args.allow_cameras == "yes",
                                         "allow_signin": args.allow_signin == "yes",
                                         "replace_others": bool(args.replace_others)})
        print("Portal access key (shown once - paste it into the portal now):")
        return print("  " + k["key"])
    if args.action == "set":
        if not args.id:
            raise CliError("give the key id (see: keys list)")
        body = {}
        if args.allow_delete:
            body["allow_delete"] = args.allow_delete == "yes"
        if args.allow_update:
            body["allow_update"] = args.allow_update == "yes"
        if args.allow_cameras:
            body["allow_cameras"] = args.allow_cameras == "yes"
        if args.allow_signin:
            body["allow_signin"] = args.allow_signin == "yes"
        if not body:
            raise CliError("usage: keys set <id> [--allow-manage yes|no] [--allow-cameras yes|no] [--allow-update yes|no] [--allow-signin yes|no]")
        k = c.call("PUT", "/api/keys/" + args.id, body)
        yn = lambda f: "yes" if k.get(f) else "no"  # noqa: E731
        return print("Key %s: manage recordings %s, manage cameras %s, software updates %s, portal sign-in %s." % (
            k["name"], yn("allow_delete"), yn("allow_cameras"), yn("allow_update"), yn("allow_signin")))
    if args.action == "remove":
        if not args.id:
            raise CliError("give the key id (see: keys list)")
        c.call("DELETE", "/api/keys/" + args.id)
        return print("Key revoked.")


def cmd_reset(args):
    """Fresh start, run ON the recorder machine with the service STOPPED (as
    root / Administrator): removes cameras, accounts, sessions, portal keys
    and settings. Keeps the recordings folder setting and, unless
    --delete-recordings, the recordings. A backup of the old configuration
    goes to <data>/backups. The service creates a new admin when it starts."""
    import copy
    import shutil
    import time
    from . import storage
    from .store import EMPTY, Store
    data = args.data or default_data_dir()
    if not os.path.isfile(os.path.join(data, "config.json")):
        raise CliError("no recorder data in %s (use --data)" % data)
    # A running service keeps the old data in memory and would write it back.
    try:
        urllib.request.urlopen((args.url or DEFAULT_URL) + "/api/site", timeout=2)
        raise CliError("the recorder service is running at %s: stop it first" % (args.url or DEFAULT_URL))
    except urllib.error.URLError:
        pass
    except OSError:
        pass
    store = Store(data)
    store.load()
    rec_dir = store.settings.get("recordings_dir") or ""
    root = rec_dir or os.path.join(data, "recordings")
    if not args.yes:
        print("This deletes all cameras, accounts, portal access keys and settings of the recorder in %s." % data)
        print("Recordings in %s are %s." % (root, "DELETED too" if args.delete_recordings else "kept"))
        if input("Type RESET to continue: ").strip() != "RESET":
            raise CliError("cancelled; nothing was changed")
    owner = os.stat(data)
    chown = (lambda path: os.chown(path, owner.st_uid, owner.st_gid)) \
        if hasattr(os, "geteuid") and os.geteuid() == 0 else (lambda path: None)
    backups = os.path.join(data, "backups")
    os.makedirs(backups, exist_ok=True)
    chown(backups)
    backup = os.path.join(backups, "config-%s.json" % time.strftime("%Y%m%d-%H%M%S"))
    shutil.copy2(os.path.join(data, "config.json"), backup)
    os.chmod(backup, 0o600)
    chown(backup)
    deleted = 0
    if args.delete_recordings and os.path.isdir(root):
        for cam in storage.camera_dirs(root):
            deleted += len(os.listdir(os.path.join(root, cam)))
            shutil.rmtree(os.path.join(root, cam), ignore_errors=True)
    store.data = copy.deepcopy(EMPTY)
    store.data["settings"] = {"recordings_dir": rec_dir}
    store.save()
    chown(store.path)
    for name in ("local.token", "initial-admin-password"):
        try:
            os.remove(os.path.join(data, name))
        except OSError:
            pass
    print("Recorder reset. Old configuration saved as %s." % backup)
    if args.delete_recordings:
        print("Deleted %d recording(s) in %s." % (deleted, root))
    else:
        print("Recordings kept in %s." % root)
    print("Start the service: it creates the user admin with a new password "
          "(in %s)." % os.path.join(data, "initial-admin-password"))


def build_parser():
    # allow_abbrev=False: a shortened option must not silently match another
    # one (e.g. an old --max-files must not become --max-files-per-camera).
    p = argparse.ArgumentParser(prog="gundilnvr-recorder", allow_abbrev=False,
                                description="Gundil Recorder %s: RTSP to 5-minute MP4, no re-encoding." % __version__)
    p.add_argument("--url", help="recorder address (default %s)" % DEFAULT_URL)
    p.add_argument("--local", action="store_true",
                   help="use the service's local token instead of a sign-in (root only)")
    p.add_argument("--data", help="data folder (for serve and --local)")
    p.add_argument("--json", action="store_true", help="machine-readable output")
    sub = p.add_subparsers(dest="command")
    _add = sub.add_parser
    sub.add_parser = lambda *a, **k: _add(*a, allow_abbrev=False, **k)

    s = sub.add_parser("serve", help="run the recorder service")
    s.add_argument("--listen", default="0.0.0.0:8090", help="address:port (default 0.0.0.0:8090)")
    s.add_argument("--tls-cert", help="serve HTTPS with this certificate (PEM)")
    s.add_argument("--tls-key", help="private key for --tls-cert (PEM)")

    s = sub.add_parser("login", help="sign in (saves a session for the other commands)")
    s.add_argument("username", nargs="?")
    sub.add_parser("logout", help="sign out")
    sub.add_parser("passwd", help="change your own password")
    sub.add_parser("status", help="recording and storage status")

    s = sub.add_parser("cameras", help="list / add / edit / remove cameras")
    s.add_argument("action", choices=["list", "add", "edit", "remove"])
    s.add_argument("id", nargs="?")
    s.add_argument("--name")
    s.add_argument("--url", dest="url_", metavar="RTSP_URL")
    s.add_argument("--transport", choices=["tcp", "udp"])
    s.add_argument("--enable", action="store_true")
    s.add_argument("--disable", action="store_true")
    s.add_argument("--delete-recordings", action="store_true")

    s = sub.add_parser("recordings", help="list recording days, or files of one day")
    s.add_argument("--camera", help="camera id or name")
    s.add_argument("--date", help="YYYY-MM-DD: list that day's files")
    s.add_argument("--delete", action="store_true",
                   help="delete all recordings (of --camera only, if given); files being recorded are kept")
    s.add_argument("--yes", action="store_true", help="with --delete: do not ask")

    s = sub.add_parser("storage", help="storage settings and cleanup")
    s.add_argument("action", choices=["show", "set", "cleanup"])
    s.add_argument("--recordings-dir")
    s.add_argument("--move-recordings", action="store_true",
                   help="with --recordings-dir: move the existing recordings to the new folder (in the background)")
    s.add_argument("--min-free-percent", type=float)
    s.add_argument("--max-files-per-camera", type=int, help="each camera; 288 = 1 day of 5-minute files; 0 = no limit")
    s.add_argument("--site-name")
    s.add_argument("--idle-minutes", type=int, help="sign out after this long without activity (0 = off, else 5-1440)")

    s = sub.add_parser("pairing", help="let a Gundil portal pair with this recorder by its address")
    s.add_argument("action", choices=["open", "close"])
    s.add_argument("--hours", type=float, default=24, help="with open: how long (default 24)")

    s = sub.add_parser("users", help="the admin account (the recorder's only account)")
    s.add_argument("action", choices=["passwd"])
    s.add_argument("username", nargs="?", help="admin")

    s = sub.add_parser("reset", help="fresh start (on the recorder machine, service stopped, as root)")
    s.add_argument("--delete-recordings", action="store_true", help="also delete all recordings")
    s.add_argument("--yes", action="store_true", help="do not ask for confirmation")

    s = sub.add_parser("keys", help="portal access keys")
    s.add_argument("action", choices=["list", "add", "set", "remove"])
    s.add_argument("id", nargs="?")
    s.add_argument("--name")
    s.add_argument("--allow-manage", "--allow-delete", dest="allow_delete", nargs="?", const="yes",
                   choices=["yes", "no"],
                   help="the portal may delete recordings and change the maximum files per camera")
    s.add_argument("--allow-cameras", dest="allow_cameras", nargs="?", const="yes", choices=["yes", "no"],
                   help="the portal may list (with RTSP addresses), add, edit and remove cameras")
    s.add_argument("--replace-others", action="store_true",
                   help="with add: revoke every other portal access key (the new key is the only one)")
    s.add_argument("--allow-signin", dest="allow_signin", nargs="?", const="yes", choices=["yes", "no"],
                   help="portal admins may open the web interface without a password and set passwords")
    s.add_argument("--allow-update", dest="allow_update", nargs="?", const="yes", choices=["yes", "no"],
                   help="the portal may install new versions of the recorder program")
    return p


def main(argv=None):
    p = build_parser()
    args = p.parse_args(argv)
    if hasattr(args, "url_"):
        args.url_cam = args.url_
    if args.command is None:
        p.print_help()
        return 2
    try:
        if args.command == "serve":
            from .server import serve
            return serve(args.listen, args.data or default_data_dir(), args.tls_cert, args.tls_key)
        if args.command == "login":
            args.username = args.username
            return cmd_login(args) or 0
        if args.command == "logout":
            return cmd_logout(args) or 0
        if args.command == "reset":
            return cmd_reset(args) or 0
        c = client_for(args)
        if args.command == "cameras":
            args.url = getattr(args, "url_cam", None)
        handler = {"passwd": cmd_passwd, "status": cmd_status, "cameras": cmd_cameras,
                   "recordings": cmd_recordings, "storage": cmd_storage, "users": cmd_users,
                   "keys": cmd_keys, "pairing": cmd_pairing}[args.command]
        handler(args, c)
        return 0
    except CliError as e:
        print("error: %s" % e, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
