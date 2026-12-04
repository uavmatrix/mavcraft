import { describe, expect, it } from "vitest";
import type { FleetVehicle } from "./core";
import { fmtDist, holdMode, landMode, planAction, rtlMode } from "./fleetPlan";

function veh(sysid: number, p: Partial<FleetVehicle> = {}): FleetVehicle {
  return {
    sysid,
    compid: 1,
    firmware: "ardupilot",
    class: "copter",
    active: sysid === 1,
    link: `udpin:0.0.0.0:${14550 + sysid}`,
    health: "ok",
    age_ms: 100,
    mode: "LOITER",
    armed: false,
    airborne: false,
    lat: 59.9,
    lon: 10.7,
    has_position: true,
    alt_rel: 0,
    heading: 0,
    groundspeed: 0,
    climb: 0,
    battery_remaining: 90,
    battery_voltage: 16.4,
    gps_fix: 3,
    gps_sats: 14,
    home_lat: 59.9 + sysid * 0.001,
    home_lon: 10.7,
    has_home: true,
    dist_to_home: 100,
    wp_current: 0,
    link_loss_pct: 0,
    warning: null,
    ...p,
  } as FleetVehicle;
}

describe("modes per firmware and class", () => {
  it("picks the core's modes", () => {
    expect(rtlMode("ardupilot", "sub")).toBe("SURFACE");
    expect(rtlMode("px4", "copter")).toBe("RTL");
    expect(landMode("ardupilot", "plane")).toBe("QLAND");
    expect(landMode("ardupilot", "rover")).toBe("HOLD");
    expect(holdMode("ardupilot", "copter")).toBe("BRAKE");
    expect(holdMode("ardupilot", "plane")).toBe("LOITER");
    expect(holdMode("px4", "copter")).toBe("HOLD");
  });
  it("formats distances", () => {
    expect(fmtDist(420.4)).toBe("420 m");
    expect(fmtDist(1530)).toBe("1.5 km");
  });
});

describe("planAction", () => {
  it("skips vehicles that are already armed and warns about GPS and battery", () => {
    const p = planAction("arm", [veh(2, { armed: true }), veh(1, { gps_fix: 1, battery_remaining: 20 })]);
    expect(p.rows.map((r) => r.sysid)).toEqual([1, 2]);
    expect(p.sends).toBe(1);
    expect(p.rows[0].impact?.key).toBe("fleet.impact.arm");
    expect(p.rows[0].warnings.map((w) => w.key)).toEqual(["fleet.warn.noGps", "fleet.warn.lowBattery"]);
    expect(p.rows[1].skip?.key).toBe("fleet.skip.alreadyArmed");
    expect(p.risky).toBe(true);
  });

  it("never disarms in the air", () => {
    const p = planAction("disarm", [veh(1, { armed: true, airborne: true }), veh(2, { armed: true })]);
    expect(p.rows[0].skip?.key).toBe("fleet.skip.airborne");
    expect(p.rows[1].impact?.key).toBe("fleet.impact.disarm");
  });

  it("staggers takeoff altitudes over the vehicles on the ground", () => {
    const p = planAction("takeoff", [veh(1), veh(2, { airborne: true, armed: true }), veh(3)], { takeoffAlt: 10, takeoffStep: 3 });
    expect(p.rows.map((r) => r.alt)).toEqual([10, undefined, 13]);
    expect(p.action).toEqual({ kind: "takeoff", alt: 10, alts: [[1, 10], [3, 13]] });
  });

  it("gives the vehicle closest to home the lowest RTL altitude", () => {
    const vs = [veh(1, { armed: true, airborne: true, dist_to_home: 800 }), veh(2, { armed: true, airborne: true, dist_to_home: 50 }), veh(3, { armed: true, airborne: true, dist_to_home: 300 })];
    const p = planAction("rtl", vs, { stagger: true, rtlBase: 30, rtlStep: 5 });
    expect(Object.fromEntries(p.rows.map((r) => [r.sysid, r.alt]))).toEqual({ 1: 40, 2: 30, 3: 35 });
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.rtlAlt", vars: { dist: "800 m", alt: 40 } });
    expect(p.action.kind === "rtl" && p.action.alts).toEqual([[1, 40], [2, 30], [3, 35]]);
  });

  it("starts the RTL stagger above the highest vehicle", () => {
    const vs = [veh(1, { armed: true, airborne: true, alt_rel: 99.2, dist_to_home: 50 }), veh(2, { armed: true, airborne: true, alt_rel: 100, dist_to_home: 80 })];
    const p = planAction("rtl", vs, { stagger: true, rtlBase: 30, rtlStep: 5 });
    expect(p.rows.map((r) => r.alt)).toEqual([100, 105]);
  });

  it("leaves RTL altitudes alone without stagger, and warns on a shared home", () => {
    const vs = [veh(1, { armed: true, home_lat: 59.9, home_lon: 10.7 }), veh(2, { armed: true, home_lat: 59.9, home_lon: 10.7 })];
    const p = planAction("rtl", vs, { stagger: false });
    expect(p.rows.every((r) => r.alt === undefined)).toBe(true);
    expect(p.rows[0].warnings).toContainEqual({ key: "fleet.warn.sameHome", vars: { other: 2 } });
    expect(p.action).toEqual({ kind: "rtl", alts: [] });
  });

  it("checks that each vehicle has the mode", () => {
    const p = planAction("mode", [veh(1, { mode: "GUIDED" }), veh(2), veh(3, { airborne: true, armed: true })], {
      mode: "GUIDED",
      modes: { 2: ["LOITER", "RTL"], 3: ["GUIDED", "STABILIZE"] },
    });
    expect(p.rows[0].skip?.key).toBe("fleet.skip.alreadyInMode");
    expect(p.rows[1].skip?.key).toBe("fleet.skip.noSuchMode");
    expect(p.rows[2].impact).toEqual({ key: "fleet.impact.mode", vars: { from: "LOITER", to: "GUIDED" } });
    const manual = planAction("mode", [veh(3, { airborne: true, armed: true })], { mode: "STABILIZE" });
    expect(manual.rows[0].warnings[0].key).toBe("fleet.warn.manualInAir");
  });

  it("holds only armed vehicles, and hold needs no slide", () => {
    const p = planAction("hold", [veh(1, { armed: true }), veh(2)]);
    expect(p.rows[0].impact?.vars).toEqual({ from: "LOITER", to: "BRAKE" });
    expect(p.rows[1].skip?.key).toBe("fleet.skip.disarmed");
    expect(p.risky).toBe(false);
  });

  it("lands only flying vehicles and warns when far from home", () => {
    const p = planAction("land", [veh(1, { airborne: true, armed: true, alt_rel: 41.6, dist_to_home: 900 }), veh(2)]);
    expect(p.rows[0].impact?.vars).toEqual({ alt: 42 });
    expect(p.rows[0].warnings[0].key).toBe("fleet.warn.landAway");
    expect(p.rows[1].skip?.key).toBe("fleet.skip.notFlying");
  });

  it("warns about lost links", () => {
    const p = planAction("rtl", [veh(1, { armed: true, health: "lost", age_ms: 7400 })]);
    expect(p.rows[0].warnings[0]).toEqual({ key: "fleet.warn.linkLost", vars: { s: 7 } });
  });
});

