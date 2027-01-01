"""Detector tests. Run from detector/: python -m unittest discover -s tests

The model tests need the models (python fetch_model.py model; MODEL_DIR to use
another folder) and, for the
person checks, sample media named in the environment:
  TEST_PERSON_IMAGE  a photo with a person (e.g. OpenCV's samples/data/messi5.jpg)
  TEST_CAT_IMAGE     a photo of one cat (e.g. Caffe's examples/images/cat.jpg)
  TEST_PERSON_VIDEO  a video of people walking (e.g. OpenCV's samples/data/vtest.avi)
Without them those tests are skipped.
"""
import os
import sys
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import detector as d  # noqa: E402

MODEL_DIR = os.environ.get("MODEL_DIR") or os.path.join(os.path.dirname(HERE), "model")
MODEL = os.path.join(MODEL_DIR, "yolox_nano.onnx")
LARGE = os.path.join(MODEL_DIR, "yolox_s.onnx")


def frame(value=0, w=320, h=240):
    return np.full((h, w, 3), value, dtype=np.uint8)


class MotionTests(unittest.TestCase):
    def test_first_frame_and_still_scene_give_no_motion(self):
        g = d.MotionGate()
        self.assertIsNone(g.update(frame(50)))
        self.assertIsNone(g.update(frame(50)))

    def test_moving_block_is_motion_in_its_box_only(self):
        g = d.MotionGate()
        a, b = frame(30), frame(30)
        b[100:200, 40:100] = 220  # something appears on the left
        g.update(a)
        mask = g.update(b)
        self.assertIsNotNone(mask)
        self.assertTrue(d.moving_in_box(mask, (40, 100, 100, 200), b.shape))
        self.assertFalse(d.moving_in_box(mask, (220, 20, 300, 120), b.shape))

    def test_tiny_noise_is_not_motion(self):
        g = d.MotionGate()
        a, b = frame(30), frame(30)
        b[5:7, 5:7] = 255
        g.update(a)
        self.assertIsNone(g.update(b))


class UsageTests(unittest.TestCase):
    def test_cpu_meter_is_percent_of_one_core(self):
        t, c = [0.0], [0.0]
        m = d.CpuMeter(clock=lambda: t[0], cpu=lambda: c[0])
        t[0], c[0] = 5.0, 2.5  # 2.5 s of CPU in 5 s
        self.assertEqual(50.0, m.read())
        t[0], c[0] = 10.0, 12.5  # two cores busy
        self.assertEqual(200.0, m.read())
        self.assertEqual(0.0, m.read())  # no time passed

    def test_cpu_limit_is_a_number_of_cores(self):
        self.assertGreater(d.cpu_limit(), 0)

    def test_status_has_cpu_use_and_no_gpu_without_a_model(self):
        st = d.App().usage()
        self.assertIn("cpuPercent", st)
        self.assertIn("cpuLimit", st)
        self.assertNotIn("gpuPercent", st)


