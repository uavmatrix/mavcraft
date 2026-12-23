import { describe, expect, it } from "vitest";
import { Sharpness, WORST } from "./sharpness";

/** Draws for `s` seconds, `ms` a frame. */
const run = (q: Sharpness, s: number, ms: number) => {
  for (let t = 0; t < s * 1000; t += ms) q.frame(ms);
};

describe("sharpness of the 3D view", () => {
  it("stays sharp while frames keep up, hitches and naps included", () => {
    const q = new Sharpness(22);
    for (let i = 0; i < 20; i++) {
      run(q, 2, 16.7);
      q.frame(400);
    }
    q.frame(3_600_000);
    run(q, 10, 16.7);
    expect(q.level).toBe(0);
  });

  it("gives up sharpness in steps while frames are slow, down to the last", () => {
    const q = new Sharpness(22);
    run(q, 2.1, 33);
    expect(q.level).toBe(1);
    run(q, 10, 33);
    expect(q.level).toBe(WORST);
  });

  it("notices a view that misses every other frame", () => {
    const q = new Sharpness(22);
    for (let i = 0; i < 100; i++) q.frame(i % 2 ? 33 : 16.7);
    expect(q.level).toBeGreaterThan(0);
  });

  it("notices very slow frames too", () => {
    const q = new Sharpness(45);
    run(q, 30, 3000);
    expect(q.level).toBeGreaterThan(0);
  });

  it("gets sharp again when there is room, one step at a time", () => {
    const q = new Sharpness(22);
    run(q, 5, 33);
    expect(q.level).toBe(WORST);
    run(q, 23, 16.7);
    expect(q.level).toBe(WORST - 1);
    run(q, 23, 16.7);
    expect(q.level).toBe(0);
  });

  it("tries ever more seldom when the sharper step is always too much", () => {
    const q = new Sharpness(22);
    let ups = 0;
    let was = 0;
    // A computer that keeps up only at the least sharp step, for an hour.
    for (let t = 0; t < 3_600_000; ) {
      const ms = q.level === WORST ? 16.7 : 33;
      q.frame(ms);
      if (q.level < was) ups++;
      was = q.level;
      t += ms;
    }
    expect(ups).toBeGreaterThan(3);
    expect(ups).toBeLessThan(12);
  });

  it("draws at the screen's own pixels at best, at CSS pixels at worst", () => {
    const q = new Sharpness(22);
    expect(q.scale(1)).toBe(1);
    expect(q.scale(1.5)).toBe(1);
    // Never more than two pixels per CSS pixel.
    expect(q.scale(3) * 3).toBeCloseTo(2);
    run(q, 10, 33);
    expect(q.scale(1)).toBe(1);
    expect(q.scale(1.5) * 1.5).toBeCloseTo(1);
    // A zoomed-out window has fewer pixels than CSS pixels already.
    expect(q.scale(0.8)).toBe(1);
  });
});
