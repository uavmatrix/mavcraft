import { describe, expect, it } from "vitest";
import { freshPrearmTexts, fromArduPilot, fromPx4, noteAutopilotText, clearAutopilotTexts, PREARM_FRESH_MS } from "./autopilotChecks";
import type { HealthCheck, HealthStatus } from "./core";

const HOLD = (4 << 16) | (3 << 24);
const POSCTL = 3 << 16;
const MANUAL = 1 << 16;
const modes = [
  { custom_mode: MANUAL, name: "MANUAL" },
  { custom_mode: POSCTL, name: "POSCTL" },
  { custom_mode: HOLD, name: "HOLD" },
];

const check = (text: string, component: string | null, modesBits: number, severity = 3, extra: Partial<HealthCheck> = {}): HealthCheck => ({
  kind: "arming",
  severity,
  text,
  description: "",
  params: [],
  component,
  modes: modesBits,
  ...extra,
});

// Groups: 0 manual, 2 posctl, 4 loiter (Hold), 10 acro (not offered by this vehicle).
const status = (checks: HealthCheck[], canArm: number): HealthStatus => ({
  sysid: 1,
  metadata: "vehicle",
  lost: 0,
  report: {
    checks,
    components: [],
    modes: [
      { index: 0, name: "manual", label: "Fully manual mode", can_arm: (canArm & 1) !== 0, can_run: true, custom_modes: [MANUAL] },
      { index: 2, name: "posctl", label: "Position mode", can_arm: (canArm & 4) !== 0, can_run: true, custom_modes: [POSCTL] },
      { index: 4, name: "loiter", label: "Loiter", can_arm: (canArm & 16) !== 0, can_run: true, custom_modes: [HOLD] },
      { index: 10, name: "acro", label: "Acro", can_arm: true, can_run: true, custom_modes: [5 << 16] },
    ],
  },
});

describe("PX4 checks", () => {
  const s = status(
    [
      check("No manual control input", "remote_control", 1 | 4),
      check("GPS fix too low", "gps", 4 | 16, 4),
      check("Navigation error: No valid global position estimate", "global_position_estimate", 4 | 16, 3, { params: ["COM_ARM_WO_GPS"], description: "Wait for GPS." }),
      check("Compass 0 uncalibrated", "magnetometer", 1 | 4 | 16),
      check("Debug only", null, 16, 7),
    ],
    0,
  );

  it("lists the checks of the mode it is in, grouped by part with a fix page", () => {
    const v = fromPx4(s, HOLD, modes)!;
    expect(v.canArm).toBe(false);
    expect(v.errors).toBe(2);
    expect(v.warnings).toBe(1);
    expect(v.groups.map((g) => g.component)).toEqual(["global_position_estimate", "magnetometer", "gps"]);
    expect(v.groups.find((g) => g.component === "magnetometer")!.fix).toBe("compass");
    const pos = v.groups[0].items[0];
    expect(pos.params).toEqual(["COM_ARM_WO_GPS"]);
    expect(pos.detail).toBe("Wait for GPS.");
    // RC is not needed in Hold.
    expect(v.groups.some((g) => g.component === "remote_control")).toBe(false);
  });

  it("shows only the modes the vehicle offers, by their names", () => {
    const v = fromPx4(status([], 1), MANUAL, modes)!;
    expect(v.modes).toEqual([
      { label: "MANUAL", canArm: true, current: true },
      { label: "POSCTL", canArm: false, current: false },
      { label: "HOLD", canArm: false, current: false },
    ]);
    expect(v.canArm).toBe(true);
  });

  it("is unknown without a report, or in a mode outside every group", () => {
    expect(fromPx4(null, HOLD, modes)).toBeNull();
    expect(fromPx4({ ...s, report: null }, HOLD, modes)).toBeNull();
    const v = fromPx4(s, 12345, modes)!;
    expect(v.canArm).toBeNull();
    // Every check then, as it can't tell which apply.
    expect(v.errors).toBe(3);
  });
});

describe("ArduPilot checks", () => {
  const PREARM = 0x10000000;

  it("turns PreArm texts into grouped items, with parameters", () => {
    const v = fromArduPilot(
      ["PreArm: Compass not calibrated", "PreArm: Throttle below Failsafe", "PreArm: Check FS_THR_VALUE", "PreArm: Need Position Estimate", "PreArm: Hardware safety switch"],
      { sensors_present: PREARM, sensors_health: 0 },
    )!;
    expect(v.source).toBe("ardupilot");
    expect(v.canArm).toBe(false);
    expect(v.errors).toBe(5);
    const parts = Object.fromEntries(v.groups.map((g) => [g.component, g.items.map((i) => i.text)]));
    expect(parts.magnetometer).toEqual(["Compass not calibrated"]);
    expect(parts.remote_control).toEqual(["Throttle below Failsafe"]);
    expect(parts.global_position_estimate).toEqual(["Need Position Estimate"]);
    expect(parts.motors_escs).toEqual(["Hardware safety switch"]);
    expect(v.groups.flatMap((g) => g.items).find((i) => i.text === "Check FS_THR_VALUE")!.params).toEqual(["FS_THR_VALUE"]);
    expect(v.groups.find((g) => g.component === "magnetometer")!.fix).toBe("compass");
  });

  it("drops old texts once the pre-arm bit says it can arm", () => {
    const v = fromArduPilot(["PreArm: Compass not calibrated"], { sensors_present: PREARM, sensors_health: PREARM })!;
    expect(v.canArm).toBe(true);
    expect(v.groups).toEqual([]);
    expect(fromArduPilot([], { sensors_present: 0, sensors_health: 0 })).toBeNull();
  });

  it("keeps PreArm texts only while fresh", () => {
    clearAutopilotTexts();
    noteAutopilotText("PreArm: Compass not calibrated", 1000);
    noteAutopilotText("Mission: 1 WP", 1000);
    noteAutopilotText("PreArm: Need Position Estimate", 20_000);
    expect(freshPrearmTexts(2000)).toEqual(["PreArm: Compass not calibrated", "PreArm: Need Position Estimate"]);
    expect(freshPrearmTexts(1000 + PREARM_FRESH_MS + 1)).toEqual(["PreArm: Need Position Estimate"]);
  });
});
