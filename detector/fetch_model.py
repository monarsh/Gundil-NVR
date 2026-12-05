"""Download the person model at a pinned version and check its SHA-256.

YOLOX-Nano (Megvii, Apache License 2.0), COCO classes, 416x416 input.
Usage: python fetch_model.py OUTDIR
"""
import hashlib
import os
import sys
import urllib.request

URL = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx"
SHA256 = "c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d"


def main(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "yolox_nano.onnx")
    if os.path.exists(path) and hashlib.sha256(open(path, "rb").read()).hexdigest() == SHA256:
        return
    data = urllib.request.urlopen(URL, timeout=120).read()
    got = hashlib.sha256(data).hexdigest()
    if got != SHA256:
        sys.exit(f"checksum mismatch for {URL} (got {got})")
    with open(path, "wb") as fh:
        fh.write(data)
    print(f"model ready: {path}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "model")
