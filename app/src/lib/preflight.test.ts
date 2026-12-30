import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, Param, Telemetry } from "./core";
import { useFleet } from "./fleet";
import { UNIT_PRESETS } from "./units";
import { computeChecklist, defaultItems, evaluate, freshPrearm, moveItem, notePrearmMessages, profileOf, resetPrearm, startPreflight, toggleTick, usePreflight } from "./preflight";
import { useApp, vehicleSwitches } from "./store";

const good: Telemetry = {
  sysid: 1, compid: 1, firmware: "ardupilot", class: "copter", mav_type: 2, armed: false, custom_mode: 5, mode: "LOITER",
  system_status: 3, heartbeat_age_ms: 200, roll: 0, pitch: 0, yaw: 0, rollspeed: 0, pitchspeed: 0, yawspeed: 0,
  airspeed: 0, groundspeed: 0, heading: 0, throttle: 0, alt_msl: 100, climb: 0, lat: 59, lon: 10, alt_rel: 0.3,
  has_position: true, gps_lat: 0, gps_lon: 0, has_gps_pos: false, gps_fix: 3, gps_sats: 14, gps_hdop: 0.8, battery_voltage: 16.4, battery_current: 0.5,
  battery_remaining: 98, home_lat: 59, home_lon: 10, home_alt: 100, has_home: true, dist_to_home: 0, origin_lat: 59, origin_lon: 10, origin_alt: 100, has_origin: true, wp_current: 0, wp_reached: 0, wp_reached_count: 0, nav_command: 0,
  wp_dist: 0, nav_bearing: 0, target_bearing: 0, has_nav: false, relay_on: 0, relay_present: 0, xtrack_error: 0, has_battery2: false, has_cells: false, battery_cell_min: 0, battery_cell_spread: 0, has_battery_temp: false, battery_temp: 0, battery2_voltage: 0, battery2_current: 0, battery2_remaining: 0, has_aoa: false, aoa: 0, ssa: 0, has_wind: false, wind_dir: 0, wind_speed: 0, cog: 0, has_cog: false, alt_error: 0, ekf_flags: 0x1ff, ekf_vel_var: 0.1, ekf_pos_var: 0.05,
  ekf_hgt_var: 0.1, ekf_compass_var: 0.05, vibe_x: 5, vibe_y: 5, vibe_z: 5, sensors_present: 0x10010000,
  sensors_enabled: 0x10010000, sensors_health: 0x10010000, cpu_load: 20, rssi: 200, remrssi: 190, rc_rssi: 255,
  link_msgs_per_s: 40, link_loss_pct: 1, high_latency: false, hl_failures: 0, rc: [1500, 1500, 1000, 1500], rc_count: 8, servo: [], seq: 1,
};
const param = (name: string, value: number): Param => ({ name, value, ptype: 9, index: 0 });
const ctx = { params: {}, linkAgeOk: true, now: 1000 };

