"""Gundil NVR person detector.

Runs next to the portal (docker compose service "detector"). It asks the
portal which cameras to watch, reads each camera's stream from MediaMTX,
and reports "a person is moving on camera X" back to the portal, with a
snapshot. It knows no secrets and no rules: the portal decides what to do
(switch a Tuya device on, log, ...).

Per camera, a few frames per second:
  1. Motion check (frame difference, cheap). No motion: nothing else runs.
  2. Person model (ONNX Runtime, CPU or NVIDIA GPU): "standard" YOLOX-Nano
     (416x416) or "large" YOLOX-S (640x640, finds smaller and farther people).
  3. A person counts only when the motion is inside the person's box
     ("human movement"): a poster or a parked person-shaped thing does not.
     Before that, a small person box gets a second look: the model runs again on
     an enlarged crop, and a cat or another animal there is not a person.
  4. The event lists every person box (0-1 of the frame, with "moving"), so
     the portal can count people and see who stays in an area.
  5. Cameras with an area (the portal sends "areas": true) report every
     AREA_EVERY seconds, without motion too, and also report still persons: a
     person who stands at the stove still counts, and the time in the area is
     measured closely. Cameras with a vehicle or cat area ("vehicles": true) also
     look for cars, motorcycles, buses, trucks and cats, moving or still. They
     come in the "vehicles" list, with their COCO class.

Video decoding: on the CPU with OpenCV. When the AI runs on the GPU and the
image has ffmpeg with NVIDIA decoding (DETECTOR_GPU=1), ffmpeg decodes on the
GPU (NVDEC) and hands over only the frames per second the AI needs. When that
fails for a camera, it goes back to the CPU and reports why.

Environment:
  PORTAL_URL      http://app:3000
  DETECTOR_TOKEN  shared secret with the portal (required)
  RTSP_BASE       rtsp://mediamtx:8554
  MODEL_DIR       /app/model (yolox_nano.onnx and yolox_s.onnx)
"""
import base64
import json
import logging
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request

import cv2
import numpy as np

log = logging.getLogger("detector")

PORTAL_URL = os.environ.get("PORTAL_URL", "http://app:3000").rstrip("/")
TOKEN = os.environ.get("DETECTOR_TOKEN", "")
RTSP_BASE = os.environ.get("RTSP_BASE", "rtsp://mediamtx:8554").rstrip("/")
MODEL_DIR = os.environ.get("MODEL_DIR", "/app/model")
MODELS = {"standard": "yolox_nano.onnx", "large": "yolox_s.onnx"}  # setting -> file
POLL_SECONDS = 5
EVENT_EVERY = 5.0  # seconds between events for one camera while a person stays
AREA_EVERY = 1.0  # seconds between model runs and events for cameras with an area
EVERY_SLACK = 0.1  # a frame a little early still counts (frames come at the set FPS)
# A vehicle moves only when its box moves too, not only pixels in it (a person
# walking past, a shadow or headlights on a parked car change pixels only).
VEHICLE_MEMORY = 10.0  # seconds a vehicle box is kept to compare with
VEHICLE_SHIFT = 0.1  # box centre shift, as a part of the box size, that counts as moving
PERSON = 0  # COCO class ids
VEHICLES = (2, 3, 5, 7)  # car, motorcycle, bus, truck
CAT = 15
OTHERS = VEHICLES + (CAT,)  # what area rules watch besides persons
ANIMALS = tuple(range(14, 24))  # bird, cat, dog, horse, sheep, cow, elephant, bear, zebra, giraffe
# The second look: a small cat can look like a person to the model. On an
# enlarged crop around the box the model tells them apart much better.
LOOK_CROP = 2.0  # crop side, as a multiple of the longer side of the box
LOOK_GAIN = 1.2  # no second look when the crop is enlarged less than this
LOOK_IOU = 0.4  # the same thing in the crop: its box overlaps the person box this much
LOOK_SCORE = 0.3  # the animal score that can overrule "person"
LOOK_MEMORY = 10.0  # seconds a confirmed person gets no new second look
LOOK_MAX = 4  # second looks per frame at most (each one is a model run)

os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")


# ---------- motion ----------
class MotionGate:
    """Frame difference on a small grey copy. Returns a motion mask (or None)."""

    def __init__(self, width=160, threshold=25, min_fraction=0.003):
        self.width = width
        self.threshold = threshold
        self.min_fraction = min_fraction
        self.prev = None

    def update(self, frame):
        h, w = frame.shape[:2]
        small = cv2.resize(frame, (self.width, max(1, round(h * self.width / w))), interpolation=cv2.INTER_AREA)
        grey = cv2.GaussianBlur(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY), (5, 5), 0)
        prev, self.prev = self.prev, grey
        if prev is None or prev.shape != grey.shape:
            return None
        mask = cv2.threshold(cv2.absdiff(prev, grey), self.threshold, 255, cv2.THRESH_BINARY)[1]
        mask = cv2.dilate(mask, None, iterations=2)
        if np.count_nonzero(mask) < self.min_fraction * mask.size:
            return None
        return mask


def iou(a, b):
    """Intersection over union of two boxes (x1, y1, x2, y2)."""
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    if w <= 0 or h <= 0:
        return 0.0
    inter = w * h
    return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)


def box_shift(a, b):
    """How far the centre of box b is from the centre of box a, as a part of a's size."""
    w, h = max(1e-6, a[2] - a[0]), max(1e-6, a[3] - a[1])
    return max(abs((b[0] + b[2]) - (a[0] + a[2])) / 2 / w, abs((b[1] + b[3]) - (a[1] + a[3])) / 2 / h)


