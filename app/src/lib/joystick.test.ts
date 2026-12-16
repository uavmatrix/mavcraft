import { describe, expect, it } from "vitest";
import { DEFAULT_GIMBAL_STICKS, actionLabel, captureTravel, defaultAction, defaultHold, detectAxis, detectButton, finishCal, gimbalAxisClash, inputLabel, type Profile } from "./joystick";

const iv = (id: string, value: number) => ({ id, label: "", value });

describe("joystick helpers", () => {
  it("detects the axis that moved, ignoring noise", () => {
    const base = { a0: 0, a1: 0.02, a2: -1 };
    expect(detectAxis(base, [iv("a0", 0.1), iv("a1", -0.05), iv("a2", -0.9)])).toBeNull();
    expect(detectAxis(base, [iv("a0", 0.1), iv("a1", 0.9), iv("a2", -0.9)])).toBe("a1");
    // A throttle slider pushed from the bottom wins over a smaller wiggle.
    expect(detectAxis(base, [iv("a0", 0.6), iv("a1", 0), iv("a2", 0.8)])).toBe("a2");
  });

  it("detects a new button press or a hat direction", () => {
    expect(detectButton({ b1: 1 }, [iv("b1", 1)], [])).toBeNull();
    expect(detectButton({ b1: 0 }, [iv("b1", 1)], [])).toBe("b1");
    expect(detectButton({ a16: 0 }, [], [iv("a16", -1)])).toBe("a16-");
    expect(detectButton({ a16: 0 }, [], [iv("a16", 0.4)])).toBeNull();
  });

  it("captures travel and finishes a calibration", () => {
    let travel = captureTravel({}, [iv("a0", 0), iv("a1", -1), iv("a2", 0)]);
    travel = captureTravel(travel, [iv("a0", -0.9), iv("a1", 1), iv("a2", 0.1)]);
    travel = captureTravel(travel, [iv("a0", 0.95), iv("a1", 0.2), iv("a2", 0)]);
    expect(travel.a0).toEqual({ min: -0.9, center: 0, max: 0.95 });
    const cal = finishCal({ a2: { min: -1, center: 0, max: 1 } }, travel, [iv("a0", 0.03), iv("a1", 1), iv("a2", 0)]);
    // Stick: centre where it rests.
    expect(cal.a0).toEqual({ min: -0.9, center: 0.03, max: 0.95 });
    // Slider resting at an end: centre is mid-travel.
    expect(cal.a1).toEqual({ min: -1, center: 0, max: 1 });
    // Barely moved: old calibration kept.
    expect(cal.a2).toEqual({ min: -1, center: 0, max: 1 });
  });

  it("labels inputs by their position on the device", () => {
    const p = { axes: ["a3", "a5"], button_ids: ["b288", "b289"] };
    expect(inputLabel("a5", p)).toBe("Axis 2");
    expect(inputLabel("b289", p, "East")).toBe("Button 2 · East");
    expect(inputLabel("a3+", p)).toBe("Axis 1+");
  });

  it("gives actions sensible defaults", () => {
    expect(defaultAction("mode", ["STABILIZE", "LOITER"])).toEqual({ type: "mode", mode: "LOITER" });
    expect(defaultAction("servo_hold", [])).toMatchObject({ type: "servo_hold", pwm: 1900, release_pwm: 1100 });
    expect(defaultHold("arm")).toBe(1000);
    expect(defaultHold("rtl")).toBe(0);
    // Instance 0 is RELAY1, shown 1-based like the rest of the app.
    expect(actionLabel({ type: "relay", relay: 0, on: true })).toBe("Relay 1 On");
    expect(actionLabel({ type: "relay_toggle", relay: 1 })).toBe("Relay toggle 2");
  });

  it("warns when a gimbal axis also drives a channel", () => {
    const ch = (input: string | null) => ({ source: input ? { type: "axis" as const, input } : { type: "none" as const }, reverse: false, expo: 0, deadzone: 0, min: 1100, max: 1900, vehicle_range: true });
    const p = { channels: [ch("a0"), ch("a1"), ch(null)], gimbal: { ...DEFAULT_GIMBAL_STICKS, pitch: "a1", yaw: "a3" } } as unknown as Profile;
    expect(gimbalAxisClash(p)).toEqual(["a1"]);
    expect(gimbalAxisClash({ ...p, gimbal: undefined })).toEqual([]);
  });
});
