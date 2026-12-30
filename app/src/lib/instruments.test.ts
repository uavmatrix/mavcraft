import { describe, expect, it } from "vitest";
import { altHands, angleDiff, armTimer, bandAt, batteryScale, bearingTo, guessCells, cleanInst, deviationDots, easeValue, fmtTimer, gaugeBands, GAUGE_PRESETS, instForField, opt, pressureAlt, rightOfTrack, scaleStart, slipBall, turnRate, valueAngle } from "./instruments";

const level = { roll: 0, pitch: 0, pitchspeed: 0, yawspeed: 0, airspeed: 20, groundspeed: 20 };

describe("gauge scale", () => {
  it("centres the opening where asked", () => {
    expect(scaleStart(270, "bottom")).toBe(225);
    // A VSI opens on the right: the middle of its scale (zero) points left.
    expect(valueAngle(0, -10, 10, 340, "right")).toBeCloseTo(270);
    expect(scaleStart(360, "bottom")).toBe(0);
  });
  it("clamps values to the ends", () => {
    expect(valueAngle(-5, 0, 10, 270, "bottom")).toBe(225);
    expect(valueAngle(50, 0, 10, 270, "bottom")).toBe(225 + 270);
  });
  it("eases a heading over north the short way, any other value straight", () => {
    const seen: number[] = [];
    for (let v = 358, i = 0; i < 60; i++) seen.push((v = easeValue(v, 2, 1 / 60, 10, true)));
    expect(seen.every((v) => v >= 358 || v <= 2)).toBe(true);
    expect(seen.at(-1)).toBeCloseTo(2, 1);
    expect(easeValue(300, 20, 1 / 60, 10)).toBeGreaterThan(200);
    expect(easeValue(300, 20, 1 / 60, 10)).toBeLessThan(300);
    expect(easeValue(NaN, 20, 1 / 60, 10, true)).toBe(20);
  });
  it("makes bands from warning limits", () => {
    expect(gaugeBands(undefined, { bad: "high", warn: 28, crit: 34 }, 0, 40).map((b) => b.color)).toEqual(["green", "yellow", "red"]);
    expect(gaugeBands(undefined, { bad: "low", warn: 30, crit: 15 }, 0, 100)).toEqual([
      { from: 0, to: 15, color: "red" },
      { from: 15, to: 30, color: "yellow" },
      { from: 30, to: 100, color: "green" },
    ]);
    expect(gaugeBands(undefined, { bad: "none" }, 0, 1)).toEqual([]);
    expect(gaugeBands([], { bad: "high", warn: 1 }, 0, 2)).toEqual([]);
    const both = gaugeBands(undefined, { bad: "both", warn: 5, crit: 8 }, -10, 10);
    expect(bandAt(both, 0)?.color).toBe("green");
    expect(bandAt(both, -6)?.color).toBe("yellow");
    expect(bandAt(both, 9)?.color).toBe("red");
  });
  it("fits the battery gauge to the cell count", () => {
    const s3 = batteryScale(3);
    expect([s3.min, s3.max]).toEqual([9.6, 12.6]);
    expect(batteryScale(6).max).toBe(25.2);
    // A flat 6S at 20.4 V sits in the red band of a 6S scale.
    expect(bandAt(batteryScale(6).bands, 20.4)?.color).toBe("red");
    expect(guessCells(12.4)).toBe(3);
    expect(guessCells(24.8)).toBe(6);
    expect(guessCells(NaN)).toBe(3);
  });
});

describe("attitude and turn", () => {
  it("keeps the ball centred in a coordinated turn", () => {
    const roll = 30 * (Math.PI / 180);
    const yawspeed = (9.80665 * Math.sin(roll)) / 20;
    expect(Math.abs(slipBall({ ...level, roll, yawspeed }))).toBeLessThan(1e-9);
  });
  it("moves the ball to the low wing in a slip and uses the IMU when sent", () => {
    expect(slipBall({ ...level, roll: 0.2, yawspeed: 0 })).toBeGreaterThan(0);
    expect(slipBall({ ...level, has_accel: true, accel_y: 0.1, accel_z: -1 })).toBeCloseTo(-0.5);
  });
  it("turn rate is the yaw rate when level", () => {
    expect(turnRate({ ...level, yawspeed: 3 * (Math.PI / 180) })).toBeCloseTo(3);
  });
});

