import { describe, expect, it } from "vitest";
import { isSlimWindow, keepInSlim } from "./slimToasts";

describe("slim pop-out windows", () => {
  it("are the Fleet and Messages windows only", () => {
    expect(isSlimWindow({ kind: "page", page: "fleet" })).toBe(true);
    expect(isSlimWindow({ kind: "page", page: "messages" })).toBe(true);
    expect(isSlimWindow({ kind: "page", page: "setup:tuning" })).toBe(false);
    expect(isSlimWindow({ kind: "hud" })).toBe(false);
    expect(isSlimWindow({ kind: "map" })).toBe(false);
    expect(isSlimWindow({ kind: "main" })).toBe(false);
  });

  it("drop routine status pop-ups the rows already show", () => {
    expect(keepInSlim(6, "Egeland is now the active vehicle")).toBe(false);
    expect(keepInSlim(6, "Joined: Copter 2")).toBe(false);
    expect(keepInSlim(4, "Mode changed")).toBe(false);
    // Autopilot nags (PreArm) are on the row and in Messages.
    expect(keepInSlim(3, "PreArm: Waiting for RC", "autopilot")).toBe(false);
    expect(keepInSlim(2, "PreArm: Compass not calibrated", "autopilot")).toBe(false);
  });

  it("keep safety alarms and errors from what was done here", () => {
    expect(keepInSlim(1, "Link lost", "alert")).toBe(true);
    expect(keepInSlim(4, "Battery low", "alert")).toBe(true);
    expect(keepInSlim(2, "Radio Failsafe", "autopilot")).toBe(true);
    expect(keepInSlim(3, "Arm refused: throttle not low", "command")).toBe(true);
    expect(keepInSlim(3, "Could not switch vehicle")).toBe(true);
  });

  it("keep alarms their producer flags, in any language", () => {
    // Link lost (fleet) is severity 4 and not in the safety words.
    expect(keepInSlim(4, "Egeland: link lost", "app", true)).toBe(true);
    // A French low-battery alert.
    expect(keepInSlim(4, "Batterie faible, 20 pour cent", "alert", true)).toBe(true);
    expect(keepInSlim(4, "Batterie faible, 20 pour cent", "alert")).toBe(false);
  });
});
