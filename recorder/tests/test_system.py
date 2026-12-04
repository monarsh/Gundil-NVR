"""Machine description for the portal (sprec/system.py), with simulated files."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sprec import system  # noqa: E402


def fake_files(files):
    return mock.patch.object(system, "_read", lambda p: files.get(p, ""))


class SystemTests(unittest.TestCase):
    def setUp(self):
        system._CACHE = None

    def tearDown(self):
        system._CACHE = None

    def test_raspberry_pi(self):
        files = {"/etc/os-release": 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"',
                 "/proc/device-tree/model": "Raspberry Pi 4 Model B Rev 1.4"}
        with fake_files(files), mock.patch("os.path.exists", lambda p: False), \
                mock.patch.object(system.os, "name", "posix"), mock.patch.object(system.sys, "platform", "linux"):
            self.assertEqual(system._linux(), "Debian GNU/Linux 12 (bookworm)")
            self.assertEqual(system._model(), "Raspberry Pi 4 Model B Rev 1.4")

    def test_openwrt(self):
        files = {"/etc/openwrt_release": "DISTRIB_ID='OpenWrt'\nDISTRIB_RELEASE='23.05.3'\nDISTRIB_DESCRIPTION='OpenWrt 23.05.3 r23809'"}
        with fake_files(files), mock.patch("os.path.exists", lambda p: p == "/etc/openwrt_release"):
            self.assertEqual(system._linux(), "OpenWrt 23.05.3 r23809")

    def test_pc_model_skips_placeholders(self):
        with fake_files({"/sys/class/dmi/id/sys_vendor": "Dell Inc.", "/sys/class/dmi/id/product_name": "OptiPlex 7090"}):
            self.assertEqual(system._model(), "Dell Inc. OptiPlex 7090")
        with fake_files({"/sys/class/dmi/id/sys_vendor": "To be filled by O.E.M.", "/sys/class/dmi/id/product_name": "System Product Name"}):
            self.assertEqual(system._model(), "")

    def test_windows_11_from_build(self):
        with mock.patch.object(system.platform, "release", lambda: "10"), \
                mock.patch.object(system.platform, "version", lambda: "10.0.22631"), \
                mock.patch.dict(sys.modules, {"winreg": None}):
            self.assertEqual(system._windows(), "Windows 11 (build 22631)")
        with mock.patch.object(system.platform, "release", lambda: "10"), \
                mock.patch.object(system.platform, "version", lambda: "10.0.19045"), \
                mock.patch.dict(sys.modules, {"winreg": None}):
            self.assertEqual(system._windows(), "Windows 10 (build 19045)")

    def test_info_fields(self):
        s = system.info()
        for k in ("os", "model", "arch", "hostname", "python"):
            self.assertIn(k, s)


if __name__ == "__main__":
    unittest.main()
