import { describe, expect, it } from "vitest";
import { joinClips, resample, wav } from "./player";

describe("voice player", () => {
  it("resamples a core-decoded clip to the output rate, keeping its length in time", () => {
    const s = Float32Array.from({ length: 240 }, (_, i) => i / 240);
    const r = resample(s, 24000, 48000);
    expect(r.length).toBe(480);
    expect(r[2]).toBeCloseTo(s[1]);
    expect(resample(s, 48000, 48000)).toBe(s);
  });

  it("joins clips with a short gap into one 16-bit WAV", () => {
    const b = (n: number) => ({ length: n, getChannelData: () => new Float32Array(n).fill(0.5) });
    const j = joinClips([b(100), b(50)], 1000);
    expect(j.length).toBe(100 + 60 + 50);
    const w = new DataView(wav(j, 1000));
    expect(w.getUint32(24, true)).toBe(1000);
    expect(w.byteLength).toBe(44 + j.length * 2);
  });
});
