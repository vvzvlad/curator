// The audio of dictation: what the worklet does to the microphone's samples before they go
// to the service as PCM16 little-endian mono, and how the service's words become one text.
// Plain functions and classes, so tests run them without an audio context.

// The rate the service takes.
export const VOICE_RATE = 16000;

// The length of the frames the service gets, in seconds.
export const FRAME_SECONDS = 0.1;

// A streaming resampler from `from` Hz to `to` Hz: each output sample is the mean of the
// input over the span it stands for (the input taken as steps), which also low-passes a
// downsampling. Input comes in chunks of any size; the output carries on across them.
export class Resampler {
  constructor(from, to) {
    this.span = from / to;
    this.sum = 0;
    this.filled = 0;
  }

  // The output samples this chunk completes.
  push(input) {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      let left = 1;
      while (left > 1e-9) {
        const take = Math.min(left, this.span - this.filled);
        this.sum += input[i] * take;
        this.filled += take;
        left -= take;
        if (this.filled >= this.span - 1e-9) {
          out.push(this.sum / this.span);
          this.sum = 0;
          this.filled = 0;
        }
      }
    }
    return out;
  }
}

// Float samples (-1..1, clamped) as PCM16 little-endian bytes.
export function pcm16le(samples) {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, Math.round(x < 0 ? x * 32768 : x * 32767), true);
  }
  return buf;
}

// The words heard so far: the completed items and the deltas of the ones still being said,
// in the order the items came.
export class Transcript {
  constructor() {
    this.items = new Map();
  }

  delta(item, text) {
    this.items.set(item, (this.items.get(item) ?? "") + text);
  }

  // The whole text of the item, replacing its deltas.
  completed(item, text) {
    this.items.set(item, text);
  }

  // The text of the items, one space between the ones that do not part with their own.
  text() {
    let out = "";
    for (const t of this.items.values()) {
      if (t === "") continue;
      out += out === "" || /\s$/.test(out) || /^\s/.test(t) ? t : ` ${t}`;
    }
    return out;
  }
}
