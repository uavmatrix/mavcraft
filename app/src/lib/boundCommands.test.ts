// Every vehicle-changing command the UI binds to a vehicle must take `expect`
// on the Rust side, and the other way round: a command the core would bind but
// the UI never tells which vehicle (or the reverse) is a gap.
import { describe, expect, it } from "vitest";
import { BOUND_COMMANDS } from "./boundCommands";

const rust = import.meta.glob<string>("../../src-tauri/src/*.rs", { eager: true, query: "?raw", import: "default" });

function rustBound(): Set<string> {
  const out = new Set<string>();
  expect(Object.keys(rust).length).toBeGreaterThan(5);
  for (const text of Object.values(rust)) {
    for (const m of text.matchAll(/#\[tauri::command\][^]*?fn (\w+)\(([^)]*)\)/g)) {
      if (/\bexpect: Option<u8>/.test(m[2])) out.add(m[1]);
    }
  }
  return out;
}

describe("bound commands", () => {
  it("match between the UI and the Rust commands", () => {
    expect([...rustBound()].sort()).toEqual([...BOUND_COMMANDS].sort());
  });

  it("cover every calibration, test and write Setup starts", () => {
    for (const c of ["set_param", "set_params", "accel_cal_start", "accel_cal_next", "accel_cal_cancel", "mag_cal_start", "motor_test", "esc_cal_arm", "rc_cal_save", "px4_cal_start", "actuator_test", "reboot", "compassmot_start"]) {
      expect(BOUND_COMMANDS.has(c), c).toBe(true);
    }
  });
});
