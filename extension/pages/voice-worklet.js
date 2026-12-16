// The audio worklet of dictation, a file of its own: the extension pages' CSP allows
// worklets only as same-origin files. It resamples the microphone from the context's rate to
// the service's and posts ~100 ms of PCM16 little-endian at a time (an ArrayBuffer). On any
// message it posts what is left, then the string `flushed`.

import { FRAME_SECONDS, Resampler, pcm16le } from "./voice-dsp.js";

// `sampleRate`, `AudioWorkletProcessor` and `registerProcessor` are globals of the worklet scope.
class VoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const rate = options.processorOptions.rate;
    this.resampler = new Resampler(sampleRate, rate);
    this.size = Math.round(rate * FRAME_SECONDS);
    this.pending = [];
    this.port.onmessage = () => {
      if (this.pending.length > 0) this.post(this.pending.length);
      this.port.postMessage("flushed");
    };
  }

  post(n) {
    const buf = pcm16le(this.pending.splice(0, n));
    this.port.postMessage(buf, [buf]);
  }

  process(inputs) {
    const mono = inputs[0]?.[0];
    if (mono) {
      for (const x of this.resampler.push(mono)) this.pending.push(x);
      while (this.pending.length >= this.size) this.post(this.size);
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
