import { describe, expect, it } from "vitest";
import type { SubTelemetry, Telemetry } from "./core";
import { DIVE_SPAN_S, diveCardShown, floorDepth, fmtClock, fmtTurns, graphRange, lightsLevel, nextTarget, noLights, pushSample, subOf } from "./sub";

const sub = (p: Partial<SubTelemetry> = {}): SubTelemetry =>
  ({ depth: 3, has_depth: true, target_depth: 0, has_target: false, bottom: 0, has_bottom: false, ...p }) as SubTelemetry;

describe("sub helpers", () => {
  it("subOf only for an ArduSub", () => {
    const s = sub();
    expect(subOf({ class: "sub", firmware: "ardupilot", sub: s } as unknown as Telemetry)).toBe(s);
    expect(subOf({ class: "sub", firmware: "px4", sub: s } as unknown as Telemetry)).toBeNull();
    expect(subOf({ class: "copter", firmware: "ardupilot", sub: s } as unknown as Telemetry)).toBeNull();
    expect(subOf(null)).toBeNull();
  });

  it("the Dive card shows with a sub or before any vehicle, not over another kind", () => {
    expect(diveCardShown(null)).toBe(true);
    expect(diveCardShown({ class: null } as unknown as Telemetry)).toBe(true);
    expect(diveCardShown({ class: "sub", firmware: "ardupilot", sub: sub() } as unknown as Telemetry)).toBe(true);
    // A copter started on the sub's port and id.
    expect(diveCardShown({ class: "copter", firmware: "ardupilot", sub: sub() } as unknown as Telemetry)).toBe(false);
  });

  it("nextTarget steps from the target, else the depth, never above the surface", () => {
    expect(nextTarget(sub({ depth: 3 }), 0.5)).toBe(3.5);
    expect(nextTarget(sub({ depth: 3, has_target: true, target_depth: 4 }), -0.5)).toBe(3.5);
    expect(nextTarget(sub({ depth: 0.2 }), -0.5)).toBe(0);
  });

  it("formats tether turns and clock", () => {
    expect(fmtTurns(1.4)).toBe("+1.5");
    expect(fmtTurns(-2)).toBe("−2.0");
    expect(fmtTurns(0.1)).toBe("0.0");
    expect(fmtClock(6)).toBe("00:00:06");
    expect(fmtClock(3725)).toBe("01:02:05");
  });

  it("floor depth needs both depth and rangefinder", () => {
    expect(floorDepth(sub({ has_bottom: true, bottom: 2 }))).toBe(5);
    expect(floorDepth(sub())).toBeNull();
  });

  it("keeps the last DIVE_SPAN_S samples and fits the range", () => {
    let list = pushSample([], sub());
    expect(list[0].depth).toBe(3);
    expect(Number.isNaN(list[0].target)).toBe(true);
    for (let i = 0; i < DIVE_SPAN_S + 10; i++) list = pushSample(list, sub({ depth: i / 100 }));
    expect(list.length).toBe(DIVE_SPAN_S);
    expect(graphRange([])).toEqual([0, 2]);
    const [lo, hi] = graphRange([{ depth: 10, target: 11, floor: NaN }]);
    expect(lo).toBeLessThan(10);
    expect(hi - lo).toBeGreaterThanOrEqual(2);
  });
});

describe("lightsLevel", () => {
  it("takes ArduSub's 0..1 level", () => {
    expect(lightsLevel(0)).toBe(0);
    expect(lightsLevel(0.375)).toBe(0.375);
    expect(lightsLevel(1)).toBe(1);
  });
  it("is no level when nothing drives the lights output (PWM 0 reads -1.375)", () => {
    expect(lightsLevel(-1.375)).toBeNull();
    expect(lightsLevel(3)).toBeNull();
    expect(lightsLevel(-0.005)).toBeNull();
    expect(lightsLevel(1.005)).toBeNull();
    expect(lightsLevel(NaN)).toBeNull();
    expect(lightsLevel(undefined)).toBeNull();
  });
});

describe("noLights", () => {
  const s = (o: Partial<SubTelemetry>) => ({ has_info: true, has_lights1: true, ...o }) as SubTelemetry;
  it("says so only when the sub reports no lights output", () => {
    expect(noLights(s({ has_lights1: false }))).toBe(true);
    expect(noLights(s({}))).toBe(false);
    // Before Lights1 arrives (other values may already have), or from an older core: not known.
    expect(noLights(s({ has_lights1: null }))).toBe(false);
    expect(noLights(s({ has_lights1: undefined }))).toBe(false);
    expect(noLights(null)).toBe(false);
  });
});
