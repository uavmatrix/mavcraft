import { describe, expect, it } from "vitest";
import { isReversed, mixerSettingNames, motorSpots, parseWeight, sameRules, spin } from "./mspMixer";

// Betaflight mixer_init.c mixerQuadX: REAR_R, FRONT_R, REAR_L, FRONT_L.
const QUADX = [
  { throttle: 1, roll: -1, pitch: 1, yaw: -1 },
  { throttle: 1, roll: -1, pitch: -1, yaw: 1 },
  { throttle: 1, roll: 1, pitch: 1, yaw: 1 },
  { throttle: 1, roll: 1, pitch: -1, yaw: -1 },
];

describe("MSP mixer", () => {
  it("places Quad X motors and spins them props-in", () => {
    const s = motorSpots(QUADX);
    const r = Math.SQRT1_2;
    expect(s[0].x).toBeCloseTo(r, 3); // rear right
    expect(s[0].y).toBeCloseTo(r, 3);
    expect(s[1].y).toBeCloseTo(-r, 3); // front right
    expect(s[3].x).toBeCloseTo(-r, 3); // front left
    // Betaflight's default Quad X: rear right CW, front right CCW.
    expect(QUADX.map((m) => spin(m, false))).toEqual(["cw", "ccw", "ccw", "cw"]);
    expect(QUADX.map((m) => spin(m, true))).toEqual(["ccw", "cw", "cw", "ccw"]);
  });

  it("matches Betaflight's Y4 comments", () => {
    // REAR_TOP CW, FRONT_R CCW, REAR_BOTTOM CCW, FRONT_L CW (front motors have no yaw weight).
    const y4 = [
      { throttle: 1, roll: 0, pitch: 1, yaw: -1 },
      { throttle: 1, roll: -1, pitch: -1, yaw: 0 },
      { throttle: 1, roll: 0, pitch: 1, yaw: 1 },
      { throttle: 1, roll: 1, pitch: -1, yaw: 0 },
    ];
    expect(y4.map((m) => spin(m, false))).toEqual(["cw", null, "ccw", null]);
    expect(motorSpots(y4).map((p) => p.stack)).toEqual([0, 0, 1, 0]);
  });

  it("puts a single motor in the middle", () => {
    expect(motorSpots([{ throttle: 1, roll: 0, pitch: 0, yaw: 0 }])).toEqual([{ x: 0, y: 0, stack: 0 }]);
  });

  it("reads settings and weights", () => {
    expect(mixerSettingNames("inav")).toContain("motor_direction_inverted");
    expect(mixerSettingNames("betaflight")).toEqual(["yaw_motors_reversed"]);
    expect(isReversed("betaflight", { yaw_motors_reversed: "ON" })).toBe(true);
    expect(isReversed("inav", { motor_direction_inverted: "OFF" })).toBe(false);
    expect(parseWeight(" -0.7071 ")).toBe(-0.707);
    expect(parseWeight("2.5")).toBeNull();
    expect(parseWeight("abc")).toBeNull();
    expect(parseWeight("")).toBeNull();
    expect(sameRules(QUADX, QUADX.map((r) => ({ ...r, roll: r.roll + 0.0001 })))).toBe(true);
    expect(sameRules(QUADX, QUADX.slice(1))).toBe(false);
    expect(sameRules([{ ...QUADX[0], roll: -1.667 }], [{ ...QUADX[0], roll: -1.668 }])).toBe(true);
    expect(sameRules([{ ...QUADX[0], roll: -1.667 }], [{ ...QUADX[0], roll: -1.669 }])).toBe(false);
  });
});
