import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, isCoreError: (e: unknown) => typeof e === "object" && e !== null && "code" in e, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));

import { errorText } from "./actions";

describe("refusals", () => {
  it("shows the vehicle's own reason", () => {
    expect(errorText({ code: "rejected", detail: "Mode change to RTL failed: requires position" })).toMatch(
      /^The vehicle refused: Mode change to RTL failed: requires position\. /,
    );
    expect(errorText({ code: "rejected", detail: "Compass not calibrated" })).toBe("The vehicle refused: Compass not calibrated");
  });

  it("puts a bare result in plain words", () => {
    expect(errorText({ code: "rejected", detail: "MAV_RESULT_TEMPORARILY_REJECTED" })).toMatch(/busy/);
    expect(errorText({ code: "rejected", detail: "MAV_RESULT_UNSUPPORTED" })).toMatch(/does not support/);
    expect(errorText({ code: "rejected", detail: "MAV_RESULT_SOMETHING_NEW" })).toBe("The vehicle refused");
    expect(errorText({ code: "rejected" })).toBe("The vehicle refused");
  });
});

describe("refusal hints", () => {
  it("says what to do about terse ArduPilot reasons", () => {
    expect(errorText({ code: "rejected", detail: "Mode change to Auto failed: requires position" })).toMatch(/no GPS position yet/);
    expect(errorText({ code: "rejected", detail: "Auto: Missing Takeoff Cmd" })).toMatch(/Add Takeoff as the first item/);
    expect(errorText({ code: "rejected", detail: "Mode change to Auto failed: init failed" })).toMatch(/couldn't start the mission/);
    expect(errorText({ code: "rejected", detail: "Arm: Gyros inconsistent" })).toMatch(/^The vehicle refused: Arm: Gyros inconsistent\. Its sensors are still settling/);
  });

  it("explains refusals made before arming", () => {
    expect(errorText({ code: "waiting_for_position" })).toMatch(/no GPS position yet/);
    expect(errorText({ code: "no_mission" })).toMatch(/holds no mission/);
  });
});