describe("preflight checks", () => {
  it("passes a healthy vehicle on the ground", () => {
    const c = computeChecklist("copter", defaultItems("copter").filter((i) => i.kind === "auto"), good, {}, ctx);
    expect(c.rows.filter((r) => !r.passed).map((r) => r.item.check)).toEqual([]);
    expect(c.complete).toBe(true);
  });

  it("fails like Mission Planner with no vehicle data", () => {
    const zero = { ...good, gps_fix: 0, gps_sats: 0, battery_voltage: 0, mode: "", link_loss_pct: 100 };
    for (const k of ["gps", "sats", "battV", "mode", "link"] as const) expect(evaluate(k, zero, undefined, ctx).level).toBe("bad");
  });

  it("takes PX4's own arming verdict when it has a health report", () => {
    const px4 = { ...good, firmware: "px4" as const };
    const bad = evaluate("prearm", px4, undefined, { ...ctx, px4Arm: { canArm: false, detail: "GPS fix too low" } });
    expect(bad.level).toBe("bad");
    expect(bad.detail).toBe("GPS fix too low");
    expect(evaluate("prearm", px4, undefined, { ...ctx, px4Arm: { canArm: true } }).level).toBe("ok");
    expect(evaluate("prearm", { ...px4, sensors_present: 0 }, undefined, ctx).level).toBe("unknown");
  });

  it("uses thresholds", () => {
    expect(evaluate("sats", { ...good, gps_sats: 9 }, 10, ctx).level).toBe("bad");
    expect(evaluate("gps", good, 6, ctx).level).toBe("bad");
    expect(evaluate("alt", { ...good, alt_rel: 6 }, undefined, ctx).level).toBe("bad");
    expect(evaluate("alt", { ...good, alt_rel: -6 }, 10, ctx).level).toBe("ok");
    expect(evaluate("ekf", { ...good, ekf_compass_var: 0.6 }, undefined, ctx).level).toBe("bad");
  });

  it("takes the battery limit from the vehicle when none is set", () => {
    const params = { BATT_ARM_VOLT: param("BATT_ARM_VOLT", 15), BATT_LOW_VOLT: param("BATT_LOW_VOLT", 14) };
    expect(evaluate("battV", { ...good, battery_voltage: 14.8 }, undefined, { ...ctx, params }).level).toBe("bad");
    expect(evaluate("battV", { ...good, battery_voltage: 15.2 }, undefined, { ...ctx, params }).level).toBe("ok");
    expect(evaluate("battV", { ...good, battery_voltage: 15.2 }, 16, { ...ctx, params }).level).toBe("bad");
    expect(evaluate("battPct", { ...good, battery_remaining: -1 }, undefined, ctx).level).toBe("unknown");
  });

  it("reads pre-arm and RC failsafe from SYS_STATUS", () => {
    expect(evaluate("prearm", { ...good, sensors_health: 0x10000 }, undefined, ctx).level).toBe("bad");
    expect(evaluate("rc", { ...good, sensors_health: 0x10000000 }, undefined, ctx).level).toBe("bad");
    expect(evaluate("rc", { ...good, sensors_present: 0, rc_count: 0, rc: [] }, undefined, ctx).level).toBe("bad");
  });

  it("falls back to recent PreArm messages", () => {
    resetPrearm();
    const px4 = { ...good, firmware: "px4" as const, sensors_present: 0, sensors_health: 0 };
    expect(evaluate("prearm", px4, undefined, ctx).level).toBe("unknown");
    notePrearmMessages([{ severity: 6, text: "Ready", t_ms: 1 }, { severity: 2, text: "Preflight Fail: Accel uncalibrated", t_ms: 2 }], 1000);
    const r = evaluate("prearm", px4, undefined, { ...ctx, now: 2000 });
    expect(r.level).toBe("bad");
    expect(r.detail).toContain("Accel");
    expect(evaluate("prearm", px4, undefined, { ...ctx, now: 60_000 }).level).toBe("unknown");
  });

  it("shows the altitude check in the user's altitude unit", () => {
    const ft = UNIT_PRESETS.imperial;
    const r = evaluate("alt", { ...good, alt_rel: 1 }, 5, { ...ctx, units: ft });
    expect(r.level).toBe("ok");
    expect(r.value).toBe("3.3 ft");
    expect(r.rule).toBe("< 16.4 ft");
    expect(evaluate("alt", { ...good, alt_rel: 1 }, 5, { ...ctx, units: UNIT_PRESETS.metric }).rule).toBe("< 5 m");
  });

  it("still sees new PreArm messages once the list is full (oldest dropped)", () => {
    resetPrearm();
    const px4 = { ...good, firmware: "px4" as const, sensors_present: 0, sensors_health: 0 };
    let list = Array.from({ length: 200 }, (_, i) => ({ severity: 6, text: `Info ${i}`, t_ms: i }));
    notePrearmMessages(list, 1000);
    // The app keeps the newest 200: a new message pushes the oldest out, the length stays 200.
    list = [...list.slice(1), { severity: 2, text: "PreArm: Compass not calibrated", t_ms: 300 }];
    notePrearmMessages(list, 2000);
    const r = evaluate("prearm", px4, undefined, { ...ctx, now: 2500 });
    expect(r.level).toBe("bad");
    expect(r.detail).toContain("Compass");
  });

  it("doesn't make an old PreArm message fresh when the newest message is replaced", () => {
    resetPrearm();
    const px4 = { ...good, firmware: "px4" as const, sensors_present: 0, sensors_health: 0 };
    const fail = { severity: 2, text: "PreArm: Compass not calibrated", t_ms: 1 };
    notePrearmMessages([fail, { severity: 6, text: "Info 1", t_ms: 2 }], 1000);
    // Long after: the newest (an info line) is updated in place, as statusTextUpdated does.
    notePrearmMessages([fail, { severity: 6, text: "Info 1 (more)", t_ms: 2 }], 60_000);
    expect(evaluate("prearm", px4, undefined, { ...ctx, now: 60_500 }).level).toBe("unknown");
  });

  it("needs every manual item ticked", () => {
    const items = defaultItems("plane");
    const manual = items.filter((i) => i.kind === "manual");
    const ticked = Object.fromEntries(manual.slice(1).map((i) => [i.id, true as const]));
    const c = computeChecklist("plane", items, { ...good, class: "plane", mav_type: 1 }, ticked, ctx);
    expect(c.complete).toBe(false);
    expect(c.failing).toHaveLength(1);
    ticked[manual[0].id] = true;
    expect(computeChecklist("plane", items, { ...good, class: "plane", mav_type: 1 }, ticked, ctx).complete).toBe(true);
  });
});