class GpuPerProcessTests(unittest.TestCase):
    NEW = """# gpu         pid   type     sm    mem    enc    dec    jpg    ofa    command
# Idx           #    C/G      %      %      %      %      %      %    name
    0      41230     C      4      1      -     23      -      -    ffmpeg
    0      41255     C      -      -      -      -      -      -    ffmpeg
    0        812     C     12      3      -      -      -      -    python
"""
    OLD = """# gpu        pid  type    sm   mem   enc   dec   command
# Idx          #   C/G     %     %     %     %   name
    0      41230     C     2     1     0    17   ffmpeg
    1      41230     C     1     0     0     5   ffmpeg
"""

    def test_pmon_columns_are_found_by_name(self):
        self.assertEqual({41230: {"sm": 4, "dec": 23, "fb": 0}, 41255: {"sm": 0, "dec": 0, "fb": 0}, 812: {"sm": 12, "dec": 0, "fb": 0}}, d.parse_pmon(self.NEW))
        self.assertEqual({41230: {"sm": 3, "dec": 22, "fb": 0}}, d.parse_pmon(self.OLD))  # two GPUs added up
        mem = """# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command
# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name
    0        812     C     12      3      -      -      -      -    790      0    python
"""
        self.assertEqual({812: {"sm": 12, "dec": 0, "fb": 790}}, d.parse_pmon(mem))
        self.assertEqual({}, d.parse_pmon("No processes running\n"))

    def test_camera_gets_the_use_of_its_ffmpeg(self):
        w = d.CameraWorker({"cameraId": "c1", "name": "Gate", "path": "x", "minConfidence": 0.6}, None)

        class V(d.GpuVideo):
            def __init__(self):
                self.gpu_pid, self.proc = 41230, None
        w.video = V()
        use = {41230: {"fb": 156, "sm": 4, "dec": 23}}
        self.assertEqual({"fb": 156, "sm": 4, "dec": 23}, w.status(use)["readGpu"])
        self.assertEqual({"fb": 0, "sm": None, "dec": None}, w.status({})["readGpu"])  # not on the GPU now
        self.assertIsNone(w.status(None)["readGpu"])  # not measured
        w.video.gpu_pid = None
        self.assertIsNone(w.status(use)["readGpu"])  # its GPU process is not known

    def test_memory_per_process_also_without_pmon(self):
        # The owner's Quadro P620: pmon lists no process, the memory per process works.
        d.PMON_WORKS = None
        try:
            mem = {3055176: 190, 3055657: 156}
            self.assertEqual({3055176: {"fb": 190, "sm": None, "dec": None}, 3055657: {"fb": 156, "sm": None, "dec": None}},
                             d.merge_gpu_use(mem, d.parse_pmon("    0          -     -      -      -      -      -      -      -      -      -    -\n")))
            self.assertIs(False, d.PMON_WORKS)  # not asked again
            d.PMON_WORKS = None
            self.assertEqual({"fb": 190, "sm": 4, "dec": 23}, d.merge_gpu_use(mem, {3055176: {"sm": 4, "dec": 23, "fb": 0}})[3055176])
            self.assertEqual({"fb": 156, "sm": 0, "dec": 0}, d.merge_gpu_use(mem, {3055176: {"sm": 4, "dec": 23, "fb": 0}})[3055657])
        finally:
            d.PMON_WORKS = None


class AiGpuTests(unittest.TestCase):
    def test_ai_model_gpu_use_comes_from_its_process(self):
        app = d.App()

        class GpuModel:
            on_gpu = True
        app.model, app.ai_gpu_pid = GpuModel(), 812
        u = app.usage({812: {"sm": 12, "dec": 0, "fb": 790}})
        self.assertEqual((12, 790), (u["aiGpuPercent"], u["aiGpuMem"]))
        u = app.usage({812: {"sm": None, "dec": None, "fb": 190}})  # no use per process on this GPU
        self.assertEqual(190, u["aiGpuMem"])
        self.assertNotIn("aiGpuPercent", u)
        app.ai_gpu_pid = None
        self.assertNotIn("aiGpuPercent", app.usage({812: {"sm": 12, "dec": 0, "fb": 790}}))  # not known
        app.model = None
        self.assertNotIn("aiGpuPercent", app.usage({}))

    def test_learn_gpu_pid(self):
        orig = d.gpu_pids
        try:
            d.gpu_pids = lambda: {5, 812}
            self.assertEqual(812, d.learn_gpu_pid({5}, own_pid=1, wait=0))  # the one new process
            self.assertEqual(5, d.learn_gpu_pid({5}, own_pid=5, wait=0))  # our own ID
            d.gpu_pids = lambda: {5, 812, 900}
            self.assertIsNone(d.learn_gpu_pid({5}, own_pid=1, wait=0))  # not sure
            d.gpu_pids = lambda: {5}
            self.assertIsNone(d.learn_gpu_pid({5}, own_pid=1, wait=0))  # nothing new
        finally:
            d.gpu_pids = orig


