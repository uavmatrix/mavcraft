import { describe, expect, it } from "vitest";
import { stickNameKey } from "./stickName";

describe("stickNameKey", () => {
  it("calls the roll channel steering on an ArduPilot rover or boat", () => {
    expect(stickNameKey("roll", "ardupilot", "rover")).toBe("setup.motors.ugv.steering");
    expect(stickNameKey("roll", "ardupilot", "boat")).toBe("setup.motors.ugv.steering");
    expect(stickNameKey("throttle", "ardupilot", "rover")).toBe("setup.radio.role.throttle");
  });
  it("keeps roll everywhere else", () => {
    expect(stickNameKey("roll", "ardupilot", "copter")).toBe("setup.radio.role.roll");
    expect(stickNameKey("roll", "px4", "rover")).toBe("setup.radio.role.roll");
    expect(stickNameKey("roll", null, null)).toBe("setup.radio.role.roll");
  });
});