def vehicle_moves(box, seen, pixels_moved):
    """A vehicle moves when pixels in its box change AND its box moved since an
    earlier scan. seen: the vehicle boxes of the last VEHICLE_MEMORY seconds.
    A vehicle with no earlier box (it just came in) moves on pixel change alone."""
    if not pixels_moved:
        return False
    old = [b for b in seen if iou(box, b) >= 0.3]
    if not old:
        return True
    return min(box_shift(b, box) for b in old) > VEHICLE_SHIFT


def moving_in_box(mask, box, frame_shape, min_fraction=0.02):
    """Is there motion inside box (x1, y1, x2, y2 in frame pixels)?"""
    if mask is None:
        return False
    fh, fw = frame_shape[:2]
    mh, mw = mask.shape[:2]
    x1, y1, x2, y2 = box
    sx, sy = mw / fw, mh / fh
    a, b = max(0, int(x1 * sx)), max(0, int(y1 * sy))
    c, d = min(mw, int(np.ceil(x2 * sx))), min(mh, int(np.ceil(y2 * sy)))
    if c <= a or d <= b:
        return False
    region = mask[b:d, a:c]
    return np.count_nonzero(region) >= min_fraction * region.size


# ---------- person model ----------
def gpu_probe():
    """(available, name): can this container run the model on an NVIDIA GPU?
    Needs the GPU image (CUDA provider) and a GPU that nvidia-smi sees."""
    try:
        import onnxruntime as ort

        ort.set_default_logger_severity(3)  # errors only (no telemetry warnings)
        cuda = "CUDAExecutionProvider" in ort.get_available_providers()
    except ImportError:
        return False, ""
    name = gpu_name() if cuda else ""
    return bool(cuda and name), name


def cpu_limit():
    """The CPU cores this container may use (cgroup limit, e.g. DETECTOR_CPUS), else all cores."""
    try:
        with open("/sys/fs/cgroup/cpu.max") as f:  # cgroup v2: "100000 100000" or "max 100000"
            quota, period = f.read().split()[:2]
        if quota != "max":
            return round(int(quota) / int(period), 2)
    except (OSError, ValueError):
        try:  # cgroup v1
            with open("/sys/fs/cgroup/cpu/cpu.cfs_quota_us") as f:
                quota = int(f.read())
            with open("/sys/fs/cgroup/cpu/cpu.cfs_period_us") as f:
                period = int(f.read())
            if quota > 0:
                return round(quota / period, 2)
        except (OSError, ValueError):
            pass
    return float(os.cpu_count() or 1)


class CpuMeter:
    """CPU use of this process (all its threads) since the last read, in % of one core."""

    def __init__(self, clock=time.monotonic, cpu=time.process_time):
        self.clock, self.cpu = clock, cpu
        self.last = (clock(), cpu())

    def read(self):
        now, used = self.clock(), self.cpu()
        (t0, c0), self.last = self.last, (now, used)
        return round(max(0.0, (used - c0) / (now - t0) * 100), 1) if now > t0 else 0.0


def gpu_usage():
    """(utilization %, memory used MB, memory total MB, video decoder %) of the first
    GPU, or None. For the whole card: other programs on the GPU count too. The decoder
    % is None when the GPU does not report it."""
    if not shutil.which("nvidia-smi"):
        return None
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,utilization.decoder", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5)
        f = [x.strip() for x in out.stdout.strip().splitlines()[0].split(",")]
        dec = float(f[3]) if len(f) > 3 and f[3].replace(".", "", 1).isdigit() else None
        return float(f[0]), float(f[1]), float(f[2]), dec
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return None


def gpu_name():
    if not shutil.which("nvidia-smi"):
        return ""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=10)
        return out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else ""
    except (OSError, subprocess.SubprocessError):
        return ""