class GpuRetryTests(unittest.TestCase):
    def worker(self):
        class GpuModel:
            on_gpu = True

        class App:
            model = GpuModel()
            hw_decode = True
        return d.CameraWorker({"cameraId": "c1", "name": "Gate", "path": "x", "minConfidence": 0.6}, App())

    def test_gpu_is_tried_again_later_with_longer_waits(self):
        w = self.worker()
        self.assertTrue(w.want_gpu_decoding(now=0))
        w.gpu_failed("no picture in 60 s", now=0)
        self.assertFalse(w.want_gpu_decoding(now=299))
        self.assertTrue(w.want_gpu_decoding(now=300))  # 5 min later
        w.gpu_failed("again", now=300)
        self.assertFalse(w.want_gpu_decoding(now=899))
        self.assertTrue(w.want_gpu_decoding(now=900))  # then 10 min
        for _ in range(10):
            w.gpu_failed("again", now=0)
        self.assertTrue(w.want_gpu_decoding(now=3600))  # never more than 1 h
        w.gpu_works()
        self.assertEqual(("", 0), (w.decode_error, w.gpu_failures))
        self.assertTrue(w.want_gpu_decoding(now=0))

    def test_first_picture_may_take_a_minute(self):
        self.assertEqual(60, d.GpuVideo.FIRST_FRAME_SEC)


class FakeModel:
    def __init__(self, persons, vehicles=(), animals=()):
        self.persons = persons
        self.animals = list(animals)  # boxes that are animals in the second look
        self.looks = 0
        self.vehicles = list(vehicles)
        self.runs = 0

    def detect(self, frame, min_score=0.3):
        self.runs += 1
        return [p for p in self.persons if p[4] >= min_score]

    def detect_all(self, frame, min_score=0.3, vehicles=False):
        return self.detect(frame, min_score), [v for v in self.vehicles if vehicles and v[4] >= min_score]

    def is_animal(self, frame, box):
        self.looks += 1
        return tuple(box[:4]) in self.animals


