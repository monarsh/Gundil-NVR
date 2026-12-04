"""The machine the recorder runs on, for the portal and the Status page:
operating system, board model (Raspberry Pi, Orange Pi, ...), processor
type, computer name and Python version. Read once; it does not change while
the service runs."""

import os
import platform
import re
import sys

_CACHE = None


def _read(path):
    try:
        with open(path, "rb") as fh:
            return fh.read().decode("utf-8", "replace").replace("\x00", "").strip()
    except OSError:
        return ""


def _kv(text):
    out = {}
    for line in text.splitlines():
        k, _, v = line.partition("=")
        if k.strip():
            out[k.strip()] = v.strip().strip("'\"")
    return out


def _windows():
    rel, ver = platform.release(), platform.version()
    name = "Windows %s" % rel
    edition = ""
    try:
        import winreg
        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        product = winreg.QueryValueEx(key, "ProductName")[0]
        try:
            display = winreg.QueryValueEx(key, "DisplayVersion")[0]
        except OSError:
            display = ""
        name, edition = product, display
    except Exception:
        pass
    build = ver.split(".")[-1] if ver else ""
    # Windows 11 still calls itself "Windows 10" in the registry; the build
    # number tells (22000 and later).
    if build.isdigit() and int(build) >= 22000 and "Windows 10" in name:
        name = name.replace("Windows 10", "Windows 11")
    return "%s%s (build %s)" % (name, " " + edition if edition else "", build) if build else name


def _linux():
    if os.path.exists("/etc/openwrt_release"):
        d = _kv(_read("/etc/openwrt_release"))
        return d.get("DISTRIB_DESCRIPTION") or ("OpenWrt " + d.get("DISTRIB_RELEASE", "")).strip()
    d = _kv(_read("/etc/os-release"))
    return d.get("PRETTY_NAME") or d.get("NAME") or "Linux"


def _model():
    for path in ("/proc/device-tree/model", "/sys/firmware/devicetree/base/model"):
        m = _read(path)
        if m:
            return m
    # x86 PCs: maker and product name from the firmware tables.
    vendor = _read("/sys/class/dmi/id/sys_vendor")
    product = _read("/sys/class/dmi/id/product_name")
    junk = re.compile(r"to be filled|default string|system product name|^none$|^$", re.I)
    parts = [p for p in (vendor, product) if not junk.search(p)]
    return " ".join(parts)


def info():
    global _CACHE
    if _CACHE is None:
        try:
            if os.name == "nt":
                os_name, model = _windows(), ""
            elif sys.platform == "darwin":
                os_name, model = "macOS " + platform.mac_ver()[0], ""
            else:
                os_name, model = _linux(), _model()
        except Exception:   # never break the API for this
            os_name, model = platform.platform(), ""
        _CACHE = {
            "os": os_name[:120],
            "model": model[:120],
            "arch": platform.machine() or "",
            "hostname": platform.node()[:80],
            "kernel": platform.release()[:80] if os.name != "nt" else "",
            "python": platform.python_version(),
        }
    return dict(_CACHE)


def summary():
    """One line, e.g. "Raspberry Pi OS 12 (bookworm), Raspberry Pi 4 Model B, aarch64"."""
    s = info()
    return ", ".join(p for p in (s["os"], s["model"], s["arch"]) if p)