describe("map commands", () => {
  const flying = (sysid: number, p: Partial<FleetVehicle> = {}) => veh(sysid, { armed: true, airborne: true, alt_rel: 25, mode: "GUIDED", ...p });
  const pt = { lat: 59.91, lon: 10.71 };

  it("fly to skips vehicles that are not flying", () => {
    const plan = planAction("flyTo", [flying(1), veh(2), veh(3, { armed: true })], { point: pt, flyAlt: 30 });
    expect(plan.rows.map((r) => r.skip?.key ?? r.impact?.key)).toEqual(["fleet.impact.flyTo", "fleet.skip.disarmed", "fleet.skip.notFlying"]);
    expect(plan.risky).toBe(true);
    expect(plan.action).toMatchObject({ kind: "flyTo", alt: 30 });
  });

  it("fly to keeps the formation and each altitude by default", () => {
    const a = flying(1, { lat: 59.9, lon: 10.7, alt_rel: 20 });
    const b = flying(2, { lat: 59.902, lon: 10.7, alt_rel: 40 });
    const plan = planAction("flyTo", [a, b], { point: pt, flyAlt: null });
    if (plan.action.kind !== "flyTo") throw new Error("kind");
    const [p1, p2] = plan.action.points!;
    expect(p2[1] - p1[1]).toBeCloseTo(0.002, 6);
    expect(p1[3]).toBe(20);
    expect(p2[3]).toBe(40);
    // The group's centre lands on the point.
    expect((p1[1] + p2[1]) / 2).toBeCloseTo(pt.lat, 6);
  });

  it("fly to one spot warns when several vehicles go there", () => {
    const plan = planAction("flyTo", [flying(1), flying(2, { lat: 59.901 })], { point: pt, formation: false, flyAlt: 30 });
    expect(plan.rows.every((r) => r.warnings.some((w) => w.key === "fleet.warn.sameSpot"))).toBe(true);
    if (plan.action.kind !== "flyTo") throw new Error("kind");
    expect(plan.action.points!.every((p) => p[1] === pt.lat && p[2] === pt.lon)).toBe(true);
  });

  it("home, ROI and mission jumps need a slide only while armed", () => {
    expect(planAction("setHome", [veh(1)], { point: pt }).risky).toBe(false);
    expect(planAction("setHome", [flying(1)], { point: pt }).risky).toBe(true);
    expect(planAction("roi", [veh(1)], { point: pt }).risky).toBe(false);
    expect(planAction("missionCurrent", [flying(1, { mode: "AUTO", wp_current: 2 })], { seq: 4 }).rows[0].impact?.key).toBe("fleet.impact.missionCurrentNow");
    expect(planAction("missionCurrent", [veh(1, { wp_current: 4 })], { seq: 4 }).rows[0].skip?.key).toBe("fleet.skip.atItem");
    expect(planAction("triggerCamera", [flying(1)]).risky).toBe(false);
    expect(planAction("gimbal", [flying(1)], { pitch: -90 }).action).toEqual({ kind: "gimbal", pitch: -90, yaw: 0 });
  });
});
