// The setup wizard's step states on parameters from real ArduCopter SITL:
// a never-set-up board, then the same board after every wizard step was done
// through the core (crates/mavcraft-core/tests/ardupilot_sitl_wizard.rs writes
// both files). Skips unless MAVCRAFT_WIZARD_DUMP names the folder they are in.
import { describe, expect, it } from "vitest";
import { failsafeWarning, markNext, openSteps, progress, shouldRemind, stepState, wizardSteps, type VehicleRecord } from "./setupWizard";

// The UI's tsconfig has no Node types; reach Node through globalThis and a dynamic import.
const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_WIZARD_DUMP;
const fsModule: string = "node:fs";
const load = async (f: string) => {
  const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
  const raw = JSON.parse(fs.readFileSync(`${dir}/${f}`, "utf8")) as Record<string, number>;
  return Object.fromEntries(Object.entries(raw).map(([k, value]) => [k, { value }]));
};
const copter = { firmware: "ardupilot" as const, class: "copter" as const, vtol: "no", sysid: 1 };
const none: VehicleRecord = { reviewed: [], skipped: [], hidden: "" };

describe.skipIf(!dir)("setup wizard on ArduCopter SITL", () => {
  it("opens on a never-set-up board with the calibrations flagged", async () => {
    const p = await load("before.json");
    const steps = wizardSteps(copter, p);
    expect(steps).toEqual(["frame", "accel", "compass", "serial", "radio", "modes", "battery", "rangefinder", "failsafe", "motors", "arming"]);
    expect(openSteps(steps, "ardupilot", p, none)).toEqual(["frame", "accel", "compass", "radio"]);
    expect(shouldRemind(steps, "ardupilot", p, none)).toBe(true);
    expect(failsafeWarning("ardupilot", p)).toBe(true);
    expect(stepState("arming", "ardupilot", p, none)).toBe("done");
  });

  it("shows every step done after the wizard, and the reminder goes away", async () => {
    const p = await load("after.json");
    const steps = wizardSteps(copter, p);
    // Review steps count once the user went past them with Next.
    const rec = (["serial", "modes", "battery", "rangefinder", "failsafe", "motors"] as const).reduce(markNext, none);
    expect(openSteps(steps, "ardupilot", p, none)).toEqual([]);
    expect(progress(steps, "ardupilot", p, rec)).toEqual({ done: steps.length, total: steps.length });
    expect(shouldRemind(steps, "ardupilot", p, none)).toBe(false);
    expect(failsafeWarning("ardupilot", p)).toBe(false);
  });
});