class PersonModel:
    """YOLOX-Nano on ONNX Runtime. processor: 'cpu' or 'gpu' (CUDA)."""

    def __init__(self, path, processor="cpu"):
        import onnxruntime as ort

        ort.set_default_logger_severity(3)  # errors only (no telemetry warnings)
        self.processor_wanted = processor
        self.gpu_available = "CUDAExecutionProvider" in ort.get_available_providers()
        self.gpu_error = ""
        providers = ["CPUExecutionProvider"]
        if processor == "gpu":
            if self.gpu_available:
                if hasattr(ort, "preload_dlls"):
                    try:
                        ort.preload_dlls()  # CUDA/cuDNN from the pip packages
                    except Exception as e:  # noqa: BLE001 - reported, then CPU
                        self.gpu_error = f"CUDA libraries: {e}"
                providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
            else:
                self.gpu_error = "this detector image has no GPU support (deploy with DETECTOR_GPU=1)"
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        try:
            self.session = ort.InferenceSession(path, sess_options=opts, providers=providers)
        except Exception as e:  # noqa: BLE001 - GPU set-up failed: fall back to the CPU
            if providers[0] == "CPUExecutionProvider":
                raise
            self.gpu_error = f"GPU could not start: {e}"
            self.session = ort.InferenceSession(path, sess_options=opts, providers=["CPUExecutionProvider"])
        self.on_gpu = self.session.get_providers()[0] == "CUDAExecutionProvider"
        if processor == "gpu" and not self.on_gpu and not self.gpu_error:
            self.gpu_error = "no NVIDIA GPU reachable from the container"
        self.gpu_name = gpu_name() if self.gpu_available else ""
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        self.size = inp.shape[2] if isinstance(inp.shape[2], int) else 416  # 416 nano, 640 YOLOX-S
        self.grids, self.strides = self._grids(self.size)
        self.lock = threading.Lock()

    @property
    def device(self):
        return f"GPU: {self.gpu_name or 'NVIDIA'}" if self.on_gpu else "CPU"

    @staticmethod
    def _grids(size):
        grids, strides = [], []
        for s in (8, 16, 32):
            n = size // s
            xv, yv = np.meshgrid(np.arange(n), np.arange(n))
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((n * n, 1), s))
        return np.concatenate(grids).astype(np.float32), np.concatenate(strides).astype(np.float32)

    def _run(self, frame):
        """One model run: (raw output, boxes as x, y, w, h in frame pixels)."""
        h, w = frame.shape[:2]
        size = self.size
        r = min(size / h, size / w)
        nw, nh = max(1, round(w * r)), max(1, round(h * r))
        img = np.full((size, size, 3), 114, dtype=np.uint8)
        img[:nh, :nw] = cv2.resize(frame, (nw, nh), interpolation=cv2.INTER_LINEAR)
        blob = img.transpose(2, 0, 1)[None].astype(np.float32)
        with self.lock:
            out = self.session.run(None, {self.input_name: blob})[0][0]
        xy = (out[:, :2] + self.grids) * self.strides
        wh = np.exp(out[:, 2:4]) * self.strides
        return out, np.concatenate([xy - wh / 2, wh], 1) / r

    def is_animal(self, frame, box):
        """The second look at a person box: True when the model sees an animal
        there, more surely than a person, in an enlarged crop around the box."""
        h, w = frame.shape[:2]
        x1, y1, x2, y2 = (float(v) for v in box[:4])
        side = max(x2 - x1, y2 - y1) * LOOK_CROP
        if side < 2 or max(h, w) < side * LOOK_GAIN:
            return False  # a big box: the crop shows nothing new
        cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
        left, top = max(0, int(cx - side / 2)), max(0, int(cy - side / 2))
        crop = frame[top : min(h, int(cy + side / 2)), left : min(w, int(cx + side / 2))]
        if not crop.size:
            return False
        out, b = self._run(crop)
        bx1, by1 = b[:, 0] + left, b[:, 1] + top
        iw = np.minimum(x2, bx1 + b[:, 2]) - np.maximum(x1, bx1)
        ih = np.minimum(y2, by1 + b[:, 3]) - np.maximum(y1, by1)
        inter = np.clip(iw, 0, None) * np.clip(ih, 0, None)
        same = inter / ((x2 - x1) * (y2 - y1) + b[:, 2] * b[:, 3] - inter) >= LOOK_IOU
        if not np.any(same):
            return False
        o = out[same]
        animal = float((o[:, 4] * o[:, [5 + c for c in ANIMALS]].max(1)).max())
        return animal >= LOOK_SCORE and animal > float((o[:, 4] * o[:, 5 + PERSON]).max())

    def detect(self, frame, min_score=0.3):
        """[(x1, y1, x2, y2, score)] of persons, in frame pixels."""
        return self.detect_all(frame, min_score)[0]

    def detect_all(self, frame, min_score=0.3, vehicles=False):
        """(persons, vehicles), one model run. Persons: (x1, y1, x2, y2, score);
        vehicles: (x1, y1, x2, y2, score, COCO class), in frame pixels."""
        h, w = frame.shape[:2]
        out, boxes = self._run(frame)

        def pick(score, cls=None):
            keep = score >= min_score
            if not np.any(keep):
                return []
            b, sc = boxes[keep], score[keep]
            c = cls[keep] if cls is not None else None
            idx = cv2.dnn.NMSBoxes(b.tolist(), sc.tolist(), min_score, 0.45)
            result = []
            for i in np.array(idx).flatten():
                x, y, bw, bh = b[i]
                # Plain floats: numpy numbers cannot go into JSON.
                box = (max(0.0, float(x)), max(0.0, float(y)), min(float(w), float(x + bw)), min(float(h), float(y + bh)), float(sc[i]))
                result.append(box if c is None else box + (int(c[i]),))
            return result

        persons = pick(out[:, 4] * out[:, 5 + PERSON])
        if not vehicles:
            return persons, []
        ids = np.array(OTHERS)
        sub = out[:, 5 + ids]
        best = sub.argmax(1)  # a car and a truck on one spot are one vehicle
        return persons, pick(out[:, 4] * sub[np.arange(len(sub)), best], ids[best])


