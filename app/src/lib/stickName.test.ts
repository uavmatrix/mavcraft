import { describe, expect, it } from "vitest";
import { stickHelp } from "../components/VirtualSticks";
import i18n from "../i18n";
import { CHANNELS, type Profile } from "./joystick";
import { rollSteers, stickNameKey } from "./stickName";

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

describe("the on-screen sticks' help", () => {
  // Channels 1-4 on the sticks of mode 2: roll and pitch right, throttle and yaw left.
  const axes = ["a2", "a3", "a1", "a0"];
  const profile = { channels: Array.from({ length: CHANNELS }, (_, i) => ({ source: axes[i] ? { type: "axis", input: axes[i] } : { type: "none" } })) } as unknown as Profile;
  it("says steering on a rover and roll on a copter", async () => {
    await i18n.changeLanguage("en");
    const right = (cls: "rover" | "copter") => stickHelp(i18n.t, profile, "right", [0, 1, 2, 3], rollSteers("ardupilot", cls));
    expect(right("rover")).toBe("Pitch (up and down) and steering (left and right)");
    expect(right("copter")).toBe("Pitch (up and down) and roll (left and right)");
  });
});