class AnalyzerTests(unittest.TestCase):
    def setUp(self):
        self.t = 0.0
        self.a = d.Analyzer(FakeModel([(40, 100, 100, 200, 0.9)]), 0.6, clock=lambda: self.t)
        self.moving = frame(30), frame(30)
        self.moving[1][100:200, 40:100] = 220

    def test_moving_person_gives_one_event_then_throttles(self):
        self.a.analyse(self.moving[0])
        self.assertEqual(0.9, self.a.analyse(self.moving[1])[0])
        self.t = 1.0
        self.assertIsNone(self.a.analyse(self.moving[0]))  # within EVENT_EVERY
        self.t = d.EVENT_EVERY + 1
        self.assertIsNotNone(self.a.analyse(self.moving[1]))

    def test_event_lists_every_person_with_moving(self):
        a = d.Analyzer(FakeModel([(40, 100, 100, 200, 0.9), (220, 20, 300, 120, 0.8)]), 0.6, clock=lambda: self.t)
        a.analyse(self.moving[0])
        conf, box, persons, vehicles = a.analyse(self.moving[1])
        self.assertEqual([], vehicles)
        self.assertEqual((0.9, (40, 100, 100, 200)), (conf, box))
        self.assertEqual([True, False], [p[5] for p in persons])
        self.assertEqual([[0.125, 0.4167, 0.3125, 0.8333, 0.9, 1], [0.6875, 0.0833, 0.9375, 0.5, 0.8, 0]], d.persons_json(persons, self.moving[0].shape))
        jpeg = d.snapshot_jpeg(self.moving[1], box, persons, [[0.1, 0.1, 0.5, 0.5]], [(150, 120, 300, 220, 0.8, 2)])
        self.assertEqual(b"\xff\xd8", jpeg[:2])

    def test_cat_that_looks_like_a_person_gives_no_event(self):
        cat = (40, 100, 100, 200)
        for areas in (False, True):
            self.t = 0.0
            a = d.Analyzer(FakeModel([(*cat, 0.9)], animals=[cat]), 0.6, clock=lambda: self.t, areas=areas)
            a.analyse(self.moving[0])
            self.t = 2.0
            self.assertIsNone(a.analyse(self.moving[1]))
            self.assertGreaterEqual(a.model.looks, 1)

    def test_person_next_to_a_cat_still_counts(self):
        cat = (40, 100, 100, 200)
        a = d.Analyzer(FakeModel([(*cat, 0.9), (60, 20, 100, 200, 0.8)], animals=[cat]), 0.6, clock=lambda: self.t)
        a.analyse(self.moving[0])
        conf, box, persons, _ = a.analyse(self.moving[1])
        self.assertEqual((0.8, 1), (conf, len(persons)))

    def test_confirmed_person_is_looked_at_again_after_a_while(self):
        a = d.Analyzer(FakeModel([(40, 100, 100, 200, 0.9)]), 0.6, clock=lambda: self.t, areas=True)
        for t, looks in ((0, 1), (1, 1), (9, 1), (11, 2)):
            self.t = float(t)
            self.assertIsNotNone(a.analyse(frame(30)))
            self.assertEqual(looks, a.model.looks, t)

    def test_second_looks_per_frame_are_limited(self):
        crowd = [(i * 40, 100, i * 40 + 30, 200, 0.9) for i in range(7)]
        a = d.Analyzer(FakeModel(crowd), 0.6, clock=lambda: self.t, areas=True)
        self.assertEqual(7, len(a.analyse(frame(30))[2]))
        self.assertEqual(d.LOOK_MAX, a.model.looks)

    def test_parked_vehicle_is_reported_without_motion(self):
        car = (150, 120, 300, 220, 0.8, 2)
        a = d.Analyzer(FakeModel([], [car]), 0.6, clock=lambda: self.t, vehicles=True)
        self.assertEqual((0.0, car[:4], [], [car + (False,)]), a.analyse(frame(30)))  # no motion at all: parked
        self.t = d.AREA_EVERY / 2
        self.assertIsNone(a.analyse(frame(30)))
        self.t = d.AREA_EVERY + 0.5
        self.assertIsNotNone(a.analyse(frame(30)))
        self.assertEqual([[0.4688, 0.5, 0.9375, 0.9167, 0.8, 2, 0]], d.persons_json([car + (False,)], frame(30).shape))
        # Without vehicle areas, a still scene runs no model.
        m = FakeModel([], [car])
        b = d.Analyzer(m, 0.6, clock=lambda: self.t)
        b.analyse(frame(30)); b.analyse(frame(30))
        self.assertEqual(0, m.runs)

    def test_event_is_json_with_numpy_numbers(self):
        # The real model gives numpy numbers; the report must still be JSON.
        import json
        f32 = np.float32
        persons = [(f32(40), f32(100), f32(100), f32(200), f32(0.9), np.bool_(True))]
        vehicles = [(f32(150), f32(120), f32(300), f32(220), f32(0.8), 2)]
        sent = []
        app = d.App()
        orig = d.portal
        d.portal = lambda path, body, timeout=10: sent.append(json.dumps(body))
        try:
            app.send_event("c1", f32(0.9), b"", d.persons_json(persons, (240, 320, 3)), d.persons_json(vehicles, (240, 320, 3)))
        finally:
            d.portal = orig
        self.assertEqual({"cameraId": "c1", "confidence": 0.9, "persons": [[0.125, 0.4167, 0.3125, 0.8333, 0.9, 1]], "vehicles": [[0.4688, 0.5, 0.9375, 0.9167, 0.8, 2]]}, json.loads(sent[0]))

    def test_area_camera_reports_still_persons_often(self):
        a = d.Analyzer(FakeModel([(40, 100, 100, 200, 0.9)]), 0.6, clock=lambda: self.t, areas=True)
        conf, box, persons, vehicles = a.analyse(frame(30))  # no motion at all
        self.assertEqual((0.0, (40, 100, 100, 200), False), (conf, box, persons[0][5]))
        self.t = d.AREA_EVERY / 2
        self.assertIsNone(a.analyse(frame(30)))
        self.t = d.AREA_EVERY
        self.assertIsNotNone(a.analyse(frame(30)))
        # Nobody there: no event.
        b = d.Analyzer(FakeModel([]), 0.6, clock=lambda: self.t, areas=True)
        self.assertIsNone(b.analyse(frame(30)))

    def test_moving_vehicle_has_the_moving_flag(self):
        car = (150, 120, 300, 220, 0.8, 3)
        m = FakeModel([], [])
        a = d.Analyzer(m, 0.6, clock=lambda: self.t, vehicles=True)
        still = frame(30)
        moved = frame(30)
        moved[120:220, 150:300] = 220
        a.analyse(still)
        m.vehicles = [car]  # it comes in
        self.t = d.AREA_EVERY + 1
        conf, box, persons, vehicles = a.analyse(moved)
        self.assertEqual(car + (True,), vehicles[0])  # first seen: pixel change is enough

    def test_parked_vehicle_with_pixel_change_does_not_move(self):
        # A person walks past a parked car: pixels change, the car box stays.
        car = (150, 120, 300, 220, 0.8, 2)
        m = FakeModel([], [car])
        a = d.Analyzer(m, 0.6, clock=lambda: self.t, vehicles=True)
        a.analyse(frame(30))
        changed = frame(30)
        changed[120:220, 150:300] = 220
        self.t = d.AREA_EVERY + 1
        self.assertFalse(a.analyse(changed)[3][0][6])
        # The detector box shakes a little: still parked.
        m.vehicles = [(153, 122, 303, 221, 0.8, 2)]
        self.t += d.AREA_EVERY + 1
        self.assertFalse(a.analyse(frame(30))[3][0][6])  # pixels change back, box shakes
        # The car drives off: its box moves and pixels change.
        m.vehicles = [(190, 120, 340, 220, 0.8, 2)]
        moved = frame(30)
        moved[120:220, 150:340] = 220
        self.t += d.AREA_EVERY + 1
        self.assertTrue(a.analyse(moved)[3][0][6])

    def test_area_camera_runs_every_second_also_a_little_early(self):
        self.assertEqual(1.0, d.AREA_EVERY)
        a = d.Analyzer(FakeModel([(40, 100, 100, 200, 0.9)]), 0.6, clock=lambda: self.t, areas=True)
        self.assertIsNotNone(a.analyse(frame(30)))
        self.t = 0.95  # a frame at 1 FPS that comes a little early
        self.assertIsNotNone(a.analyse(frame(30)))

    def test_area_polygon_is_drawn_dotted(self):
        self.assertEqual([[0.1, 0.2], [0.4, 0.2], [0.4, 0.5], [0.1, 0.5]], [[round(x, 4) for x in p] for p in d.zone_points([0.1, 0.2, 0.3, 0.3])])
        img = d.snapshot_jpeg(frame(30), (10, 10, 20, 20), (), [[[0.1, 0.1], [0.9, 0.2], [0.5, 0.9]]])
        self.assertEqual(b"\xff\xd8", img[:2])

    def test_still_person_gives_no_event(self):
        self.a.analyse(frame(30))
        self.assertIsNone(self.a.analyse(frame(30)))

    def test_motion_outside_the_person_gives_no_event(self):
        a = d.Analyzer(FakeModel([(220, 20, 300, 120, 0.9)]), 0.6, clock=lambda: self.t)
        a.analyse(self.moving[0])
        self.assertIsNone(a.analyse(self.moving[1]))

    def test_low_confidence_gives_no_event(self):
        a = d.Analyzer(FakeModel([(40, 100, 100, 200, 0.5)]), 0.6, clock=lambda: self.t)
        a.analyse(self.moving[0])
        self.assertIsNone(a.analyse(self.moving[1]))