describe("preflight profiles and editing", () => {
  it("picks the profile from the vehicle", () => {
    expect(profileOf(good, {})).toBe("copter");
    expect(profileOf({ ...good, class: "plane", mav_type: 1 }, {})).toBe("plane");
    expect(profileOf({ ...good, class: "plane", mav_type: 1 }, { Q_ENABLE: param("Q_ENABLE", 1) })).toBe("vtol");
    expect(profileOf({ ...good, class: "other", mav_type: 20 }, {})).toBe("vtol");
    expect(profileOf({ ...good, class: "boat", mav_type: 11 }, {})).toBe("rover");
  });

  it("has distinct default lists with unique ids", () => {
    for (const p of ["copter", "plane", "vtol", "rover"] as const) {
      const ids = defaultItems(p).map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(defaultItems("rover").some((i) => i.check === "alt")).toBe(false);
  });

  it("reorders", () => {
    expect(moveItem([1, 2, 3] as never[], 0, 2)).toEqual([2, 3, 1]);
    expect(moveItem([1, 2, 3] as never[], 0, -1)).toEqual([1, 2, 3]);
  });
});

describe("disk space row", () => {
  const logs = { enabled: true, error: null, free_bytes: 5 * 1024 ** 3 };
  it("fails when there is little room for the log, or it isn't being written", () => {
    const at = (l: typeof logs | { enabled: boolean; error: string | null; free_bytes: number | null } | null, min?: number) => evaluate("disk", good, min, { ...ctx, logs: l }).level;
    expect(at(logs)).toBe("ok");
    expect(at({ ...logs, free_bytes: 1.9 * 1024 ** 3 })).toBe("bad");
    expect(at(logs, 10)).toBe("bad");
    expect(at({ ...logs, error: "disk full" })).toBe("bad");
    expect(at({ ...logs, enabled: false, free_bytes: 0 })).toBe("unknown");
    expect(at({ ...logs, free_bytes: null })).toBe("unknown");
    expect(at(null)).toBe("unknown");
  });
});

describe("maintenance row", () => {
  it("is amber when parts are due, never failing", () => {
    const m = { known: true, due: [{ name: "", kind: "propeller" as const, due: "due" as const }, { name: "Motor 1", kind: "motor" as const, due: "soon" as const }] };
    const r = evaluate("maintenance", good, undefined, { ...ctx, maintenance: m });
    expect(r.level).toBe("unknown");
    expect(r.value).toBe("1 part due");
    expect(r.detail).toBe("Propeller");
    expect(evaluate("maintenance", good, undefined, { ...ctx, maintenance: { known: true, due: [] } }).level).toBe("ok");
    expect(evaluate("maintenance", null, undefined, { ...ctx, maintenance: null }).level).toBe("unknown");
    const c = computeChecklist("copter", [{ id: "a.maintenance", kind: "auto", check: "maintenance" }], good, {}, { ...ctx, maintenance: m });
    expect(c.complete).toBe(true);
  });
});

describe("preflight without a vehicle", () => {
  it("counts no automatic check as passed", () => {
    const items = defaultItems("copter");
    const c = computeChecklist("copter", items, null, {}, ctx);
    expect(c.passed).toBe(0);
    expect(c.complete).toBe(false);
    // What the pilot ticked themselves still counts.
    expect(computeChecklist("copter", items, null, { "m.props": true }, ctx).passed).toBe(1);
  });
});

describe("preflight with several drones", () => {
  it("starts afresh when another drone becomes active", () => {
    startPreflight();
    useApp.setState({ t: { ...good, sysid: 1 } });
    toggleTick("m.props");
    useApp.setState({ messages: [{ severity: 2, text: "PreArm: Compass not calibrated", t_ms: 1 }] });
    expect(usePreflight.getState().ticked).toEqual({ "m.props": true });
    expect(freshPrearm()).toContain("Compass");
    // The fleet switch (fleet.ts) bumps vehicleSwitches and clears t, then the
    // other drone's messages may load before its telemetry arrives.
    vehicleSwitches.n++;
    useApp.setState({ t: null });
    expect(usePreflight.getState().ticked).toEqual({});
    expect(freshPrearm()).toBeNull();
    useApp.setState({ messages: [{ severity: 2, text: "PreArm: Throttle below failsafe", t_ms: 5 }] });
    useApp.setState({ t: { ...good, sysid: 2 } });
    expect(freshPrearm()).toContain("Throttle");
    // The same drone's telemetry again keeps what was ticked.
    toggleTick("m.props");
    useApp.setState({ t: { ...good, sysid: 2, seq: 2 } });
    expect(usePreflight.getState().ticked).toEqual({ "m.props": true });
  });

  it("keeps the ticks when the first link, another drone's, is closed", () => {
    startPreflight();
    useApp.setState({ linkUrl: "tcpout:a:1", t: { ...good, sysid: 2 } });
    useFleet.setState({ links: ["tcpout:a:1", "tcpout:b:2"], vehicles: [{ sysid: 1, link: "tcpout:a:1" }, { sysid: 2, link: "tcpout:b:2" }] as FleetVehicle[] });
    usePreflight.setState({ ticked: {} });
    toggleTick("m.props");
    useFleet.setState({ links: ["tcpout:b:2"] });
    useApp.setState({ linkUrl: "tcpout:b:2" });
    expect(usePreflight.getState().ticked).toEqual({ "m.props": true });
    // Its own link closed: whatever comes next is checked again.
    useFleet.setState({ links: ["tcpout:c:3"] });
    useApp.setState({ linkUrl: "tcpout:c:3" });
    expect(usePreflight.getState().ticked).toEqual({});
    useFleet.setState({ links: [], vehicles: [] });
  });
});
