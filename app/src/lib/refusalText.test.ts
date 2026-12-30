import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, isCoreError: (e: unknown) => typeof e === "object" && e !== null && "code" in e, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));

import { errorText, run } from "./actions";
import { useApp } from "./store";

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

describe("link errors", () => {
  it("reads the shell's JSON detail as a list", () => {
    expect(errorText({ code: "open", detail: '["serial:/dev/ttyUSB9:1500000","No such file or directory"]' })).toBe(
      "/dev/ttyUSB9 is not there. Check the USB cable or pick another port.",
    );
    expect(errorText({ code: "open", detail: '["serial:COM5:57600","Access is denied."]' })).toMatch(/^COM5 is in use by another program/);
    expect(errorText({ code: "open", detail: '["tcpout:10.0.0.9:5760","Connection refused"]' })).toBe("Could not open the link tcpout:10.0.0.9:5760: Connection refused");
    expect(errorText({ code: "io", detail: "[x] not json" })).toMatch(/\[x\] not json$/);
  });
  it("says the autopilot did not answer, not what the core waited for", () => {
    for (const detail of ["calibration", "command", "parameter write"]) {
      expect(errorText({ code: "timeout", detail })).toBe("The autopilot did not answer. Check the link and try again.");
    }
  });
  it("keeps the missing answers apart for muting", async () => {
    const toast = vi.spyOn(useApp.getState(), "toast").mockImplementation(() => {});
    await run(Promise.reject({ code: "timeout", detail: "command" }));
    await run(Promise.reject({ code: "timeout", detail: "file transfer" }));
    expect(toast.mock.calls.map((c) => c[2]?.raw)).toEqual(["Timed out: command", "Timed out: file transfer"]);
  });
});