class AppTests(unittest.TestCase):
    def test_detection_off_starts_no_camera_and_loads_no_model(self):
        app = d.App()
        app.apply({"enabled": False, "processor": "cpu", "fps": 2, "cameras": [{"cameraId": "x", "name": "x", "path": "cx", "minConfidence": 0.6}]})
        self.assertEqual({}, app.workers)
        self.assertIsNone(app.model)


@unittest.skipUnless(os.path.exists(MODEL), "model not downloaded (python fetch_model.py model)")
class ModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = d.PersonModel(MODEL, "cpu")

    def test_cpu_by_default(self):
        self.assertEqual("CPU", self.model.device)

    def test_gpu_asked_without_gpu_falls_back_to_cpu_with_a_reason(self):
        m = d.PersonModel(MODEL, "gpu")
        if m.on_gpu:
            self.skipTest("this machine has a GPU")
        self.assertEqual("CPU", m.device)
        self.assertTrue(m.gpu_error)

    def test_real_model_boxes_are_plain_floats(self):
        img = frame(120, 640, 480)
        img[100:400, 250:330] = 30  # whatever it finds, the numbers must be floats
        persons, vehicles = self.model.detect_all(img, 0.01, vehicles=True)
        for p in persons + vehicles:
            self.assertTrue(all(type(v) is float for v in p[:5]), p)

    def test_empty_scene_has_no_person(self):
        self.assertEqual([], self.model.detect(frame(120, 640, 480), 0.5))

    @unittest.skipUnless(os.environ.get("TEST_CAT_IMAGE"), "TEST_CAT_IMAGE not set")
    def test_second_look_sees_a_cat(self):
        import cv2

        img = cv2.resize(cv2.imread(os.environ["TEST_CAT_IMAGE"]), (240, 180))
        scene = frame(90, 640, 480)
        scene[300:480, 200:440] = img
        cats = [v for v in self.model.detect_all(scene, 0.3, vehicles=True)[1] if v[5] == d.CAT]
        self.assertTrue(cats)
        self.assertTrue(self.model.is_animal(scene, cats[0][:4]))
        self.assertFalse(self.model.is_animal(img, (0, 0, 240, 180)))  # fills the picture: no second look

    @unittest.skipUnless(os.environ.get("TEST_PERSON_IMAGE"), "TEST_PERSON_IMAGE not set")
    def test_second_look_keeps_a_person(self):
        import cv2

        scene = frame(90, 1100, 700)
        img = cv2.imread(os.environ["TEST_PERSON_IMAGE"])
        scene[100 : 100 + img.shape[0], 200 : 200 + img.shape[1]] = img
        persons = self.model.detect(scene, 0.5)
        self.assertTrue(persons)
        self.assertFalse(any(self.model.is_animal(scene, p[:4]) for p in persons))

    @unittest.skipUnless(os.environ.get("TEST_PERSON_IMAGE"), "TEST_PERSON_IMAGE not set")
    def test_person_photo(self):
        import cv2

        img = cv2.imread(os.environ["TEST_PERSON_IMAGE"])
        persons = self.model.detect(img, 0.5)
        self.assertGreaterEqual(len(persons), 1)

    @unittest.skipUnless(os.environ.get("TEST_PERSON_VIDEO"), "TEST_PERSON_VIDEO not set")
    def test_people_walking_give_events(self):
        import cv2

        cap = cv2.VideoCapture(os.environ["TEST_PERSON_VIDEO"])
        t = [0.0]
        a = d.Analyzer(self.model, 0.5, clock=lambda: t[0])
        events = 0
        for i in range(120):  # 12 s at 10 fps; analyse 2 frames per second
            ok, img = cap.read()
            if not ok:
                break
            if i % 5:
                continue
            t[0] = i / 10
            if a.analyse(img):
                events += 1
        self.assertGreaterEqual(events, 2)  # throttled to one per EVENT_EVERY seconds


