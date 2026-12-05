"""Download the person models at pinned versions and check their SHA-256.

YOLOX (Megvii, Apache License 2.0), COCO classes:
  yolox_nano.onnx  "standard" model, 416x416 input
  yolox_s.onnx     "large" model, 640x640 input (smaller and farther people)
Usage: python fetch_model.py OUTDIR
"""
import hashlib
import os
import sys
import urllib.request

BASE = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/"
MODELS = {
    "yolox_nano.onnx": "c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d",
    "yolox_s.onnx": "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063",
}


def fetch(out_dir, name, sha256):
    path = os.path.join(out_dir, name)
    if os.path.exists(path) and hashlib.sha256(open(path, "rb").read()).hexdigest() == sha256:
        return
    data = urllib.request.urlopen(BASE + name, timeout=300).read()
    got = hashlib.sha256(data).hexdigest()
    if got != sha256:
        sys.exit(f"checksum mismatch for {BASE + name} (got {got})")
    with open(path, "wb") as fh:
        fh.write(data)
    print(f"model ready: {path}")


def main(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for name, sha256 in MODELS.items():
        fetch(out_dir, name, sha256)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "model")
