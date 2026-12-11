import { describe, expect, it } from "vitest";
import { MAX_AHEAD_S, newPosPredict, stepPosPredict, type PosSample } from "./posPredict";

const M = 111_320;
const sample = (seq: number, northM: number, alt = 100, vn = 10): PosSample => ({ seq, lat: 60 + northM / M, lon: 10, alt, vn, ve: 0, vd: 0 });
const north = (lat: number) => (lat - 60) * M;

describe("posPredict", () => {
  it("runs on with the velocity between samples, so every frame moves", () => {
    const p = newPosPredict();
    const s = sample(1, 0);
    const steps: number[] = [];
    for (let f = 0; f <= 6; f++) steps.push(north(stepPosPredict(p, s, 0, f * 16, 0.016).lat));
    // 10 m/s for 16 ms frames: 0.16 m per frame, no steps and no pauses.
    for (let i = 1; i < steps.length; i++) expect(steps[i] - steps[i - 1]).toBeCloseTo(0.16, 3);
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
    const first = north(stepPosPredict(p, sample(2, 2, 100, 0), 100, 116, 0.016).lat);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(1);
    let last = first;
    for (let f = 2; f < 60; f++) last = north(stepPosPredict(p, sample(2, 2, 100, 0), 100, 100 + f * 16, 0.016).lat);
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
    const a = stepPosPredict(p, { ...sample(1, 0), vn: NaN, ve: undefined as never, vd: NaN }, 0, 300, 0.016);
    expect(north(a.lat)).toBeCloseTo(0, 6);
  });
});