@unittest.skipUnless(os.path.exists(LARGE), "large model not downloaded (python fetch_model.py model)")
class LargeModelTests(unittest.TestCase):
    def test_large_model_uses_640_input(self):
        self.assertEqual(640, d.PersonModel(LARGE, "cpu").size)
        self.assertEqual(416, d.PersonModel(MODEL, "cpu").size)

    @unittest.skipUnless(os.environ.get("TEST_PERSON_IMAGE"), "TEST_PERSON_IMAGE not set")
    def test_large_model_finds_the_person(self):
        import cv2

        persons = d.PersonModel(LARGE, "cpu").detect(cv2.imread(os.environ["TEST_PERSON_IMAGE"]), 0.5)
        self.assertGreaterEqual(len(persons), 1)

    def test_app_switches_model_while_on(self):
        d.MODEL_DIR = MODEL_DIR
        app = d.App()
        cam = [{"cameraId": "x", "name": "x", "path": "cx", "minConfidence": 0.6}]
        try:
            app.apply({"enabled": True, "processor": "cpu", "model": "standard", "fps": 2, "cameras": cam})
            self.assertEqual(("standard", 416), (app.status()["model"], app.model.size))
            self.assertTrue(app.apply({"enabled": True, "processor": "cpu", "model": "large", "fps": 2, "cameras": cam}))
            self.assertEqual(("large", 640), (app.status()["model"], app.model.size))
        finally:
            for w in app.workers.values():
                w.stop()


