import { describe, expect, it } from "vitest";
import { UgvTestTracker, ugvMotorOutputs } from "./ugvMotorTest";

const p = (fns: Record<number, number>) => Object.fromEntries(Object.entries(fns).map(([n, v]) => [`SERVO${n}_FUNCTION`, { value: v }]));

describe("ugvMotorOutputs", () => {
  it("skid steering: throttle left and right only", () => {
    expect(ugvMotorOutputs(p({ 1: 73, 2: 0, 3: 74, 4: 0 }))).toEqual([
      { test: 3, name: "throttleLeft", servos: [1] },
      { test: 4, name: "throttleRight", servos: [3] },
    ]);
  });

  it("Ackermann: throttle and steering", () => {
    expect(ugvMotorOutputs(p({ 1: 26, 3: 70 }))).toEqual([
      { test: 1, name: "throttle", servos: [3] },
      { test: 2, name: "steering", servos: [1] },
    ]);
  });

  it("omni: Motor 1-4", () => {
    expect(ugvMotorOutputs(p({ 1: 33, 2: 34, 3: 35, 4: 36 })).map((o) => [o.test, o.name])).toEqual([
      [1, "motor"],
      [2, "motor"],
      [3, "motor"],
      [4, "motor"],
    ]);
  });

  it("an output on two servos lists both; no mainsail; nothing without functions", () => {
    expect(ugvMotorOutputs(p({ 1: 73, 2: 73, 3: 74, 4: 74, 5: 89 }))).toEqual([
      { test: 3, name: "throttleLeft", servos: [1, 2] },
      { test: 4, name: "throttleRight", servos: [3, 4] },
    ]);
    expect(ugvMotorOutputs({})).toEqual([]);
  });
});

describe("UgvTestTracker", () => {
  it("nothing to stop before a test, after a refused one, or once it ended", () => {
    const tr = new UgvTestTracker();
    expect(tr.running(0)).toBeNull();
    const a = tr.start(1, 2, 0);
    expect(tr.running(500)).toEqual(a);
    tr.failed(a.id);
    expect(tr.running(500)).toBeNull();
    const b = tr.start(1, 2, 1000);
    expect(tr.running(3900)?.sysid).toBe(1);
    // Ended by itself (2 s and the slack): a rover armed later is left alone.
    expect(tr.running(4000)).toBeNull();
    expect(tr.running(1500)).toBeNull();
    tr.failed(b.id);
    expect(tr.running(1500)).toBeNull();
  });

  it("a stopped test is forgotten; an older start's answer doesn't clear a newer test", () => {
    const tr = new UgvTestTracker();
    const a = tr.start(1, 5, 0);
    const b = tr.start(1, 5, 100);
    tr.failed(a.id);
    expect(tr.running(200)).toEqual(b);
    tr.stopped(b.id);
    expect(tr.running(200)).toBeNull();
  });
});
