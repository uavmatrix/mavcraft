import { describe, expect, it } from "vitest";
import { stickAxisUse, stickMode, stickRoles, throttleStick, withStickMode, type ChannelMap, type Profile } from "./joystick";

const ch = (input: string | null, reverse = false): ChannelMap => ({
  source: input ? { type: "axis", input } : { type: "none" },
  reverse,
  expo: 0,
  deadzone: 0,
  min: 1000,
  max: 2000,
  vehicle_range: true,
});

// The core's starting profile for the on-screen sticks: mode 2, pitch reversed.
const mode2 = (): Profile => ({
  name: "On-screen sticks",
  output: "auto",
  rate_hz: 25,
  channels: [ch("a2"), ch("a3", true), ch("a1"), ch("a0"), ...Array.from({ length: 14 }, () => ch(null))],
  cal: {},
  buttons: [],
  elevons: false,
  focus: "neutral",
  loss_mode: "",
  axes: ["a0", "a1", "a2", "a3"],
  button_ids: [],
});

describe("on-screen stick modes", () => {
  it("reads the mode of the starting profile", () => {
    const p = mode2();
    expect(stickMode(p)).toBe(2);
    expect(throttleStick(p)).toBe("left");
    expect(stickAxisUse(p, "a1")).toBe("throttle");
    expect(stickAxisUse(p, "a2")).toBe("roll");
  });

  it("moves the throttle to the right stick in mode 1 and keeps pitch reversed", () => {
    const p = withStickMode(mode2(), 1);
    expect(stickMode(p)).toBe(1);
    expect(throttleStick(p)).toBe("right");
    expect(stickAxisUse(p, "a1")).toBe("pitch");
    expect(stickAxisUse(p, "a0")).toBe("yaw");
    expect(p.channels[1].reverse).toBe(true);
  });

  it("modes 3 and 4 swap roll and yaw", () => {
    expect(stickAxisUse(withStickMode(mode2(), 3), "a0")).toBe("roll");
    expect(throttleStick(withStickMode(mode2(), 3))).toBe("right");
    const m4 = withStickMode(mode2(), 4);
    expect(throttleStick(m4)).toBe("left");
    expect(stickAxisUse(m4, "a2")).toBe("yaw");
    expect(stickMode(m4)).toBe(4);
  });

  it("a stick axis on another channel is cleared, so it never drives two", () => {
    const p = mode2();
    p.channels[6] = ch("a0");
    expect(stickAxisUse(p, "a0")).toBe("yaw");
    const q = withStickMode(p, 3);
    expect(q.channels[6].source.type).toBe("none");
  });

  it("a hand-made mapping has no mode", () => {
    const p = mode2();
    p.channels[2] = ch("a0");
    p.channels[3] = ch("a1");
    expect(stickMode(p)).toBeNull();
    p.channels[2] = ch(null);
    expect(throttleStick(p)).toBeNull();
    expect(stickAxisUse({ ...mode2(), channels: [ch(null), ch(null), ch(null), ch(null), ch(null), ch(null), ch("a3")] }, "a3")).toBe("ch7");
  });
});

describe("stick roles follow the vehicle", () => {
  it("RC override on ArduPilot uses RCMAP; MANUAL_CONTROL uses the first four", () => {
    expect(stickRoles("auto", "ardupilot", "copter", [2, 1, 4, 3])).toEqual([1, 0, 3, 2]);
    expect(stickRoles("auto", "ardupilot", "copter", [undefined, undefined, undefined, undefined])).toEqual([0, 1, 2, 3]);
    expect(stickRoles("auto", "px4", "copter", [2, 1, 4, 3])).toEqual([0, 1, 2, 3]);
    expect(stickRoles("auto", "ardupilot", "sub", [2, 1, 4, 3])).toEqual([0, 1, 2, 3]);
    expect(stickRoles("manual_control", "ardupilot", "copter", [2, 1, 4, 3])).toEqual([0, 1, 2, 3]);
  });

  it("mode changes write the vehicle's mapped channels", () => {
    // Throttle on channel 4, yaw on channel 3.
    const roles = [0, 1, 3, 2] as const;
    const p = withStickMode(mode2(), 1, roles);
    expect(p.channels[3].source).toEqual({ type: "axis", input: "a3" });
    expect(p.channels[2].source).toEqual({ type: "axis", input: "a0" });
    expect(stickMode(p, roles)).toBe(1);
    expect(throttleStick(p, roles)).toBe("right");
    expect(stickAxisUse(p, "a0", roles)).toBe("yaw");
  });
});