if __name__ == "__main__":
    unittest.main()


Plain = d.FfmpegCpuVideo  # the same pipe without the GPU (and so without scale_cuda)


@unittest.skipUnless(d.shutil.which("ffmpeg") and d.shutil.which("ffprobe"), "needs ffmpeg")
class VideoDecodingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import subprocess
        import tempfile
        cls.dir = tempfile.mkdtemp()
        cls.video = os.path.join(cls.dir, "cam.mp4")
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15",
                        "-t", "30", "-c:v", "libx264", "-y", cls.video], check=True)

    def test_ffmpeg_frames_are_whole_and_writable(self):
        v = Plain(self.video, 2)
        try:
            f = v.read(2, d.threading.Event())
            self.assertEqual((240, 320, 3), f.shape)
            f[0, 0] = 1  # the snapshot draws on it
            self.assertEqual("", v.failed())
            self.assertIsNone(v.read(3, d.threading.Event()))  # a new FPS: open again
        finally:
            v.close()

    def test_wide_frames_are_shrunk_to_1280(self):
        self.assertEqual((1280, 720), d.frame_size(1920, 1080))
        self.assertEqual((1280, 960), d.frame_size(2560, 1920))
        self.assertEqual((1280, 548), d.frame_size(3840, 1644))
        self.assertEqual((640, 360), d.frame_size(640, 360))
        import subprocess
        wide = os.path.join(self.dir, "wide.mp4")
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=5",
                        "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-y", wide], check=True)
        v = Plain(wide, 2)
        try:
            self.assertTrue(v.shrunk)
            self.assertEqual((720, 1280, 3), v.read(2, d.threading.Event()).shape)
        finally:
            v.close()

    def test_offline_stream_has_no_gpu_pid(self):
        v = d.GpuVideo(os.path.join(self.dir, "missing.mp4"), 2)
        self.assertFalse(v.opened())
        self.assertIsNone(v.gpu_pid)

    def test_gpu_decoding_without_a_gpu_says_why(self):
        if os.path.exists("/dev/nvidia0"):
            self.skipTest("this machine has a GPU")
        v = d.GpuVideo(self.video, 2)
        try:
            self.assertIsNone(v.read(2, d.threading.Event()))
            self.assertTrue(v.failed())
        finally:
            v.close()

    def test_worker_falls_back_to_cpu_decoding(self):
        if os.path.exists("/dev/nvidia0"):
            self.skipTest("this machine has a GPU")

        class GpuModel(FakeModel):
            on_gpu = True

        class FakeApp:
            model = GpuModel([])
            fps = 2
            hw_decode = True
            ffmpeg = True

            def send_event(self, *a):
                pass

        old = d.RTSP_BASE
        d.RTSP_BASE = self.dir
        try:
            w = d.CameraWorker({"cameraId": "c1", "name": "Gate", "path": "cam.mp4", "minConfidence": 0.6}, FakeApp())
            w.start()
            for _ in range(100):
                if w.status()["decoder"] == "cpu":
                    break
                d.time.sleep(0.1)
            st = w.status()
            w.stop()
            w.join(5)
        finally:
            d.RTSP_BASE = old
        self.assertEqual("cpu", st["decoder"])
        self.assertTrue(st["decodeError"])
        self.assertGreater(st["gpuRetryIn"], 0)

    def test_worker_tries_the_gpu_again(self):
        if os.path.exists("/dev/nvidia0"):
            self.skipTest("this machine has a GPU")

        class GpuModel(FakeModel):
            on_gpu = True

        class FakeApp:
            model = GpuModel([])
            fps = 2
            hw_decode = True
            ffmpeg = True

            def send_event(self, *a):
                pass

        old, old_retry = d.RTSP_BASE, d.GPU_RETRY_SEC
        d.RTSP_BASE, d.GPU_RETRY_SEC = self.dir, 0.5
        try:
            w = d.CameraWorker({"cameraId": "c1", "name": "Gate", "path": "cam.mp4", "minConfidence": 0.6}, FakeApp())
            w.start()
            for _ in range(150):
                if w.gpu_failures >= 2:
                    break
                d.time.sleep(0.1)
            failures = w.gpu_failures
            w.stop()
            w.join(5)
        finally:
            d.RTSP_BASE, d.GPU_RETRY_SEC = old, old_retry
        self.assertGreaterEqual(failures, 2)  # failed, decoded on the CPU, tried the GPU again

    def test_stream_read_cpu_is_measured_per_camera(self):
        v = Plain(self.video, 2)
        try:
            v.read(2, d.threading.Event())
            self.assertIsNotNone(v.cpu_seconds())
            w = d.CameraWorker({"cameraId": "c1", "name": "Gate", "path": "x", "minConfidence": 0.6}, None)
            w.video = v
            t = [0.0]
            w.measure_read_cpu(clock=lambda: t[0])
            self.assertIsNone(w.read_cpu)  # first sample
            for _ in range(5):
                v.read(2, d.threading.Event())
            t[0] = 1.0
            w.measure_read_cpu(clock=lambda: t[0])
            self.assertGreaterEqual(w.read_cpu, 0)
            w.video = None
            w.measure_read_cpu()
            self.assertIsNone(w.read_cpu)  # OpenCV or no stream: not known
        finally:
            v.close()


