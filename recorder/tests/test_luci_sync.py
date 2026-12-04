import os
import tempfile
import unittest

from sprec import luci_sync


class LuciSyncTest(unittest.TestCase):
    def test_copies_changed_files_only(self):
        root = tempfile.mkdtemp()
        logs = []
        changed = luci_sync.sync(logs.append, root=root)
        self.assertIn("www/luci-static/resources/view/gundilnvr-recorder/storage.js", changed)
        self.assertIn("usr/libexec/rpcd/gundilnvr-recorder", changed)
        plugin = os.path.join(root, "usr/libexec/rpcd/gundilnvr-recorder")
        self.assertEqual(0o755, os.stat(plugin).st_mode & 0o777)
        with open(os.path.join(root, "www/luci-static/resources/view/gundilnvr-recorder/storage.js")) as fh:
            self.assertIn("/root/recordings", fh.read())
        # Nothing differs now: nothing copied.
        self.assertEqual([], luci_sync.sync(logs.append, root=root))
        # An old page is replaced.
        with open(os.path.join(root, "www/luci-static/resources/sprec.js"), "w") as fh:
            fh.write("old")
        self.assertEqual(["www/luci-static/resources/sprec.js"], luci_sync.sync(logs.append, root=root))


if __name__ == "__main__":
    unittest.main()
