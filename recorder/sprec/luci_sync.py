"""OpenWrt: the LuCI pages and the rpcd plugin ship with the program
(sprec/luci, laid out like the router's /), so an update from the portal
brings them too. At start, the service (root on OpenWrt) copies any that
differ into place, then reloads rpcd when the plugin or its access rules
changed and clears LuCI's caches."""

import glob
import os
import shutil
import subprocess

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "luci")
# Only these places, and only files named after the recorder.
ALLOWED = ("www/luci-static/resources/", "usr/libexec/rpcd/", "usr/share/luci/menu.d/", "usr/share/rpcd/acl.d/")


def _same(a, b):
    try:
        with open(a, "rb") as fa, open(b, "rb") as fb:
            return fa.read() == fb.read()
    except OSError:
        return False


def sync(log, root="/", src=HERE):
    """Returns the list of files updated (relative to root)."""
    if not os.path.isdir(src):
        return []
    changed = []
    for dirpath, _dirs, files in os.walk(src):
        for f in files:
            full = os.path.join(dirpath, f)
            rel = os.path.relpath(full, src).replace(os.sep, "/")
            if not rel.startswith(ALLOWED) or "gundilnvr-recorder" not in rel and not rel.endswith("/sprec.js"):
                continue
            dest = os.path.join(root, rel)
            if _same(full, dest):
                continue
            try:
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                tmp = dest + ".sprec-new"
                shutil.copyfile(full, tmp)
                os.chmod(tmp, 0o755 if rel.startswith("usr/libexec/rpcd/") else 0o644)
                os.replace(tmp, dest)
                changed.append(rel)
            except OSError as e:
                log("LuCI pages: could not update %s: %s" % (rel, e))
    if changed:
        log("LuCI pages updated: %s" % ", ".join(sorted(changed)))
        if root == "/":
            for c in glob.glob("/tmp/luci-indexcache*") + glob.glob("/tmp/luci-modulecache"):
                shutil.rmtree(c, ignore_errors=True) if os.path.isdir(c) else _rm(c)
            if any(r.startswith(("usr/libexec/rpcd/", "usr/share/rpcd/")) for r in changed):
                try:
                    subprocess.run(["/etc/init.d/rpcd", "reload"], timeout=30,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except (OSError, subprocess.SubprocessError) as e:
                    log("LuCI pages: could not reload rpcd: %s" % e)
    return changed


def _rm(path):
    try:
        os.remove(path)
    except OSError:
        pass
