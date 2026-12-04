"""Uninstall from the portal (or the web interface). The service cannot
remove itself while running, so it hands over to the platform's uninstaller
(sprec/uninstallers), which runs outside the service:

- OpenWrt (service runs as root): a copy of openwrt.sh in /tmp, started in
  its own session.
- Linux (service runs as the unprivileged "sprec" account): it writes
  <data>/uninstall-request; the root unit gundilnvr-recorder-uninstall.path
  (installed by linux/install.sh) starts linux.sh from /opt.
- Windows (service runs as SYSTEM): a copy of windows.ps1 in the Windows temp
  folder, started by a one-time scheduled task.

With delete_data, the recordings (camera folders in the recordings folder)
are deleted here first, by the service itself; the platform script then
deletes the data folder.
"""

import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "uninstallers")
LINUX_UNIT = "/etc/systemd/system/gundilnvr-recorder-uninstall.path"


def platform():
    if os.name == "nt":
        return "windows"
    if os.path.exists("/etc/openwrt_release"):
        return "openwrt"
    if sys.platform.startswith("linux"):
        return "linux"
    return "other"


def problem(data_dir):
    """Why this recorder cannot uninstall itself, or ''."""
    p = platform()
    if p == "openwrt":
        return "" if os.geteuid() == 0 else "The recorder service must run as root on OpenWrt to uninstall itself."
    if p == "linux":
        if not os.path.exists(LINUX_UNIT):
            return ("This recorder was installed before remote uninstall existed. Install it again once "
                    "(Install recorder; keeps its data), then uninstall it.")
        if os.path.abspath(data_dir) != "/var/lib/gundilnvr-recorder":
            return "This recorder does not use the standard data folder, so it cannot uninstall itself."
        return ""
    if p == "windows":
        return ""
    return "Uninstalling from the portal is not supported on this system."


def delete_recordings(root, folders, log):
    """Deletes the cameras' recording files (*.mp4) in root, and their folders
    when empty. Nothing else in root is touched."""
    count = 0
    if not root or not os.path.isdir(root):
        return 0
    for name in folders:
        d = os.path.join(root, name)
        if not name or os.sep in name or name.startswith(".") or not os.path.isdir(d):
            continue
        for f in os.listdir(d):
            if f.endswith(".mp4"):
                try:
                    os.remove(os.path.join(d, f))
                    count += 1
                except OSError as e:
                    log("uninstall: could not delete %s: %s" % (f, e))
        try:
            os.rmdir(d)
        except OSError:
            pass
    try:
        os.rmdir(root)
    except OSError:
        pass
    return count


def start(data_dir, delete_data, log):
    """Starts the platform uninstaller; it stops this service within seconds."""
    p = platform()
    if p == "openwrt":
        script = os.path.join(tempfile.gettempdir(), "sprec-uninstall.sh")
        shutil.copyfile(os.path.join(HERE, "openwrt.sh"), script)
        subprocess.Popen(["sh", script] + (["--delete-data"] if delete_data else []),
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True, close_fds=True)
    elif p == "linux":
        path = os.path.join(data_dir, "uninstall-request")
        with open(path, "w") as fh:
            fh.write("delete\n" if delete_data else "keep\n")
    elif p == "windows":
        temp = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Temp")
        script = os.path.join(temp, "sprec-uninstall.ps1")
        shutil.copyfile(os.path.join(HERE, "windows.ps1"), script)
        ps = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        cmd = '"%s" -NoProfile -ExecutionPolicy Bypass -File "%s"%s' % (ps, script, " -RemoveData" if delete_data else "")
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        subprocess.run(["schtasks.exe", "/Create", "/TN", "GundilRecorderUninstall", "/SC", "ONCE", "/ST", "00:00",
                        "/RU", "SYSTEM", "/RL", "HIGHEST", "/TR", cmd, "/F"], check=True, creationflags=flags,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["schtasks.exe", "/Run", "/TN", "GundilRecorderUninstall"], check=True,
                       creationflags=flags, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        raise OSError("not supported on this system")
    log("uninstall started (%s%s)" % (p, ", deleting data" if delete_data else ", keeping data"))
