import { describe, expect, it } from "vitest";
import {
  MAX_AHEAD_S,
  newPosPredict,
  stepPosPredict,
  type PosSample,
} from "./posPredict";

const M = 111_320;
const sample = (
  seq: number,
  northM: number,
  alt = 100,
  vn = 10,
): PosSample => ({ seq, lat: 60 + northM / M, lon: 10, alt, vn, ve: 0, vd: 0 });
const north = (lat: number) => (lat - 60) * M;

describe("posPredict", () => {
  it("runs on with the velocity between samples, so every frame moves", () => {
    const p = newPosPredict();
    const s = sample(1, 0);
    const steps: number[] = [];
    for (let f = 0; f <= 6; f++)
      steps.push(north(stepPosPredict(p, s, 0, f * 16, 0.016).lat));
    // 10 m/s for 16 ms frames: 0.16 m per frame, no steps and no pauses.
    for (let i = 1; i < steps.length; i++)
      expect(steps[i] - steps[i - 1]).toBeCloseTo(0.16, 3);
  });

  it("stops running ahead when samples stop (lost link)", () => {
    const p = newPosPredict();
    const s = sample(1, 0);
    const a = stepPosPredict(p, s, 0, 2000, 0.016);
    expect(north(a.lat)).toBeCloseTo(10 * MAX_AHEAD_S, 3);
  });

  it("a sample that agrees with the guess moves nothing", () => {
    const p = newPosPredict();
    stepPosPredict(p, sample(1, 0), 0, 0, 0.016);
    const before = north(stepPosPredict(p, sample(1, 0), 0, 100, 0.016).lat); // 1 m on
    const after = north(stepPosPredict(p, sample(2, 1), 100, 100, 0).lat);
    expect(after).toBeCloseTo(before, 6);
  });

  it("a sample off the guess is closed gradually, not in one jump", () => {
    const p = newPosPredict();
    stepPosPredict(p, sample(1, 0, 100, 0), 0, 0, 0.016);
    // The vehicle was really 2 m further on.
    const first = north(
      stepPosPredict(p, sample(2, 2, 100, 0), 100, 116, 0.016).lat,
    );
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(1);
    let last = first;
    for (let f = 2; f < 60; f++)
      last = north(
        stepPosPredict(p, sample(2, 2, 100, 0), 100, 100 + f * 16, 0.016).lat,
      );
    expect(last).toBeCloseTo(2, 2);
  });

  it("takes a big jump at once", () => {
    const p = newPosPredict();
    stepPosPredict(p, sample(1, 0, 100, 0), 0, 0, 0.016);
    const a = stepPosPredict(p, sample(2, 500, 100, 0), 100, 116, 0.016);
    expect(north(a.lat)).toBeCloseTo(500, 3);
  });

  it("altitude follows the climb rate and its own updates", () => {
    const p = newPosPredict();
    const s = { ...sample(1, 0, 100, 0), vd: -2 };
    expect(stepPosPredict(p, s, 0, 250, 0.016).alt).toBeCloseTo(100.5, 3);
    // A new altitude without a new position sample.
    const a = stepPosPredict(p, { ...s, alt: 100.5 }, 250, 250, 0);
    expect(a.alt).toBeCloseTo(100.5, 3);
  });

  it("survives missing velocities", () => {
    const p = newPosPredict();
    const a = stepPosPredict(
      p,
      { ...sample(1, 0), vn: NaN, ve: undefined as never, vd: NaN },
      0,
      300,
      0.016,
    );
    expect(north(a.lat)).toBeCloseTo(0, 6);
  });

  it("steady samples arriving between display frames give even frame steps", () => {
    // 10 m/s, samples at 20 Hz (every 50 ms, at odd times), drawn at 60 Hz.
    const p = newPosPredict();
    let seq = 0;
    let at = 3;
    const out: number[] = [];
    for (let f = 0; f < 120; f++) {
      const now = f * (1000 / 60);
      while (at + 50 <= now) {
        at += 50;
        seq++;
      }
      out.push(
        north(
          stepPosPredict(p, sample(seq, (at - 3) / 100), at, now, 1 / 60).lat,
        ),
      );
    }
    for (let i = 10; i < out.length; i++)
      expect(out[i] - out[i - 1]).toBeCloseTo(10 / 60, 4);
  });

  it("a climb starting after level flight doesn't jump", () => {
    const p = newPosPredict();
    const level = { ...sample(1, 0, 100, 0), vd: 0 };
    stepPosPredict(p, level, 0, 0, 0);
    // The altitude stays 100 for a long while (no new altitude samples) ...
    expect(stepPosPredict(p, level, 0, 2000, 0.016).alt).toBeCloseTo(100, 6);
    // ... then the velocity says climbing 2 m/s: start from 100, not from where
    // the old altitude sample's time would put it.
    const a = stepPosPredict(
      p,
      { ...level, seq: 2, vd: -2 },
      2000,
      2000,
      0.016,
    );
    expect(a.alt).toBeCloseTo(100, 3);
    const b = stepPosPredict(
      p,
      { ...level, seq: 2, vd: -2 },
      2000,
      2100,
      0.016,
    );
    expect(b.alt).toBeCloseTo(100.2, 3);
  });

  it("altitude and climb rate arriving apart give even steps in a steady climb", () => {
    // Climbing 3 m/s; altitude every 50 ms at 20 ms past, velocity every 50 ms at 40 ms past.
    const p = newPosPredict();
    const alt = (ms: number) => 100 + (3 * ms) / 1000;
    let altAt = 20;
    let seq = 0;
    let velAt = 40;
    const out: number[] = [];
    for (let f = 0; f < 120; f++) {
      const now = 60 + f * (1000 / 60);
      while (altAt + 50 <= now) altAt += 50;
      while (velAt + 50 <= now) {
        velAt += 50;
        seq++;
      }
      const at = Math.max(altAt, velAt);
      out.push(
        stepPosPredict(
          p,
          { seq, lat: 60, lon: 10, alt: alt(altAt), vn: 0, ve: 0, vd: -3 },
          at,
          now,
          1 / 60,
        ).alt,
      );
    }
    // After the first samples (seeded mid-interval) have settled.
    for (let i = 60; i < out.length; i++)
      expect(out[i] - out[i - 1]).toBeCloseTo(3 / 60, 4);
  });
});