# ---------- one camera ----------
class Analyzer:
    """Motion gate + person model + movement check + event throttle, per camera."""

    def __init__(self, model, min_confidence, clock=time.monotonic, vehicles=False, areas=False):
        self.model = model
        self.min_confidence = min_confidence
        self.vehicles = vehicles
        self.areas = areas or vehicles
        self.gate = MotionGate()
        self.clock = clock
        self.last_event = -1e9
        self.last_scan = -1e9
        self.seen_vehicles = []  # (time, box): vehicle boxes of the last VEHICLE_MEMORY seconds
        self.confirmed = []  # (time, box): persons that passed the second look

    def without_animals(self, frame, persons, now):
        """The persons, without those that are animals in the second look. A
        confirmed person gets the next look after LOOK_MEMORY seconds."""
        self.confirmed = [(t, b) for t, b in self.confirmed if now - t <= LOOK_MEMORY]
        known = [b for _, b in self.confirmed]
        kept, looks = [], 0
        for p in sorted(persons, key=lambda p: -p[4]):
            if looks < LOOK_MAX and not any(iou(p[:4], b) >= LOOK_IOU for b in known):
                looks += 1
                if self.model.is_animal(frame, p[:4]):
                    continue
                self.confirmed.append((now, tuple(p[:4])))
            kept.append(p)
        return kept

    def analyse(self, frame):
        """Returns (confidence, box, persons, vehicles) when an event should be sent, else None.
        persons: every person found, (x1, y1, x2, y2, score, moving); vehicles:
        (x1, y1, x2, y2, score, class), in frame pixels. confidence: the best
        moving person, 0 when the event has no moving person."""
        mask = self.gate.update(frame)
        now = self.clock()
        every = AREA_EVERY if self.areas else EVENT_EVERY
        scan = self.areas and now - self.last_scan >= every - EVERY_SLACK
        if mask is None and not scan:
            return None
        if now - self.last_event < every - EVERY_SLACK:
            return None  # nothing to send yet: save the model run
        self.last_scan = now
        if self.vehicles:
            persons, vehicles = self.model.detect_all(frame, self.min_confidence, vehicles=True)
        else:
            persons, vehicles = self.model.detect(frame, min_score=self.min_confidence), []
        found = [(*p[:5], moving_in_box(mask, p[:4], frame.shape)) for p in persons]
        if self.areas or any(p[5] for p in found):  # else there is no event to check for
            found = self.without_animals(frame, found, now)
        # Vehicles: (x1, y1, x2, y2, score, class, moving).
        self.seen_vehicles = [(t, b) for t, b in self.seen_vehicles if now - t <= VEHICLE_MEMORY]
        seen = [b for _, b in self.seen_vehicles]
        vehicles = [(*v[:6], vehicle_moves(v[:4], seen, moving_in_box(mask, v[:4], frame.shape))) for v in vehicles]
        self.seen_vehicles += [(now, tuple(v[:4])) for v in vehicles]
        moving = [p for p in found if p[5]]
        if not moving and not vehicles and not (self.areas and found):
            return None
        self.last_event = now
        best = max(moving or vehicles or found, key=lambda p: p[4])
        return (best[4] if moving else 0.0), best[:4], found, vehicles


def orient(frame, rotation=0, mirror=False):
    """The picture as the camera is mounted: mirrored first, then turned clockwise.
    The AI then sees people upright, and areas match the portal's upright picture."""
    if mirror:
        frame = frame[:, ::-1]
    k = {90: 3, 180: 2, 270: 1}.get(int(rotation or 0))  # np.rot90 turns counter-clockwise
    if k:
        frame = np.rot90(frame, k)
    return np.ascontiguousarray(frame) if mirror or k else frame


def persons_json(persons, frame_shape):
    """Boxes as 0-1 of the frame, for the portal: [x1, y1, x2, y2, score, n, ...],
    persons: n = 1/0 moving; vehicles: n = the COCO class, then 1/0 moving."""
    h, w = frame_shape[:2]
    return [[round(float(p[0]) / w, 4), round(float(p[1]) / h, 4), round(float(p[2]) / w, 4), round(float(p[3]) / h, 4), round(float(p[4]), 3)] + [int(x) for x in p[5:]] for p in persons]


def zone_points(z):
    """An area: a list of [x, y] points (0-1), or an older rectangle [x, y, w, h]."""
    if len(z) == 4 and all(isinstance(v, (int, float)) for v in z):
        x, y, zw, zh = z
        return [[x, y], [x + zw, y], [x + zw, y + zh], [x, y + zh]]
    return [list(p) for p in z]


