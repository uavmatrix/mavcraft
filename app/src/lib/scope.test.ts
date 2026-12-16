import { describe, expect, it } from "vitest";
import {
  envelope,
  feed,
  gapLimit,
  pidMaskBit,
  presetsFor,
  Ring,
  trackingRms,
} from "./scope";
import { colourSlots } from "../components/TuneGraph";

describe("Ring", () => {
  it("measures a stream's own interval, ignoring one late sample", () => {
    const r = new Ring(100);
    expect(r.interval()).toBeUndefined();
    // About 1 Hz with jitter, and one sample 1.6 s late.
    [0, 1.02, 1.98, 3.6, 4.6, 5.61, 6.6].forEach((t) => r.push(t, 1));
    expect(r.interval()).toBeCloseTo(1, 1);
    // A 1 Hz stream with jitter stays one line; a 3 s dropout breaks it.
    const gap = gapLimit(r.interval());
    expect(1.6).toBeLessThan(gap);
    expect(3.5).toBeGreaterThan(gap);
    // Fast streams keep the one-second break.
    expect(gapLimit(0.04)).toBe(1);
    expect(gapLimit(undefined)).toBe(1);
  });

  it("keeps the newest samples in order", () => {
    const r = new Ring(4);
    for (let i = 0; i < 6; i++) r.push(i, i * 10);
    expect(r.size).toBe(4);
    expect([0, 1, 2, 3].map((i) => r.t[r.at(i)])).toEqual([2, 3, 4, 5]);
    expect(r.last()).toBe(50);
    expect(r.lowerBound(3.5)).toBe(2);
    expect(r.nearest(3.4, 1)).toBe(30);
    expect(r.nearest(10, 1)).toBeUndefined();
    r.clear();
    expect(r.size).toBe(0);
  });

  it("feeds flat batches with a scale", () => {
    const r = new Ring(10);
    feed(r, [0, 1, 0.5, 2], 10);
    expect(r.size).toBe(2);
    expect(r.last()).toBe(20);
  });
});

describe("graph maths", () => {
  it("tracking error is zero when actual follows target", () => {
    const a = new Ring(100);
    const b = new Ring(100);
    for (let i = 0; i < 50; i++) {
      a.push(i * 0.02, Math.sin(i));
      b.push(i * 0.02, Math.sin(i));
    }
    expect(trackingRms(a, b, 0, 1)).toBeCloseTo(0);
    const c = new Ring(100);
    for (let i = 0; i < 50; i++) c.push(i * 0.02, Math.sin(i) + 2);
    expect(trackingRms(a, c, 0, 1)).toBeCloseTo(2);
  });

  it("envelope keeps min and max per column", () => {
    const r = new Ring(100);
    for (let i = 0; i < 100; i++) r.push(i / 100, i % 2 ? 5 : -5);
    const out = new Float32Array(8);
    expect(envelope(r, 0, 1, 4, out)).toBeGreaterThanOrEqual(99);
    expect(Array.from(out)).toEqual([-5, 5, -5, 5, -5, 5, -5, 5]);
  });

  it("targets share their follower's colour", () => {
    expect(
      colourSlots([
        { key: "a", target: true },
        { key: "b" },
        { key: "c", target: true },
        { key: "d" },
      ]),
    ).toEqual([0, 0, 1, 1]);
    expect(colourSlots([{ key: "a" }, { key: "b" }, { key: "c" }])).toEqual([
      0, 1, 2,
    ]);
  });
});

describe("presets", () => {
  it("fit the vehicle", () => {
    const copter = presetsFor("ardupilot", "copter").map((p) => p.id);
    expect(copter).toContain("rollRate");
    expect(copter).not.toContain("steer");
    expect(copter).not.toContain("px4Rates");
    const rover = presetsFor("ardupilot", "rover").map((p) => p.id);
    expect(rover).toContain("steer");
    expect(rover).not.toContain("rollRate");
    expect(presetsFor("px4", "copter").map((p) => p.id)).toContain("px4Rates");
  });

  it("GCS_PID_MASK bits per vehicle", () => {
    expect(pidMaskBit("roll", "copter")).toBe(0);
    expect(pidMaskBit("accz", "copter")).toBe(3);
    expect(pidMaskBit("steer", "rover")).toBe(0);
    expect(pidMaskBit("roll", "rover")).toBe(-1);
  });
});
