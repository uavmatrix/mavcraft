// The plane and QuadPlane wizard steps on parameters from real ArduPlane SITL
// (crates/mavcraft-core/tests/ardupilot_sitl_plane_wizard.rs writes them).
// Skips unless MAVCRAFT_PLANE_WIZARD_DUMP names the folder they are in.
import { describe, expect, it } from "vitest";
import { duplicateMotors, escIssues, liftMotors, loopRateCheck, rtlParam, surfaceOutputs, travelWrites, SAFE_TRAVEL, vtolIssue } from "./planeSetup";
import { openSteps, stepState, wizardSteps, type VehicleRecord } from "./setupWizard";
import { setupPageState } from "./setupAvailability";

// The UI's tsconfig has no Node types; reach Node through globalThis and a dynamic import.
const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_PLANE_WIZARD_DUMP;
const fsModule: string = "node:fs";
const load = async (f: string) => {
  const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
  const raw = JSON.parse(fs.readFileSync(`${dir}/${f}`, "utf8")) as Record<string, number>;
  return Object.fromEntries(Object.entries(raw).map(([k, value]) => [k, { value }]));
};
const none: VehicleRecord = { reviewed: [], skipped: [], hidden: "" };

describe.skipIf(!dir)("plane setup wizard on ArduPlane SITL", () => {
  it("asks a plain plane whether it takes off vertically, and adds servo outputs and RTL", async () => {
    const p = await load("plane.json");
    const v = { firmware: "ardupilot" as const, class: "plane" as const, vtol: "no", sysid: 1 };
    expect(wizardSteps(v, p)).toEqual(["vtol", "frame", "accel", "compass", "serial", "radio", "servos", "surfaces", "modes", "battery", "rangefinder", "failsafe", "rtl", "arming", "planeAutotune"]);
    expect(rtlParam(p)).toEqual({ name: "RTL_ALTITUDE", scale: 1 });
    expect(stepState("servos", "ardupilot", p, none)).toBe("todo");
    expect(setupPageState("loopRate", { fw: "ardupilot", cls: "plane", params: p })).toEqual({
      kind: "unavailable",
      why: "quadPlaneOnly",
      goto: "vtol",
    });
    expect(setupPageState("vtol", { fw: "ardupilot", cls: "plane", params: p })).toEqual({ kind: "ok" });
  });

  it("gives a QuadPlane the VTOL steps once Q_ENABLE is on", async () => {
    const p = await load("quadplane.json");
    const v = { firmware: "ardupilot" as const, class: "plane" as const, vtol: "yes", sysid: 1 };
    const steps = wizardSteps(v, p);
    expect(steps).toEqual(["frame", "accel", "compass", "serial", "radio", "servos", "surfaces", "modes", "battery", "rangefinder", "failsafe", "rtl", "esc", "motors", "loopRate", "arming", "firstHover", "quicktune", "planeAutotune"]);
    expect(loopRateCheck(p)).toBe(true);
    expect(stepState("loopRate", "ardupilot", p, none)).toBe("done");
    expect(escIssues("Q_M_", p)).toEqual([]);
    expect(liftMotors(p)).toEqual([1, 2, 3, 4]);
    expect(duplicateMotors(p)).toEqual([]);
    expect(vtolIssue(p)).toBeNull();
    // Out of the box the control surfaces have ArduPilot's full travel: the page offers the safe one.
    expect(surfaceOutputs(p)).toEqual([1, 2, 4]);
    // Only what differs: MIN and MAX on each; the trims are already 1500.
    expect(travelWrites(p, SAFE_TRAVEL).map(([n]) => n)).toEqual(["SERVO1_MIN", "SERVO1_MAX", "SERVO2_MIN", "SERVO2_MAX", "SERVO4_MIN", "SERVO4_MAX"]);
    expect(openSteps(steps, "ardupilot", p, none)).not.toContain("loopRate");
  });

  it("sees the safe travel, the first hover value and the tilt mask after the pages wrote them", async () => {
    const p = await load("quadplane-after.json");
    expect(travelWrites(p, SAFE_TRAVEL)).toEqual([]);
    expect(p.Q_M_THST_HOVER?.value).toBe(0.25);
    expect(p.RC7_OPTION?.value).toBe(181);
    // Tilt on with no tilting motor yet.
    expect(vtolIssue(p)).toBe("tiltMaskEmpty");
    expect(stepState("servos", "ardupilot", p, none)).toBe("todo");
  });

  it("flags tailsitter and tilt rotor both on, as ArduPlane does", async () => {
    const p = await load("quadplane-both.json");
    expect(vtolIssue(p)).toBe("bothOn");
    expect(stepState("servos", "ardupilot", p, none)).toBe("needed");
  });
});
