"""Storage management: oldest-first deletion by free space and by file count."""
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sprec import storage  # noqa: E402


def make(root, cam, name, size=1000):
    d = os.path.join(root, cam)
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, name)
    with open(path, "wb") as fh:
        fh.write(b"\0" * size)
    return path


class CleanupTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.log = []

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def names(self):
        return sorted(f for c in storage.camera_dirs(self.root) for f in os.listdir(os.path.join(self.root, c)))

    def test_max_files_per_camera(self):
        for i in range(4):
            make(self.root, "aaaaaaaa", "20260101-00%02d00.mp4" % i)
        make(self.root, "bbbbbbbb", "20260101-000000.mp4")
        busy = make(self.root, "aaaaaaaa", "20260101-000400.mp4")
        deleted = storage.cleanup(self.root, 0, {busy}, self.log.append, max_files_per_camera=2)
        self.assertEqual(3, deleted)
        self.assertEqual(["20260101-000300.mp4", "20260101-000400.mp4"],
                         sorted(os.listdir(os.path.join(self.root, "aaaaaaaa"))))
        self.assertEqual(1, len(os.listdir(os.path.join(self.root, "bbbbbbbb"))))
        self.assertIn("per camera", self.log[-1])

    def test_per_camera_and_free_space_together(self):
        for cam in ("aaaaaaaa", "bbbbbbbb"):
            for i in range(3):
                make(self.root, cam, "20260101-00%02d%02d.mp4" % (i, 0 if cam[0] == "a" else 30), size=100)
        # per camera 2 -> 4 left (200 bytes freed: 450 free); 50 % of 1000
        # needs 500 -> the oldest remaining file (any camera) goes too.
        fake = {"total": 1000, "used": 750, "free": 250, "free_percent": 25.0}
        with mock.patch.object(storage, "disk_usage", return_value=fake):
            self.assertEqual(3, storage.cleanup(self.root, 50, set(), self.log.append, max_files_per_camera=2))
        self.assertEqual(["20260101-000130.mp4", "20260101-000200.mp4", "20260101-000230.mp4"], self.names())

    def test_busy_file_is_never_deleted(self):
        busy = make(self.root, "aaaaaaaa", "20260101-000000.mp4")
        make(self.root, "aaaaaaaa", "20260101-000500.mp4")
        storage.cleanup(self.root, 0, {busy}, self.log.append, max_files_per_camera=1)
        self.assertTrue(os.path.exists(busy))

    def test_low_free_space_deletes_until_enough(self):
        for i in range(5):
            make(self.root, "aaaaaaaa", "20260101-00%02d00.mp4" % i, size=100)
        # 1000 bytes disk, 400 free; wanting 50 % free means freeing 100 bytes = 1 file.
        fake = {"total": 1000, "used": 600, "free": 400, "free_percent": 40.0}
        with mock.patch.object(storage, "disk_usage", return_value=fake):
            deleted = storage.cleanup(self.root, 50, set(), self.log.append)
        self.assertEqual(1, deleted)
        self.assertNotIn("20260101-000000.mp4", self.names())

    def test_nothing_to_do(self):
        make(self.root, "aaaaaaaa", "20260101-000000.mp4")
        fake = {"total": 1000, "used": 100, "free": 900, "free_percent": 90.0}
        with mock.patch.object(storage, "disk_usage", return_value=fake):
            self.assertEqual(0, storage.cleanup(self.root, 10, set(), self.log.append))

    def test_other_files_are_left_alone(self):
        make(self.root, "aaaaaaaa", "notes.txt")
        make(self.root, "aaaaaaaa", "20260101-000000.mp4")
        os.makedirs(os.path.join(self.root, "lost+found"))
        storage.cleanup(self.root, 0, set(), self.log.append, max_files_per_camera=1)
        with mock.patch.object(storage, "disk_usage", return_value={"total": 10, "used": 10, "free": 0, "free_percent": 0}):
            storage.cleanup(self.root, 50, set(), self.log.append)
        self.assertTrue(os.path.exists(os.path.join(self.root, "aaaaaaaa", "notes.txt")))
        self.assertTrue(os.path.isdir(os.path.join(self.root, "lost+found")))


class MoveTests(unittest.TestCase):
    def setUp(self):
        self.old = tempfile.mkdtemp()
        self.new = tempfile.mkdtemp()
        self.log = []

    def tearDown(self):
        shutil.rmtree(self.old, ignore_errors=True)
        shutil.rmtree(self.new, ignore_errors=True)

    def test_same_disk_move_keeps_camera_folders(self):
        make(self.old, "aaaaaaaa", "20260101-000000.mp4", 10)
        make(self.old, "bbbbbbbb", "20260101-000500.mp4", 20)
        seen = []
        moved, skipped, failed = storage.move_all(self.old, self.new, lambda *a: seen.append(a), self.log.append)
        self.assertEqual((2, 0, 0), (moved, skipped, failed))
        self.assertTrue(os.path.isfile(os.path.join(self.new, "aaaaaaaa", "20260101-000000.mp4")))
        self.assertEqual([], os.listdir(self.old))          # emptied camera folders removed
        self.assertEqual(30, seen[-1][2])

    def test_other_disk_copies_then_deletes(self):
        make(self.old, "aaaaaaaa", "20260101-000000.mp4", 1000)
        with mock.patch("os.rename", side_effect=OSError("cross-device link")):
            moved, _, failed = storage.move_all(self.old, self.new, lambda *a: None, self.log.append)
        self.assertEqual((1, 0), (moved, failed))
        dst = os.path.join(self.new, "aaaaaaaa", "20260101-000000.mp4")
        self.assertEqual(1000, os.path.getsize(dst))
        self.assertFalse(os.path.exists(os.path.join(self.old, "aaaaaaaa", "20260101-000000.mp4")))

    def test_existing_destination_file_is_left_alone(self):
        make(self.old, "aaaaaaaa", "20260101-000000.mp4", 10)
        make(self.new, "aaaaaaaa", "20260101-000000.mp4", 99)
        moved, skipped, _ = storage.move_all(self.old, self.new, lambda *a: None, self.log.append)
        self.assertEqual((0, 1), (moved, skipped))
        self.assertEqual(99, os.path.getsize(os.path.join(self.new, "aaaaaaaa", "20260101-000000.mp4")))
        self.assertTrue(os.path.exists(os.path.join(self.old, "aaaaaaaa", "20260101-000000.mp4")))

    def test_failed_copy_keeps_the_original(self):
        src = make(self.old, "aaaaaaaa", "20260101-000000.mp4", 10)
        with mock.patch("os.rename", side_effect=OSError("cross-device link")), \
                mock.patch("shutil.copy2", side_effect=OSError("disk full")):
            moved, _, failed = storage.move_all(self.old, self.new, lambda *a: None, self.log.append)
        self.assertEqual((0, 1), (moved, failed))
        self.assertTrue(os.path.exists(src))
        self.assertEqual([], [n for n in os.listdir(os.path.join(self.new, "aaaaaaaa"))])
        self.assertIn("could not move", self.log[-1])


class NamingTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.log = []

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_folder_name_is_safe_everywhere(self):
        self.assertEqual("Gate_North", storage.folder_name("  Gate   North "))
        self.assertEqual("Lobby_east_west", storage.folder_name('Lobby: east/west*'))
        self.assertEqual("Car_park_5_d", storage.folder_name("Car park 5%d"))
        self.assertEqual("Lobby_(G.711)", storage.folder_name("Lobby (G.711)"))
        self.assertEqual("CON_", storage.folder_name("CON"))
        self.assertEqual("camera", storage.folder_name("..."))
        self.assertTrue(storage.valid_folder(storage.folder_name("x" * 200)))

    def test_new_and_old_file_names(self):
        self.assertIsNotNone(storage.file_start("Gate North_20260101-120000.mp4"))
        self.assertIsNotNone(storage.file_start("20260101-120000.mp4"))
        self.assertIsNone(storage.file_start("Gate North_20260101.mp4"))
        make(self.root, "Gate North", "Gate North_20260101-120000.mp4")
        self.assertIsNotNone(storage.file_path(self.root, "Gate North", "Gate North_20260101-120000.mp4"))
        self.assertIsNone(storage.file_path(self.root, "..", "Gate North_20260101-120000.mp4"))
        self.assertIsNone(storage.file_path(self.root, "Gate North", "../Gate North_20260101-120000.mp4"))

    def test_rename_folder_and_files(self):
        make(self.root, "Gate", "Gate_20260101-120000.mp4")
        make(self.root, "Gate", "20260101-120500.mp4")                  # older name
        storage.rename_folder(self.root, "Gate", "Gate North")
        n = storage.rename_files(self.root, "Gate North", "Gate North", self.log.append, old_folder="Gate")
        self.assertEqual(2, n)
        self.assertEqual(["Gate North_20260101-120000.mp4", "Gate North_20260101-120500.mp4"],
                         sorted(os.listdir(os.path.join(self.root, "Gate North"))))
        self.assertFalse(os.path.exists(os.path.join(self.root, "Gate")))

    def test_rename_into_existing_folder_merges(self):
        make(self.root, "abcd1234", "20260101-120000.mp4")
        make(self.root, "Gate", "Gate_20260101-130000.mp4")
        storage.rename_folder(self.root, "abcd1234", "Gate")            # target exists: left for rename_files
        storage.rename_files(self.root, "Gate", "Gate", self.log.append, old_folder="abcd1234")
        self.assertEqual(["Gate_20260101-120000.mp4", "Gate_20260101-130000.mp4"],
                         sorted(os.listdir(os.path.join(self.root, "Gate"))))
        self.assertFalse(os.path.exists(os.path.join(self.root, "abcd1234")))

    def test_system_folders_are_ignored(self):
        os.makedirs(os.path.join(self.root, "lost+found"))
        os.makedirs(os.path.join(self.root, ".hidden"))
        make(self.root, "Gate", "Gate_20260101-120000.mp4")
        self.assertEqual(["Gate"], storage.camera_dirs(self.root))


class ListingTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_days_and_files(self):
        make(self.root, "aaaaaaaa", "20260101-235500.mp4")
        make(self.root, "aaaaaaaa", "20260102-000000.mp4")
        make(self.root, "aaaaaaaa", "20260102-000500.mp4")
        days = storage.list_days(self.root, "aaaaaaaa")
        self.assertEqual(["2026-01-02", "2026-01-01"], [d["date"] for d in days])
        files = storage.list_files(self.root, "aaaaaaaa", "2026-01-02", 300, "20260102-000500.mp4")
        self.assertEqual("2026-01-02T00:05:00", files[0]["end"])
        self.assertEqual(300, files[0]["seconds"])
        self.assertTrue(files[1]["in_progress"])

    def test_file_path_rejects_traversal(self):
        make(self.root, "aaaaaaaa", "20260101-000000.mp4")
        self.assertIsNotNone(storage.file_path(self.root, "aaaaaaaa", "20260101-000000.mp4"))
        for cam, name in (("..", "config.json"), ("aaaaaaaa", "../x.mp4"), ("aaaaaaaa", "20260101-000000.mp4/..")):
            self.assertIsNone(storage.file_path(self.root, cam, name))


if __name__ == "__main__":
    unittest.main()
