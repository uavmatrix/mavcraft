import { describe, expect, it } from "vitest";
import { blend, learnStep, newAcc, vehicleKey } from "./energyLearn";

const sample = (armed: boolean, alt: number, amps: number) => ({ armed, alt_rel: alt, groundspeed: 0, battery_current: amps });

describe("energy learning", () => {
  it("averages the current over a flight and reports it on landing", () => {
    const acc = newAcc("k");
    let now = 0;
    expect(learnStep(acc, sample(true, 0, 3), now)).toBeNull(); // armed on the ground: not counted
    for (let i = 0; i < 600; i++) {
      now += 200;
      expect(learnStep(acc, sample(true, 20, i < 300 ? 10 : 20), now)).toBeNull();
    }
    const avg = learnStep(acc, sample(true, 0.5, 3), now + 200);
    expect(avg).toBeCloseTo(15, 0);
    expect(acc.seconds).toBe(0);
  });

  it("skips flights under a minute and gaps in telemetry", () => {
    const acc = newAcc("k");
    learnStep(acc, sample(true, 10, 10), 0);
    learnStep(acc, sample(true, 10, 10), 30_000); // 30 s gap: not integrated
    learnStep(acc, sample(true, 10, 10), 30_200);
    expect(acc.seconds).toBeCloseTo(0.2);
    expect(learnStep(acc, sample(false, 0, 0), 31_000)).toBeNull();
  });

  it("blends new flights into the stored average", () => {
    const a = blend(undefined, 10, 300, 1);
    expect(a).toEqual({ amps: 10, flights: 1, seconds: 300, at: 1 });
    const b = blend(a, 20, 300, 2);
    expect(b.amps).toBeCloseTo(14);
    expect(b.flights).toBe(2);
  });

  it("keys by firmware, class and system id", () => {
    expect(vehicleKey({ firmware: "ardupilot", class: "copter", sysid: 2 })).toBe("ardupilot/copter/2");
  });
});
