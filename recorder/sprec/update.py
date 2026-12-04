"""Software updates pushed by the Gundil portal.

The portal sends the recorder program (the sprec package and bin/) as a
.tar.gz. It is checked, test-imported with this Python, and installed in
<data>/app, a folder the service may write. The launcher (bin/gundilnvr-recorder)
runs the service from <data>/app when it is there, and the program installed
by deploy.sh / install.sh otherwise. A new deploy.sh install removes <data>/app.

Safety net: a new version is installed as ".pending". Its first start turns
that into ".trying"; once it has run for CONFIRM_SECONDS the marker goes. If
the launcher finds ".trying" (the version crashed or stopped while on trial),
it puts the previous version back.

The build id is a hash of the program files, the same as the portal computes,
so both sides can tell whether a recorder runs the portal's version.
"""

import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import time

MAX_PACKAGE = 8 * 1024 * 1024
MAX_FILES = 400
CONFIRM_SECONDS = 60
EXIT_RESTART = 75   # the service exits with this to be started again
PARTS = ("sprec", "bin")
REQUIRED = ("sprec/__init__.py", "sprec/server.py", "sprec/cli.py", "bin/gundilnvr-recorder")


class UpdateError(Exception):
    pass


def _skip(name):
    return name == "__pycache__" or name.endswith((".pyc", ".pyo")) or name.startswith(".")


def program_files(root):
    """(relative path, absolute path) of the program files under root."""
    out = []
    for part in PARTS:
        base = os.path.join(root, part)
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if not _skip(d)]
            for f in filenames:
                if _skip(f):
                    continue
                full = os.path.join(dirpath, f)
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                out.append((rel, full))
    out.sort(key=lambda x: x[0].encode("utf-8"))
    return out


def build_id(root):
    """12 hex characters identifying the program files under root. Line ends
    are normalised so a copy made on Windows hashes the same."""
    h = hashlib.sha256()
    for rel, full in program_files(root):
        with open(full, "rb") as fh:
            data = fh.read().replace(b"\r\n", b"\n")
        h.update(rel.encode("utf-8") + b"\0" + data + b"\0")
    return h.hexdigest()[:12]


def program_root():
    """The folder holding the sprec package that is running now."""
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def paths(data_dir):
    return {k: os.path.join(data_dir, v) for k, v in
            (("app", "app"), ("new", "app.new"), ("prev", "app.prev"), ("failed", "app.failed"),
             ("state", "update-state.json"))}


def read_state(data_dir):
    try:
        with open(paths(data_dir)["state"], encoding="utf-8") as fh:
            value = json.load(fh)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(data_dir, **state):
    state["time"] = int(time.time())
    path = paths(data_dir)["state"]
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh)
    os.replace(tmp, path)


def _rmtree(path):
    if os.path.lexists(path):
        shutil.rmtree(path, ignore_errors=True)


def _extract(blob, dest):
    try:
        # Imported here: a minimal Python (e.g. OpenWrt python3-light) may lack
        # them, and recording must work regardless.
        import tarfile
        import zlib  # noqa: F401
    except ImportError as e:
        raise UpdateError("This recorder's Python cannot unpack updates (%s). Install the full python3 "
                          "package, or update with deploy.sh." % e)
    try:
        tar = tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz")
    except (tarfile.TarError, OSError, EOFError):
        raise UpdateError("The update package is not a valid .tar.gz file")
    names = set()
    total = 0
    with tar:
        members = tar.getmembers()
        if len(members) > MAX_FILES:
            raise UpdateError("The update package has too many files")
        for m in members:
            name = m.name.replace("\\", "/")
            while name.startswith("./"):
                name = name[2:]
            parts = name.split("/")
            if (not name or name.startswith("/") or ".." in parts or ":" in name
                    or parts[0] not in PARTS or any(p.startswith(".") or not p for p in parts)):
                raise UpdateError("The update package contains an unexpected path: %s" % m.name[:80])
            if m.isdir():
                os.makedirs(os.path.join(dest, *parts), mode=0o755, exist_ok=True)
                continue
            if not m.isfile():
                raise UpdateError("The update package may contain only files and folders")
            total += m.size
            if total > MAX_PACKAGE * 4:
                raise UpdateError("The update package is too large")
            target = os.path.join(dest, *parts)
            os.makedirs(os.path.dirname(target), mode=0o755, exist_ok=True)
            src = tar.extractfile(m)
            with open(target, "wb") as fh:
                shutil.copyfileobj(src, fh)
            os.chmod(target, 0o755 if parts[0] == "bin" else 0o644)
            names.add(name)
    missing = [r for r in REQUIRED if r not in names]
    if missing:
        raise UpdateError("The update package is incomplete (missing %s)" % ", ".join(missing))


