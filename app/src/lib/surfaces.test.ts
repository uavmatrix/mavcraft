import { describe, expect, it } from "vitest";
import { autotuneStarts, expectedMove, farTrims, hasTilt, levellingCommand, levellingMove, primaryOutputs, rudderStays, stickChannel, stickCommand } from "./surfaces";

const ps = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));

describe("which way a surface moves", () => {
  it("follows the pilot: stick right lifts the right aileron, stick back lifts the elevator", () => {
    expect(expectedMove(4, "rollRight")).toBe("split");
    expect(expectedMove(4, "rollLeft")).toBe("splitBack");
    expect(expectedMove(19, "pitchUp")).toBe("up");
    expect(expectedMove(21, "yawRight")).toBe("right");
    expect(expectedMove(19, "rollRight")).toBeNull();
  });

  it("mixes elevons, flaperons and V-tails", () => {
    expect([expectedMove(77, "rollRight"), expectedMove(78, "rollRight")]).toEqual(["down", "up"]);
    expect([expectedMove(77, "pitchUp"), expectedMove(78, "pitchUp")]).toEqual(["up", "up"]);
    expect([expectedMove(24, "rollRight"), expectedMove(25, "rollRight")]).toEqual(["down", "up"]);
    expect([expectedMove(79, "pitchDown"), expectedMove(80, "pitchDown")]).toEqual(["down", "down"]);
    expect([expectedMove(79, "yawRight"), expectedMove(80, "yawRight")]).toEqual(["up", "down"]);
  });

  it("FBWA works against the tilt", () => {
    expect(levellingCommand(0.5, 0)).toBe("rollLeft");
    expect(levellingCommand(-0.5, 0.1)).toBe("rollRight");
    // Nose held up: the elevator goes down.
    expect(levellingCommand(0, 0.4)).toBe("pitchDown");
    expect(expectedMove(19, levellingCommand(0, 0.4)!)).toBe("down");
    expect(levellingCommand(0.05, -0.05)).toBeNull();
    expect(levellingCommand(NaN, 0)).toBeNull();
  });

  it("moves the rudder with a roll only when it is mixed in", () => {
    expect(levellingMove(21, "rollRight", 0.5)).toBe("right");
    expect(levellingMove(21, "rollRight", 0)).toBeNull();
    expect(levellingMove(19, "rollRight", 0.5)).toBeNull();
    expect(rudderStays(ps({ KFF_RDDRMIX: 0, SERVO4_FUNCTION: 21 }))).toBe(true);
    expect(rudderStays(ps({ KFF_RDDRMIX: 0.5, SERVO4_FUNCTION: 21 }))).toBe(false);
  });
});

describe("sticks", () => {
  const p = ps({ RC1_MIN: 1000, RC1_TRIM: 1500, RC1_MAX: 2000, RC1_REVERSED: 0, RC2_MIN: 1000, RC2_TRIM: 1500, RC2_MAX: 2000, RC2_REVERSED: 1 });
  it("says what the autopilot reads, with the reverse setting", () => {
    expect(stickCommand(p, "roll", 1900)).toBe("rollRight");
    expect(stickCommand(p, "roll", 1100)).toBe("rollLeft");
    expect(stickCommand(p, "roll", 1550)).toBeNull();
    expect(stickCommand(p, "pitch", 1900)).toBe("pitchDown");
    // No receiver.
    expect(stickCommand(p, "roll", 0)).toBeNull();
    expect(stickCommand(p, "yaw", undefined)).toBeNull();
  });
  it("follows RCMAP", () => {
    expect(stickChannel(ps({ RCMAP_ROLL: 4 }), "roll")).toBe(4);
    expect(stickChannel({}, "yaw")).toBe(4);
  });
});

it("lists the surfaces and the trims that are far off", () => {
  const p = ps({ SERVO1_FUNCTION: 4, SERVO1_TRIM: 1500, SERVO2_FUNCTION: 19, SERVO2_TRIM: 1580, SERVO3_FUNCTION: 70, SERVO3_TRIM: 1100, SERVO5_FUNCTION: 2 });
  expect(primaryOutputs(p).map((o) => o.n)).toEqual([1, 2]);
  expect(farTrims(p)).toEqual([{ n: 2, trim: 1580 }]);
});

it("knows a tiltrotor, and where AUTOTUNE starts", () => {
  expect(hasTilt(ps({ Q_ENABLE: 1, Q_TILT_ENABLE: 1 }))).toBe(true);
  expect(hasTilt(ps({ Q_ENABLE: 0, Q_TILT_ENABLE: 1 }))).toBe(false);
  // Firmware without the switch: the mask says it. With it, the switch decides.
  expect(hasTilt(ps({ Q_ENABLE: 1, Q_TILT_MASK: 3 }))).toBe(true);
  expect(hasTilt(ps({ Q_ENABLE: 1, Q_TILT_ENABLE: 0, Q_TILT_MASK: 3 }))).toBe(false);
  expect(autotuneStarts(ps({ FLTMODE1: 11, FLTMODE4: 8, RC7_OPTION: 107 }))).toEqual({ slots: [4], channels: [7] });
  // No mode switch: its slots start nothing.
  expect(autotuneStarts(ps({ FLTMODE_CH: 0, FLTMODE4: 8 }))).toEqual({ slots: [], channels: [] });
});
