import { describe, expect, it } from "vitest";
import { ALERT_DEFAULTS, batteryLevel, evaluate, initialState, stateForVehicle, type AlertPrefs, type AlertState } from "./alerts";
import type { Telemetry } from "./core";
import { UNIT_PRESETS } from "./units";

const base = {
  sysid: 1,
  armed: false,
  mode: "STABILIZE",
  wp_current: 0,
  wp_reached: 0,
  wp_reached_count: 0,
  battery_remaining: 80,
  battery_voltage: 16.4,
  gps_fix: 3,
  rssi: 0,
  link_loss_pct: 0,
  alt_rel: 0,
  groundspeed: 0,
  dist_to_home: 0,
  has_home: true,
} as unknown as Telemetry;

const M = UNIT_PRESETS.metric;
const P: AlertPrefs = { ...ALERT_DEFAULTS };

function run(steps: Partial<Telemetry>[], p: AlertPrefs = P, u = M, dt = 200) {
  const s = initialState();
  const keys: string[] = [];
  steps.forEach((x, i) => {
    for (const a of evaluate(s, { ...base, ...x }, p, i * dt, u)) keys.push(a.key + (a.vars?.alt !== undefined ? `:${a.vars.alt}` : ""));
  });
  return keys;
}

describe("alerts", () => {
  it("doesn't repeat a drone's battery warning each time it becomes active again", () => {
    const states = new Map<number, AlertState>();
    const low = { battery_remaining: 20 };
    const keys: string[] = [];
    let now = 0;
    // Drone 1 and 2 both low; the pilot switches 1 → 2 → 1 → 2.
    for (const sysid of [1, 2, 1, 2]) {
      const s = stateForVehicle(states, sysid);
      for (let i = 0; i < 3; i++) for (const a of evaluate(s, { ...base, ...low, sysid }, P, (now += 200), M)) keys.push(`${sysid}:${a.key}`);
    }
    expect(keys).toEqual(["1:batteryLowPct", "2:batteryLowPct"]);
    // A step to critical while another drone was active is still news.
    const s1 = stateForVehicle(states, 1);
    expect(evaluate(s1, { ...base, sysid: 1, battery_remaining: 10 }, P, (now += 200), M).map((a) => a.key)).toEqual(["batteryCritPct"]);
  });
  it("doesn't announce a mode or arming change made while another drone was active", () => {
    const states = new Map<number, AlertState>();
    evaluate(stateForVehicle(states, 1), { ...base }, P, 0, M);
    evaluate(stateForVehicle(states, 2), { ...base, sysid: 2 }, P, 200, M);
    const back = evaluate(stateForVehicle(states, 1), { ...base, mode: "RTL", armed: true }, P, 400, M);
    expect(back).toEqual([]);
  });
  it("doesn't announce waypoints passed while another drone was active", () => {
    const states = new Map<number, AlertState>();
    evaluate(stateForVehicle(states, 1), { ...base, armed: true, wp_reached: 1, wp_reached_count: 1 }, P, 0, M);
    evaluate(stateForVehicle(states, 2), { ...base, sysid: 2 }, P, 200, M);
    const s1 = stateForVehicle(states, 1);
    expect(evaluate(s1, { ...base, armed: true, wp_reached: 5, wp_reached_count: 5 }, P, 400, M).map((a) => a.key)).toEqual([]);
    // Progress from then on is announced as usual.
    expect(evaluate(s1, { ...base, armed: true, wp_reached: 6, wp_reached_count: 6 }, P, 600, M).map((a) => a.key)).toEqual(["waypoint"]);
  });
  it("warns once when the cells drift apart, again only after they come back", () => {
    const wide = { has_cells: true, battery_cell_spread: 0.35 };
    const ok = { has_cells: true, battery_cell_spread: 0.05 };
    expect(run([ok, wide, wide, { has_cells: true, battery_cell_spread: 0.29 }, ok, wide])).toEqual(["cellSpread", "cellSpread"]);
    // Pack voltage only, or switched off: nothing.
    expect(run([{ has_cells: false, battery_cell_spread: 1 }])).toEqual([]);
    expect(run([ok, wide], { ...P, cellSpreadV: 0 })).toEqual([]);
  });
  it("announces mode and arming changes, not the first sample", () => {
    expect(run([{}, { mode: "LOITER" }, { mode: "LOITER", armed: true }, { mode: "LOITER", armed: false }])).toEqual(["mode", "armed", "disarmed"]);
  });
  it("says which waypoint was reached, and nothing for a jump to another one", () => {
    const s = initialState();
    const say = (x: Partial<Telemetry>) => evaluate(s, { ...base, armed: true, ...x }, P, 0, M).filter((a) => a.key === "waypoint").map((a) => a.vars?.n);
    expect(say({ wp_current: 1 })).toEqual([]);
    expect(say({ wp_current: 1, wp_reached: 1, wp_reached_count: 1 })).toEqual([1]);
    expect(say({ wp_current: 2, wp_reached: 1, wp_reached_count: 1 })).toEqual([]);
    // Jumped to 5, then got there.
    expect(say({ wp_current: 5, wp_reached: 1, wp_reached_count: 1 })).toEqual([]);
    expect(say({ wp_current: 5, wp_reached: 5, wp_reached_count: 2 })).toEqual([5]);
    // The same one again (a mission that repeats).
    expect(say({ wp_current: 5, wp_reached: 5, wp_reached_count: 3 })).toEqual([5]);
  });
  it("doesn't repeat a battery alert each time the voltage sags below the limit", () => {
    const p = { ...P, battLowV: 15, battCritV: 14 };
    // 20 s of throttle changes: below a limit for a second, above it for a second.
    const said = (volts: number) => {
      const s = initialState();
      const at: string[] = [];
      for (let i = 0; i < 100; i++) at.push(...evaluate(s, { ...base, armed: true, battery_voltage: i % 10 < 5 ? 15.5 : volts }, p, i * 200, M).map((a) => a.key));
      return at.filter((k) => k.startsWith("battery"));
    };
    expect(said(14.8)).toEqual(["batteryLowVolts"]);
    expect(said(13.8)).toEqual(["batteryCritVolts"]);
    // Critical is told at once, however recent the low battery alert is.
    expect(run([{ battery_voltage: 15.5 }, { battery_voltage: 14.8 }, { battery_voltage: 13.8 }], p)).toEqual(["batteryLowVolts", "batteryCritVolts"]);
  });

  it("steps battery up once, then repeats critical while armed", () => {
    const k = run([{ battery_remaining: 50 }, { battery_remaining: 29 }, { battery_remaining: 28 }, { battery_remaining: 14, armed: true }], P);
    expect(k).toEqual(["batteryLowPct", "armed", "batteryCritPct"]);
    const s = initialState();
    let n = 0;
    for (let i = 0; i < 400; i++) n += evaluate(s, { ...base, armed: true, battery_remaining: 10 }, P, i * 200, M).filter((a) => a.key === "batteryCritPct").length;
    expect(n).toBe(3); // at 0 s, 30 s, 60 s
  });
  it("uses voltage when set", () => {
    const p = { ...P, battLowV: 14.8, battCritV: 14.0 };
    expect(batteryLevel({ battery_remaining: -1, battery_voltage: 14.5 }, p)).toBe("warn");
    expect(batteryLevel({ battery_remaining: 90, battery_voltage: 13.9 }, p)).toBe("crit");
    expect(batteryLevel({ battery_remaining: -1, battery_voltage: 0 }, p)).toBe("ok");
  });
  it("names volts, not a full percentage, when the voltage set it off", () => {
    const p = { ...P, battLowV: 14.8, battCritV: 14.0 };
    expect(run([{ battery_remaining: 100, battery_voltage: 14.5 }, { battery_remaining: 100, battery_voltage: 13.9 }], p)).toEqual(["batteryLowVolts", "batteryCritVolts"]);
    // The percentage crossed its own level: say percent.
    expect(run([{ battery_remaining: 25, battery_voltage: 14.5 }], p)).toEqual(["batteryLowPct"]);
    expect(run([{ battery_remaining: -1, battery_voltage: 14.5 }], p)).toEqual(["batteryLowVolts"]);
  });
  it("calls out altitude bands with hysteresis", () => {
    const p = { ...P, altCallout: 10, sayArm: false };
    const alts = [0, 5, 11, 12.5, 11, 9, 12.5, 21, 23, 15, 7.5].map((a) => ({ armed: true, alt_rel: a }));
    expect(run(alts, p)).toEqual(["altitude:10", "altitude:20", "altitude:10"]);
  });
  it("calls out in feet when altitude is in feet", () => {
    const p = { ...P, altCallout: 50, sayArm: false };
    const alts = [0, 10, 18].map((a) => ({ armed: true, alt_rel: a }));
    expect(run(alts, p, UNIT_PRESETS.aviation)).toEqual(["altitude:50"]);
  });
  it("warns past the altitude limit and repeats every 15 s", () => {
    const p = { ...P, altMax: 100 };
    const s = initialState();
    let n = 0;
    for (let i = 0; i < 100; i++) n += evaluate(s, { ...base, alt_rel: 101 }, p, i * 500, M).filter((a) => a.key === "altHigh").length;
    expect(n).toBe(4); // 0, 15, 30, 45 s
  });
  it("warns once on GPS loss", () => {
    expect(run([{ gps_fix: 3 }, { gps_fix: 1 }, { gps_fix: 1 }, { gps_fix: 3 }])).toEqual(["gpsLost", "gpsBack"]);
  });
  it("warns on low radio signal with hysteresis", () => {
    const p = { ...P, rssiLow: 40 };
    expect(run([{ rssi: 200 }, { rssi: 90 }, { rssi: 105 }, { rssi: 90 }, { rssi: 150 }, { rssi: 90 }], p)).toEqual(["rssiLow", "rssiLow"]);
  });
});