def _test_import(root):
    """Import the new program with this Python in a separate process, so a
    syntax error or a module this Python lacks is caught before installing."""
    code = ("import sys; sys.path.insert(0, sys.argv[1]); "
            "import sprec, sprec.server, sprec.cli, sprec.worker, sprec.storage, sprec.store, sprec.auth, sprec.update; "
            "print(sprec.__version__)")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    try:
        r = subprocess.run([sys.executable, "-I", "-B", "-c", code, root], stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, universal_newlines=True, timeout=120, env=env)
    except (OSError, subprocess.SubprocessError) as e:
        raise UpdateError("Could not test the new version: %s" % e)
    if r.returncode != 0:
        last = (r.stderr.strip().splitlines() or ["unknown error"])[-1]
        raise UpdateError("The new version does not run with this recorder's Python %d.%d: %s"
                          % (sys.version_info[0], sys.version_info[1], last[:200]))
    return r.stdout.strip()


def install(data_dir, blob, expected_build=None):
    """Check and install a package. Returns (version, build). The running
    service must then restart (exit EXIT_RESTART) to use it."""
    if len(blob) > MAX_PACKAGE:
        raise UpdateError("The update package is too large")
    p = paths(data_dir)
    _rmtree(p["new"])
    os.makedirs(p["new"], mode=0o755)
    os.chmod(p["new"], 0o755)
    try:
        _extract(blob, p["new"])
        build = build_id(p["new"])
        if expected_build and build != expected_build:
            raise UpdateError("The update package was damaged on the way (build %s, expected %s)" % (build, expected_build))
        version = _test_import(p["new"])
    except Exception:
        _rmtree(p["new"])
        raise
    # Keep the version running now (if it came from an earlier update) to go
    # back to if the new one fails.
    _rmtree(p["prev"])
    if os.path.isdir(p["app"]):
        for m in (".trying", ".pending"):
            try:
                os.remove(os.path.join(p["app"], m))
            except OSError:
                pass
        os.rename(p["app"], p["prev"])
    os.rename(p["new"], p["app"])
    with open(os.path.join(p["app"], ".pending"), "w") as fh:
        fh.write(str(int(time.time())))
    write_state(data_dir, state="installed", version=version, build=build)
    return version, build


def confirm(data_dir, running_root):
    """Called once the service has run for CONFIRM_SECONDS: the version in
    <data>/app is good."""
    p = paths(data_dir)
    if os.path.normcase(os.path.abspath(running_root)) != os.path.normcase(os.path.abspath(p["app"])):
        return False
    found = False
    for m in (".trying", ".pending"):
        try:
            os.remove(os.path.join(p["app"], m))
            found = True
        except OSError:
            pass
    if not found:
        return False
    state = read_state(data_dir)
    write_state(data_dir, state="ok", version=state.get("version"), build=build_id(p["app"]))
    _rmtree(p["failed"])
    return True


def overlay_status(data_dir):
    """For the API: what the last portal update did."""
    s = read_state(data_dir)
    return {"state": s.get("state"), "version": s.get("version"), "build": s.get("build"),
            "time": s.get("time"), "error": s.get("error")}
