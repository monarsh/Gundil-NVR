'use strict';
// Two-way audio: the microphone as G.711 A-law, 8 kHz, mono (what a Tapo
// camera's speaker takes). Runs in the audio thread; posts 20 ms chunks
// (160 bytes) to the page.
const SEG_END = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];
function alaw(pcm) {
  let v = pcm >> 3; // 13 bit
  let mask;
  if (v >= 0) mask = 0xd5; else { mask = 0x55; v = -v - 1; }
  let seg = 0;
  while (seg < 8 && v > SEG_END[seg]) seg++;
  if (seg >= 8) return 0x7f ^ mask;
  return ((seg << 4) | (seg < 2 ? (v >> 1) & 0x0f : (v >> seg) & 0x0f)) ^ mask;
}

class TalkEncoder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 8000; // input samples per output sample
    this.pos = 0; // input samples into the current output sample
    this.sum = 0;
    this.n = 0;
    this.out = new Uint8Array(160);
    this.fill = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      // Average the input samples of each output sample: a simple low-pass.
      this.sum += ch[i];
      this.n++;
      this.pos++;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        const s = Math.max(-1, Math.min(1, this.sum / this.n));
        this.sum = 0;
        this.n = 0;
        this.out[this.fill++] = alaw(Math.round(s * 32767));
        if (this.fill === this.out.length) {
          this.port.postMessage(this.out.slice());
          this.fill = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('talk-encoder', TalkEncoder);