class OrientTests(unittest.TestCase):
    """orient() must match the portal's shownPoint(): mirror first, then turn clockwise."""

    def corner(self, rotation, mirror):
        f = frame(0, w=4, h=2)
        f[0, 0] = 255  # the top-left pixel of the camera's picture
        out = d.orient(f, rotation, mirror)
        y, x = [int(v[0]) for v in np.nonzero(out[:, :, 0])]
        return out.shape[:2], ("top" if y == 0 else "bottom") + "-" + ("left" if x == 0 else "right")

    def test_turns_and_mirror(self):
        self.assertEqual(self.corner(0, False), ((2, 4), "top-left"))
        self.assertEqual(self.corner(90, False), ((4, 2), "top-right"))
        self.assertEqual(self.corner(180, False), ((2, 4), "bottom-right"))
        self.assertEqual(self.corner(270, False), ((4, 2), "bottom-left"))
        self.assertEqual(self.corner(0, True), ((2, 4), "top-right"))
        self.assertEqual(self.corner(90, True), ((4, 2), "bottom-right"))

    def test_plain_picture_is_not_copied(self):
        f = frame()
        self.assertIs(d.orient(f, 0, False), f)
        self.assertTrue(d.orient(f, 90, True).flags["C_CONTIGUOUS"])
