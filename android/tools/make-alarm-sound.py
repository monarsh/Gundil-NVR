"""Makes the app's own alarm notification sound: a low-high-low-high warning tone
of bell notes (B5, E6), 1.7 s. Writes a 16-bit mono WAV; then make the OGG:
  python3 android/tools/make-alarm-sound.py /tmp/alarm.wav
  ffmpeg -y -i /tmp/alarm.wav -c:a libvorbis -q:a 4 android/app/src/main/res/raw/gundil_alarm.ogg
"""
import sys
import wave

import numpy as np

R = 44100


def bell(f, dur, decay):
    t = np.arange(int(R * dur)) / R
    partials = [(1, 1), (2.0, .45), (3.01, .25), (4.2, .12), (5.4, .06)]
    s = sum(a * np.sin(2 * np.pi * f * m * t) * np.exp(-decay * m ** 0.5 * t) for m, a in partials)
    return s * np.minimum(1, t / 0.004)  # 4 ms attack: no click


track = np.zeros(int(R * 1.7))
for i, f in enumerate([987.8, 1318.5, 987.8, 1318.5]):
    n = bell(f, 0.9, 6)
    at = int(i * 0.2 * R)
    track[at:at + len(n)] += n[:len(track) - at]
track = track / np.max(np.abs(track)) * 0.85
with wave.open(sys.argv[1], "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(R)
    w.writeframes((track * 32767).astype("<i2").tobytes())