describe("altimeter", () => {
  it("gives zero at the setting and ~111 m per 13.3 hPa near sea level", () => {
    expect(pressureAlt(1013.25, 1013.25)).toBeCloseTo(0);
    expect(pressureAlt(1000, 1013.25)).toBeCloseTo(110.9, 0);
    expect(pressureAlt(0, 1013)).toBeNaN();
  });
  it("turns its hands", () => {
    const [h100, h1000] = altHands(1250);
    expect(h100).toBeCloseTo(0.25);
    expect(h1000).toBeCloseTo(0.125);
  });
});

describe("compass", () => {
  it("measures the short way round", () => {
    expect(angleDiff(350, 10)).toBe(20);
    expect(angleDiff(10, 350)).toBe(-20);
  });
  it("bears east to a point east", () => {
    expect(bearingTo(60, 10, 60, 10.1)).toBeCloseTo(90, 0);
  });
  it("limits the deviation bar", () => {
    // ArduPlane 24 m left of its track sends +24; the track is then to the right, so the bar goes right (negative here).
    expect(deviationDots(rightOfTrack({ firmware: "ardupilot", xtrack_error: 24 }), 10)).toBe(-2.4);
    expect(deviationDots(rightOfTrack({ firmware: "px4", xtrack_error: 24 }), 10)).toBe(2.4);
    expect(deviationDots(25, 10)).toBe(2.5);
    expect(deviationDots(-5, 10)).toBe(-0.5);
    expect(deviationDots(NaN, 10)).toBe(0);
  });
});

describe("flight timer", () => {
  it("runs while armed and holds after disarming", () => {
    expect(armTimer({ sysid: 9, armed: false }, 0)).toBe(0);
    armTimer({ sysid: 9, armed: true }, 1000);
    expect(armTimer({ sysid: 9, armed: true }, 61_000)).toBe(60);
    expect(armTimer({ sysid: 9, armed: false }, 71_000)).toBe(70);
    expect(armTimer({ sysid: 9, armed: false }, 99_000)).toBe(70);
    expect(fmtTimer(3725)).toBe("1:02:05");
    expect(fmtTimer(65)).toBe("01:05");
  });
});

describe("options", () => {
  it("drops defaults and falls back to them", () => {
    expect(cleanInst("attitude", { ladder: true, slip: true })).toEqual({ slip: true });
    expect(cleanInst("attitude", { ladder: true })).toBeUndefined();
    expect(opt({ kind: "attitude", inst: undefined }, "ladder")).toBe(true);
    expect(opt({ kind: "attitude", inst: { ladder: false } }, "ladder")).toBe(false);
  });
});

describe("a gauge changed to another value", () => {
  const preset = (id: string) => GAUGE_PRESETS.find((p) => p.id === id)!;
  it("loses the preset's name, end marks and colours, and shows its numbers again", () => {
    const fuel = preset("fuel");
    expect(instForField(fuel.inst, fuel.field, "throttle")).toEqual({ style: "needle", sweep: 120, ticks: 4, minor: 1 });
    expect(instForField(preset("asi").inst, "airspeed", "groundspeed")).toEqual({ style: "needle", sweep: 300 });
    expect(instForField({ ...preset("battery").inst, ...batteryScale(4), cells: 4 }, "battery_voltage", "battery_current")).not.toHaveProperty("cells");
  });
  it("keeps a name the user typed, and everything when the value stays", () => {
    expect(instForField({ ...preset("asi").inst, label: "Speed" }, "airspeed", "groundspeed")).toMatchObject({ label: "Speed" });
    expect(instForField(preset("fuel").inst, "battery_remaining", "battery_remaining")).toBe(preset("fuel").inst);
  });
  it("keeps an altimeter's hands only for a height", () => {
    expect(instForField(preset("alt").inst, "alt_msl", "alt_rel")).toMatchObject({ style: "altimeter" });
    expect(instForField(preset("alt").inst, "alt_msl", "groundspeed")).toBeUndefined();
  });
});

describe("armTime", () => {
  it("reads a timer without changing it", async () => {
    const { armTime, armTimer } = await import("./instruments");
    expect(armTime(null, 0)).toBeNaN();
    expect(armTime(44, 0)).toBe(0);
    armTimer({ sysid: 44, armed: true }, 1000);
    expect(armTime(44, 11_000)).toBe(10);
    armTimer({ sysid: 44, armed: false }, 21_000);
    expect(armTime(44, 90_000)).toBe(20);
  });
});
