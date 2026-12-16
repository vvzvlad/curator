import { describe, it, expect } from "vitest";
import { Resampler, Transcript, pcm16le, FRAME_SECONDS, VOICE_RATE } from "../pages/voice-dsp.js";

describe("voice-dsp (pages/voice-dsp.js)", () => {
  it("resamples 48k to 16k by the mean of each three input samples, across chunk borders", () => {
    const r = new Resampler(48000, 16000);
    const out = [...r.push([0, 0, 3, 3]), ...r.push([3, 6, 6, 6])];
    expect(out).toHaveLength(2);
    expect(out[0]).toBeCloseTo(1);
    expect(out[1]).toBeCloseTo(4);
  });

  it("keeps the output rate: one second in, one second out", () => {
    const out = new Resampler(44100, VOICE_RATE).push(new Float32Array(44100));
    expect(Math.abs(out.length - VOICE_RATE)).toBeLessThanOrEqual(1);
    expect(Math.round(VOICE_RATE * FRAME_SECONDS)).toBe(1600);
  });

  it("encodes PCM16 little-endian, clamping out-of-range samples", () => {
    const bytes = new Uint8Array(pcm16le([0, 1, -1, 2, -2, 0.5]));
    expect([...bytes]).toEqual([0, 0, 0xff, 0x7f, 0x00, 0x80, 0xff, 0x7f, 0x00, 0x80, 0x00, 0x40]);
  });

  it("joins items in order, with a space only where neither side has one", () => {
    const t = new Transcript();
    t.delta("a", "привет");
    t.delta("b", "мир");
    expect(t.text()).toBe("привет мир");
    t.delta("a", ", ");
    expect(t.text()).toBe("привет, мир");
  });

  it("a completed item replaces its deltas", () => {
    const t = new Transcript();
    t.delta("a", "превед");
    t.delta("b", "мир");
    t.completed("a", "привет");
    expect(t.text()).toBe("привет мир");
  });
});