def dashed_polygon(img, pts, color, thickness=2, dash=10):
    """The area outline as dotted (dashed) lines."""
    for i in range(len(pts)):
        (x1, y1), (x2, y2) = pts[i], pts[(i + 1) % len(pts)]
        length = max(1.0, ((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5)
        n = int(length // dash)
        for k in range(0, n + 1, 2):
            a, b = k / max(n, 1), min(1.0, (k + 1) / max(n, 1))
            cv2.line(img, (int(x1 + (x2 - x1) * a), int(y1 + (y2 - y1) * a)), (int(x1 + (x2 - x1) * b), int(y1 + (y2 - y1) * b)), color, thickness)


def snapshot_jpeg(frame, box, persons=(), zones=(), vehicles=()):
    """The frame with the areas (orange, dotted), the vehicles (blue: thick
    moving, thin parked) and the person boxes (yellow: moving, grey: still);
    the event's box is drawn thick."""
    img = frame.copy()
    h, w = img.shape[:2]
    for z in zones:
        dashed_polygon(img, [(px * w, py * h) for px, py in zone_points(z)], (0, 140, 255))
    for v in vehicles:
        color = (200, 90, 255) if len(v) > 5 and v[5] == CAT else (255, 140, 40)  # cats pink, vehicles blue
        cv2.rectangle(img, (int(v[0]), int(v[1])), (int(v[2]), int(v[3])), color, 2 if len(v) > 6 and v[6] else 1)
    for p in persons:
        cv2.rectangle(img, (int(p[0]), int(p[1])), (int(p[2]), int(p[3])), (10, 227, 255) if p[5] else (160, 160, 160), 2)
    x1, y1, x2, y2 = (int(v) for v in box)
    cv2.rectangle(img, (x1, y1), (x2, y2), (10, 227, 255), 3)
    if w > 960:
        img = cv2.resize(img, (960, round(h * 960 / w)), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 80])
    return buf.tobytes() if ok else b""


GPU_FRAME_WIDTH = 1280  # GPU decoding: wider frames are shrunk on the GPU to this width


def frame_size(w, h, max_w=GPU_FRAME_WIDTH):
    """The frame size after the shrink: at most max_w wide, same shape, even numbers."""
    if w <= max_w:
        return w, h
    return max_w, max(2, round(h * max_w / w / 2) * 2)


def has_filter(name):
    try:
        out = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=10)
        return any(line.split()[1:2] == [name] for line in out.stdout.splitlines())
    except (OSError, subprocess.SubprocessError):
        return False


def gpu_pids():
    """The process IDs on the GPU, as the driver reports them (in a container these
    can be the host's IDs, not ours), or None."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader"], capture_output=True, text=True, timeout=5)
        return {int(x) for x in out.stdout.split() if x.isdigit()} if out.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def parse_pmon(text):
    """nvidia-smi pmon output -> {pid: {"sm": %, "dec": %, "fb": MB}} ("-" is 0). The
    columns differ between drivers, so they are found by name in the header."""
    cols, out = None, {}
    for line in text.splitlines():
        if line.startswith("#"):
            if cols is None:
                cols = line.lstrip("#").split()
            continue
        f = line.split()
        if not cols or len(f) < len(cols) - 1 or not f[cols.index("pid")].isdigit():
            continue
        num = lambda name: int(f[cols.index(name)]) if name in cols and f[cols.index(name)].isdigit() else 0  # noqa: E731
        pid = int(f[cols.index("pid")])
        prev = out.get(pid, {"sm": 0, "dec": 0, "fb": 0})  # one line per GPU
        out[pid] = {k: prev[k] + num(k) for k in ("sm", "dec", "fb")}
    return out


def gpu_process_memory():
    """{pid: MB} of the processes on the GPU (the driver's IDs), or {}."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5)
        mem = {}
        for line in out.stdout.splitlines():
            f = [x.strip() for x in line.split(",")]
            if len(f) >= 2 and f[0].isdigit() and f[1].isdigit():
                mem[int(f[0])] = mem.get(int(f[0]), 0) + int(f[1])
        return mem
    except (OSError, subprocess.SubprocessError):
        return {}


PMON_WORKS = None  # does this GPU report the use per process (nvidia-smi pmon)? Some do not.


def merge_gpu_use(mem, util):
    """{pid: {"fb": MB, "sm": % or None, "dec": % or None}} from the memory per process
    and pmon's use per process. None: this GPU does not report the use per process."""
    global PMON_WORKS
    if mem and PMON_WORKS is None:
        PMON_WORKS = any(p in util for p in mem)
    out = {}
    for pid, fb in mem.items():
        u = util.get(pid, {"sm": 0, "dec": 0}) if PMON_WORKS else {"sm": None, "dec": None}
        out[pid] = {"fb": fb, "sm": u["sm"], "dec": u["dec"]}
    return out


def gpu_process_usage():
    """Per process GPU memory and, where the GPU reports it, use over about one second."""
    util = {}
    if PMON_WORKS is not False:
        try:
            out = subprocess.run(["nvidia-smi", "pmon", "-c", "1", "-s", "u"], capture_output=True, text=True, timeout=10)
            util = parse_pmon(out.stdout)
        except (OSError, subprocess.SubprocessError, ValueError):
            util = {}
    return merge_gpu_use(gpu_process_memory(), util)


GPU_RETRY_SEC = 300  # after GPU decoding failed: try the GPU again after 5 min, then 10, 20, ... (at most 1 h)
GPU_START_LOCK = threading.Lock()  # one GPU user starts at a time, to learn its GPU process ID
GPU_PID_WAIT = 10  # seconds to wait for a new ffmpeg on the GPU


def learn_gpu_pid(before, own_pid, running=lambda: True, wait=None):
    """The GPU driver's ID for a process that just started using the GPU: own_pid if the
    driver lists it (same PID namespace), else the one new process on the GPU since
    `before` (in a container: the host's ID). None when not sure."""
    deadline = time.monotonic() + (GPU_PID_WAIT if wait is None else wait)
    while running():
        now = gpu_pids() or set()
        if own_pid in now:
            return own_pid
        new = now - before
        if len(new) == 1:
            return new.pop()
        if len(new) > 1 or time.monotonic() >= deadline:
            return None  # something else started too, or nothing showed up
        time.sleep(0.5)
    return None


def hw_decode_available():
    """Does this image have ffmpeg with NVIDIA (CUDA) decoding? (The GPU itself is tried per camera.)"""
    if not shutil.which("ffmpeg"):
        return False
    try:
        out = subprocess.run(["ffmpeg", "-hide_banner", "-hwaccels"], capture_output=True, text=True, timeout=10)
        return "cuda" in out.stdout.split()
    except (OSError, subprocess.SubprocessError):
        return False


class CpuVideo:
    """OpenCV decodes every frame on the CPU; frames are taken at the set FPS."""

    decoder = "cpu"

    def __init__(self, url):
        self.cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
        self.next_at = 0.0

    def opened(self):
        return self.cap.isOpened()

    def read(self, fps, stop):
        """The next frame at fps, or None when the stream stopped."""
        while not stop.is_set():
            if not self.cap.grab():
                return None
            now = time.monotonic()
            if now < self.next_at:
                continue
            self.next_at = now + 1.0 / max(1, fps)
            ok, frame = self.cap.retrieve()
            if ok and frame is not None:
                return frame
        return None

    def close(self):
        self.cap.release()


class GpuVideo:
    """ffmpeg decodes on the GPU (NVDEC), shrinks wide frames on the GPU (scale_cuda,
    at most GPU_FRAME_WIDTH wide) and sends fps frames per second as raw BGR. The
    CPU then only converts and copies the small frames."""

    decoder = "gpu"
    FIRST_FRAME_SEC = 60  # no frame in this time: GPU decoding does not work here (a first start can be slow)
    HWACCEL = ["-hwaccel", "cuda"]
    GPU_SCALE = None  # scale_cuda in this ffmpeg? (checked once)
    # ffmpeg can go on decoding on the CPU after one of these: that is no GPU decoding.
    HW_FAILED = ("hwaccel initialisation returned error", "Failed setup for format cuda", "Device creation failed", "Hardware device setup failed")

    def __init__(self, url, fps):
        self.fps = fps
        self.proc = None
        self.error = ""
        self.errors = []
        self.got_frame = False
        self.hw_failed = ""
        self.gpu_pid = None  # this ffmpeg's process ID as the GPU driver reports it
        rtsp = ["-rtsp_transport", "tcp"] if url.startswith("rtsp") else []
        try:
            probe = subprocess.run(["ffprobe", "-v", "error", *rtsp, "-select_streams", "v:0",
                                    "-show_entries", "stream=width,height", "-of", "csv=p=0", url],
                                   capture_output=True, text=True, timeout=20)
            src_w, src_h = (int(x) for x in probe.stdout.strip().splitlines()[0].split(",")[:2])
        except (OSError, subprocess.SubprocessError, ValueError, IndexError):
            self.error = "cannot open the stream (camera offline?)"
            return
        self.w, self.h = frame_size(src_w, src_h)
        if type(self).GPU_SCALE is None:
            type(self).GPU_SCALE = bool(self.HWACCEL) and has_filter("scale_cuda")
        if self.GPU_SCALE:
            # Frames stay on the GPU until shrunk (8-bit NV12 also for 10-bit video).
            hw = [*self.HWACCEL, "-hwaccel_output_format", "cuda"]
            vf = f"fps={max(1, fps)},scale_cuda={self.w}:{self.h}:format=nv12,hwdownload,format=nv12"
        else:
            hw, vf = self.HWACCEL, f"fps={max(1, fps)},scale={self.w}:{self.h}"
        self.shrunk = (self.w, self.h) != (src_w, src_h)
        cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "warning", *hw, *rtsp,
               "-i", url, "-an", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"]
        if self.HWACCEL and shutil.which("nvidia-smi"):
            with GPU_START_LOCK:
                before = gpu_pids()
                self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                if before is not None:
                    self.gpu_pid = self._learn_gpu_pid(before)
        else:
            self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        threading.Thread(target=self._stderr, daemon=True).start()
        self.started = time.monotonic()

    def _learn_gpu_pid(self, before):
        return learn_gpu_pid(before, self.proc.pid, running=lambda: self.proc.poll() is None)

    def _stderr(self):
        for line in self.proc.stderr:  # keep the last lines for the reason of a failure
            text = line.decode(errors="replace").strip()
            self.errors = (self.errors + [text])[-5:]
            if not self.hw_failed and any(k in text for k in self.HW_FAILED):
                self.hw_failed = text

    def opened(self):
        return self.proc is not None

    def read(self, fps, stop):
        if fps != self.fps:
            return None  # a new FPS: open again
        size = self.w * self.h * 3
        timer = None
        if not self.got_frame:  # a GPU that cannot decode often just hangs: stop waiting
            timer = threading.Timer(self.FIRST_FRAME_SEC, self.proc.kill)
            timer.start()
        buf = bytearray(size)  # writable: the snapshot draws on the frame
        try:
            n = self.proc.stdout.readinto(buf)
        finally:
            if timer:
                timer.cancel()
        if n < size or self.hw_failed:
            return None
        self.got_frame = True
        return np.frombuffer(buf, np.uint8).reshape(self.h, self.w, 3)

    def failed(self):
        """Why GPU decoding does not work here, or "" (the stream itself may just have stopped)."""
        if self.hw_failed:
            return self.hw_failed
        return "" if self.got_frame else self.reason()

    def reason(self):
        said = " / ".join(e for e in self.errors if e)
        return f"no picture in {self.FIRST_FRAME_SEC} s" + (f"; ffmpeg: {said}" if said else " (ffmpeg gave no message)")

    def cpu_seconds(self):
        """CPU time ffmpeg used so far (reading, decoding, converting), or None."""
        try:
            with open(f"/proc/{self.proc.pid}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")  # utime + stime
        except (OSError, ValueError, IndexError, AttributeError):
            return None

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            try:
                self.proc.wait(5)
            except subprocess.SubprocessError:
                pass


class FfmpegCpuVideo(GpuVideo):
    """The same ffmpeg pipe, decoding and shrinking on the CPU (the GPU image has ffmpeg):
    its CPU use can be measured per camera, unlike OpenCV's decoding threads."""

    decoder = "cpu"
    HWACCEL = []
    GPU_SCALE = False


class CameraWorker(threading.Thread):
    def __init__(self, cam, app):
        super().__init__(daemon=True, name=f"cam-{cam['cameraId']}")
        self.cam = cam
        self.app = app
        self.stop_event = threading.Event()
        self.state, self.error, self.rate = "starting", "", 0.0
        self.decoder, self.decode_error = "", ""  # "gpu"/"cpu"; why GPU decoding is not used
        self.gpu_failures, self.gpu_retry_at = 0, 0.0  # failures in a row; when to try the GPU again
        self.video = None
        self.read_cpu, self.read_sample = None, None  # % of one core; (pid, time, cpu seconds)

    def stop(self):
        self.stop_event.set()
        v = self.video
        if v is not None and isinstance(v, GpuVideo):
            v.close()  # a blocked read returns at once

    def gpu_pid(self):
        v = self.video
        return v.gpu_pid if isinstance(v, GpuVideo) and v.decoder == "gpu" else None

    def status(self, gpu_use=None):
        """gpu_use: {pid: {"sm", "dec"}} from nvidia-smi pmon, for this camera's GPU use."""
        self.measure_read_cpu()
        pid = self.gpu_pid()
        read_gpu = (gpu_use or {}).get(pid, {"fb": 0, "sm": None, "dec": None}) if pid and gpu_use is not None else None
        return {"state": self.state, "error": self.error, "fps": round(self.rate, 1), "decoder": self.decoder, "decodeError": self.decode_error,
                "gpuRetryIn": max(0, round(self.gpu_retry_at - time.monotonic())) if self.decode_error else None,
                "readCpu": self.read_cpu, "readGpu": read_gpu}

    def measure_read_cpu(self, clock=time.monotonic):
        """CPU of reading and decoding this camera's stream (ffmpeg only), % of one core,
        between two status reports."""
        v = self.video
        used = v.cpu_seconds() if isinstance(v, GpuVideo) else None
        if used is None:
            self.read_cpu, self.read_sample = None, None
            return
        now = clock()
        last, self.read_sample = self.read_sample, (v.proc.pid, now, used)
        if last and last[0] == v.proc.pid and now > last[1]:
            self.read_cpu = round(max(0.0, (used - last[2]) / (now - last[1]) * 100), 1)

    def want_gpu_decoding(self, now=None):
        m = self.app.model
        retry = not self.decode_error or (time.monotonic() if now is None else now) >= self.gpu_retry_at
        return bool(m is not None and m.on_gpu and self.app.hw_decode and retry)

    def gpu_failed(self, reason, now=None):
        """GPU decoding failed: decode on the CPU, and try the GPU again later."""
        self.gpu_failures += 1
        wait = min(3600, GPU_RETRY_SEC * 2 ** (self.gpu_failures - 1))
        self.decode_error, self.gpu_retry_at = reason[:300], (time.monotonic() if now is None else now) + wait
        log.warning("%s: GPU video decoding failed (%s); decoding on the CPU, GPU again in %d min", self.cam["name"], self.decode_error, wait // 60)

    def gpu_works(self):
        if self.decode_error:
            log.info("%s: GPU video decoding works again", self.cam["name"])
        self.decode_error, self.gpu_failures = "", 0

    def run(self):
        backoff = 2
        url = f"{RTSP_BASE}/{self.cam['path']}"
        while not self.stop_event.is_set():
            self.state, self.error = "connecting", ""
            gpu = self.want_gpu_decoding()
            video = self.video = GpuVideo(url, self.app.fps) if gpu else FfmpegCpuVideo(url, self.app.fps) if self.app.ffmpeg else CpuVideo(url)
            if not video.opened():
                self.state, self.error = "error", getattr(video, "error", "") or "cannot open the stream (camera offline?)"
                video.close()
                self.stop_event.wait(backoff)
                backoff = min(60, backoff * 2)
                continue
            backoff = 2
            self.state, self.decoder = "running", video.decoder
            analyzer = Analyzer(self.app.model, self.cam["minConfidence"], vehicles=bool(self.cam.get("vehicles")), areas=bool(self.cam.get("areas")))
            done, since = 0, time.monotonic()
            retry_gpu = False
            while not self.stop_event.is_set():
                frame = video.read(self.app.fps, self.stop_event)
                if frame is None:
                    if gpu and video.fps != self.app.fps:
                        pass  # a new FPS: open again
                    elif gpu and video.failed() and not self.stop_event.is_set():
                        self.gpu_failed(video.failed())  # use the CPU for now
                    else:
                        self.state, self.error = "error", "the stream stopped"
                    break
                frame = orient(frame, self.cam.get("rotation"), self.cam.get("mirror"))
                now = time.monotonic()
                if gpu and self.decode_error:
                    self.gpu_works()
                if not gpu and self.decode_error and self.want_gpu_decoding(now):
                    retry_gpu = True
                    break  # time to try the GPU again
                analyzer.model = self.app.model  # follows a CPU/GPU switch
                if analyzer.model is None or self.stop_event.is_set():
                    break  # detection turned off while this frame was read
                if gpu and not analyzer.model.on_gpu:
                    break  # the AI moved to the CPU: decode on the CPU too
                try:
                    hit = analyzer.analyse(frame)
                except Exception as e:  # noqa: BLE001 - keep the camera running
                    log.warning("%s: analysis failed: %s", self.cam["name"], e)
                    hit = None
                done += 1
                if now - since >= 10:
                    self.rate, done, since = done / (now - since), 0, now
                if hit:
                    confidence, box, persons, vehicles = hit
                    log.info("%s: %d person(s), %d vehicle(s)", self.cam["name"], len(persons), len(vehicles))
                    try:
                        self.app.send_event(self.cam["cameraId"], confidence, snapshot_jpeg(frame, box, persons, self.cam.get("zones") or (), vehicles),
                                            persons_json(persons, frame.shape), persons_json(vehicles, frame.shape))
                    except Exception as e:  # noqa: BLE001 - keep the camera running
                        log.warning("%s: event not sent: %s", self.cam["name"], e)
            video.close()
            self.video = None
            if (self.decode_error and gpu) or retry_gpu:
                continue  # straight to the CPU, or back to the GPU
            self.stop_event.wait(2)
        self.state = "stopped"


# ---------- the portal ----------
def portal(path, body, timeout=10):
    req = urllib.request.Request(
        PORTAL_URL + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json", "x-requested-with": "camwall", "authorization": f"Bearer {TOKEN}"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


class App:
    def __init__(self):
        self.model = None
        self.processor = None
        self.model_name = None  # "standard" or "large" 
        self.fps = 2
        self.workers = {}
        self.model_error = ""
        self.gpu = None  # (available, name), probed once
        self.cpu_meter = CpuMeter()
        self.hw_decode = hw_decode_available()
        self.ffmpeg = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))  # GPU image only
        self.ai_gpu_pid = None  # this process's ID as the GPU driver reports it (learned once)

    def send_event(self, camera_id, confidence, jpeg, persons=(), vehicles=()):
        body = {"cameraId": camera_id, "confidence": round(float(confidence), 3), "persons": list(persons), "vehicles": list(vehicles)}
        if jpeg:
            body["jpeg"] = base64.b64encode(jpeg).decode()
        try:
            portal("/api/internal/detector/events", body)
        except (urllib.error.URLError, OSError, ValueError, TypeError) as e:
            log.warning("could not report to the portal: %s", e)

    def status(self):
        m = self.model
        if self.gpu is None:
            self.gpu = gpu_probe()
        # Per process GPU use: one nvidia-smi pmon (about 1 s) while the AI or a camera uses the GPU.
        known = (self.ai_on_gpu() and self.ai_gpu_pid is not None) or any(w.gpu_pid() for w in self.workers.values())
        gpu_use = gpu_process_usage() if known else None
        return {
            "device": m.device if m else "",
            "processor": self.processor or "",  # the choice applied (cpu/gpu), "" when no model
            "model": self.model_name or "",
            "gpuAvailable": self.gpu[0],
            "gpuName": self.gpu[1],
            "gpuError": (m.gpu_error if m else "") or self.model_error,
            "cameras": self.camera_status(gpu_use),
            **self.usage(gpu_use),
        }

    def load_model(self, path, processor, make=None):
        """The model; the first time it goes on the GPU, also learn this process's GPU ID
        (the CUDA context starts with the first run, so run it once)."""
        make = make or PersonModel
        if processor != "gpu" or self.ai_gpu_pid is not None or not shutil.which("nvidia-smi"):
            return make(path, processor)
        with GPU_START_LOCK:
            before = gpu_pids()
            model = make(path, processor)
            if model.on_gpu and before is not None:
                model.detect(np.zeros((480, 640, 3), np.uint8))
                self.ai_gpu_pid = learn_gpu_pid(before, os.getpid(), wait=5)
        return model

    def ai_on_gpu(self):
        return self.model is not None and self.model.on_gpu

    def camera_status(self, gpu_use):
        return {cid: w.status(gpu_use) for cid, w in self.workers.items()}

    def usage(self, gpu_use=None):
        """CPU (% of one core, and the cores allowed) and, on the GPU, the card's use and
        the AI model's own use (sm %, memory MB) when its GPU process is known."""
        out = {"cpuPercent": self.cpu_meter.read(), "cpuLimit": cpu_limit(), "cpuCount": os.cpu_count() or 1}  # the limit can change live
        g = gpu_usage() if self.ai_on_gpu() else None
        if g:
            out.update(gpuPercent=g[0], gpuMemUsed=g[1], gpuMemTotal=g[2])
            if g[3] is not None:
                out.update(gpuDecPercent=g[3])
        if self.ai_on_gpu() and gpu_use is not None and self.ai_gpu_pid is not None:
            ai = gpu_use.get(self.ai_gpu_pid, {"fb": 0, "sm": None})
            out.update(aiGpuMem=ai["fb"])
            if ai["sm"] is not None:
                out.update(aiGpuPercent=ai["sm"])
        return out

    def apply(self, conf):
        """Start/stop cameras and (re)load the model. True when the model changed."""
        before = self.model
        cams = {c["cameraId"]: c for c in conf.get("cameras", [])} if conf.get("enabled") else {}
        self.fps = int(conf.get("fps") or 2)
        processor = conf.get("processor") or "cpu"
        name = conf.get("model") if conf.get("model") in MODELS else "standard"
        if cams and (self.model is None or processor != self.processor or name != self.model_name):
            try:
                self.model = self.load_model(os.path.join(MODEL_DIR, MODELS[name]), processor)
                self.processor, self.model_name, self.model_error = processor, name, ""
                log.info("AI processing on %s, %s model%s", self.model.device, name, f" ({self.model.gpu_error})" if self.model.gpu_error else "")
            except Exception as e:  # noqa: BLE001 - report it to the portal
                self.model_error = f"the person model could not start: {e}"
                log.error(self.model_error)
                cams = {}
        for cid in list(self.workers):
            w = self.workers[cid]
            if cid not in cams or cams[cid] != w.cam:
                w.stop()
                del self.workers[cid]
                if cid not in cams:
                    log.info("stopped watching %s", w.cam["name"])
        if not cams and self.model is not None:
            self.model = None  # detection off: free the memory (and the GPU)
            self.processor = self.model_name = None
        for cid, cam in cams.items():
            if cid not in self.workers:
                w = CameraWorker(cam, self)
                self.workers[cid] = w
                w.start()
                log.info("watching %s", cam["name"])
        return self.model is not before

    def run(self):
        if len(TOKEN) < 16:
            raise SystemExit("DETECTOR_TOKEN is missing (scripts/remote-deploy.sh creates it in .env)")
        log.info("detector started; portal %s", PORTAL_URL)
        while True:
            changed = False
            try:
                changed = self.apply(portal("/api/internal/detector/config", self.status()))
            except (urllib.error.URLError, OSError, ValueError) as e:
                log.warning("portal not reachable: %s", e)
            time.sleep(0.2 if changed else POLL_SECONDS)  # report a new CPU/GPU choice at once


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    App().run()
