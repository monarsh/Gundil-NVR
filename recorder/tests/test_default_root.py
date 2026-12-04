import os
import tempfile
import unittest

from sprec.store import Store
from sprec.worker import Recorder


class DefaultRootTest(unittest.TestCase):
    def test_default_folders(self):
        store = Store(tempfile.mkdtemp())
        store.load()
        log = lambda *_: None
        self.assertEqual("/root/recordings", Recorder(store, log, is_openwrt=True).default_root())
        rec = Recorder(store, log, is_openwrt=False)
        self.assertEqual(os.path.join(store.data_dir, "recordings"), rec.default_root())
        root, err = rec.root()
        self.assertIsNone(err)
        self.assertTrue(os.path.isdir(root))


if __name__ == "__main__":
    unittest.main()
