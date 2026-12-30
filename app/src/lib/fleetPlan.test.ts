import { describe, expect, it } from "vitest";
import type { FleetVehicle, Firmware, VehicleClass, VehicleCommands, Vtol } from "./core";
import { armFirstOffer, canLand, canTakeOff, fmtDist, holdMode, landMode, planAction, rtlMode, surfaces, switchesForward } from "./fleetPlan";
// Written by the core's own tests from its per-vehicle tables (autopilot.rs).
import table from "./vehicleCommands.fixture.json";

function kindOf(firmware: Firmware, cls: VehicleClass, vtol: Vtol = "no") {
  const row = table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === vtol);
  if (!row) throw new Error(`no fixture for ${firmware}/${cls}/${vtol}`);
  return { firmware, class: cls, vtol, commands: row.commands as VehicleCommands, modes: row.modes };
}

function veh(sysid: number, p: Partial<FleetVehicle> = {}): FleetVehicle {
  const k = kindOf(p.firmware ?? "ardupilot", p.class ?? "copter", p.vtol ?? "no");
  return {
    sysid,
    compid: 1,
    firmware: k.firmware,
    class: k.class,
    vtol: k.vtol,
    commands: k.commands,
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
    wp_current: 0, wp_reached: 0, wp_reached_count: 0,
    mission_state: 0,
    link_loss_pct: 0,
    warning: null,
    ...p,
  } as FleetVehicle;
}

describe("modes per firmware and class", () => {
  it("takes each action's mode from the core's table for that vehicle", () => {
    expect(rtlMode(veh(1, { class: "sub" }))).toBe("SURFACE");
    expect(rtlMode(veh(1, { firmware: "px4" }))).toBe("RTL");
    expect(landMode(veh(1, { class: "plane", vtol: "yes" }))).toBe("QLAND");
    expect(landMode(veh(1, { class: "plane", vtol: "no" }))).toBe(null); // landing sequence, not a mode
    expect(landMode(veh(1, { class: "rover" }))).toBe("HOLD");
    expect(holdMode(veh(1))).toBe("BRAKE");
    expect(holdMode(veh(1, { class: "plane" }))).toBe("LOITER");
    expect(holdMode(veh(1, { firmware: "px4" }))).toBe("HOLD");
    expect(rtlMode(veh(1, { firmware: "generic" }))).toBe(null);
    expect(rtlMode(veh(1, { class: "other" }))).toBe(null);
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

  it("says a submarine surfaces where it is, instead of going home", () => {
    const sub = veh(1, { class: "sub", armed: true, mode: "GUIDED", dist_to_home: 80, alt_rel: -12 });
    const copter = veh(2, { armed: true, airborne: true, dist_to_home: 50 });
    const p = planAction("rtl", [sub, copter], { stagger: true, rtlBase: 30, rtlStep: 5 });
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.surface" });
    expect(p.rows[0].alt).toBeUndefined();
    expect(p.rows[1].impact?.key).toBe("fleet.impact.rtlAlt");
    expect(p.action.kind === "rtl" && p.action.alts?.map(([id]) => id)).toEqual([2]);
    expect(planAction("rtl", [veh(1, { class: "rover", armed: true })]).rows[0].impact?.key).toBe("fleet.impact.rtlDrive");
  });

  it("starts the RTL stagger above the highest vehicle", () => {
    const vs = [veh(1, { armed: true, airborne: true, alt_rel: 99.2, dist_to_home: 50 }), veh(2, { armed: true, airborne: true, alt_rel: 100, dist_to_home: 80 })];
    const p = planAction("rtl", vs, { stagger: true, rtlBase: 30, rtlStep: 5 });
    expect(p.rows.map((r) => r.alt)).toEqual([100, 105]);
  });

  it("leaves one vehicle's own RTL altitude alone", () => {
    const p = planAction("rtl", [veh(1, { armed: true, airborne: true, dist_to_home: 120 })], { stagger: true, rtlBase: 30, rtlStep: 5 });
    expect(p.rows[0].alt).toBeUndefined();
    expect(p.rows[0].impact?.key).toBe("fleet.impact.rtl");
    expect(p.action).toEqual({ kind: "rtl", alts: [] });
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

  it("stops a PX4 vehicle that flies to a point in its Hold mode", () => {
    for (const kind of ["hold", "pause"] as const) {
      const p = planAction(kind, [
        veh(1, { firmware: "px4", mode: "HOLD", armed: true, airborne: true }),
        veh(2, { firmware: "px4", mode: "HOLD", armed: true }), // waiting on the ground
        veh(3, { mode: "BRAKE", armed: true, airborne: true }), // ArduPilot: Brake is standing still
        veh(4, { firmware: "px4", class: "rover", mode: "HOLD", armed: true }),
      ]);
      expect(p.rows.map((r) => r.impact?.key ?? r.skip?.key)).toEqual(["fleet.impact.holdHere", "fleet.skip.alreadyInMode", "fleet.skip.alreadyInMode", "fleet.impact.holdHere"]);
    }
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

  it("picks the way a hover/forward switch goes from the VTOLs that fly", () => {
    const vtol = (state: number, p: Partial<FleetVehicle> = {}) => flying(1, { firmware: "px4", class: "plane", vtol: "yes", mode: "HOLD", vtol_state: state, ...p });
    expect(switchesForward([vtol(3)])).toBe(true);
    expect(switchesForward([vtol(4)])).toBe(false);
    expect(switchesForward([vtol(3), vtol(4)])).toBe(true);
    // On the ground it reports hover, but it isn't the one to switch.
    expect(switchesForward([vtol(3, { armed: false, airborne: false }), vtol(4)])).toBe(false);
    expect(switchesForward([vtol(3, { airborne: false }), vtol(4)])).toBe(false);
    // One that can't leave hover now doesn't hold the others back either.
    expect(switchesForward([vtol(3, { mode: "RTL" }), vtol(4)])).toBe(false);
    expect(switchesForward([vtol(3, { mode: "ORBIT" })])).toBe(true);
    expect(switchesForward([vtol(3, { armed: false, airborne: false })])).toBe(true);
  });

  it("switches a PX4 VTOL between hover and forward flight", () => {
    const vtol = (state: number, p: Partial<FleetVehicle> = {}) => flying(1, { firmware: "px4", class: "plane", vtol: "yes", mode: "HOLD", vtol_state: state, ...p });
    const why = (v: FleetVehicle, forward: boolean) => {
      const p = planAction("vtolTransition", [v], { forward });
      return p.rows[0].skip?.key ?? p.rows[0].impact?.key;
    };
    const p = planAction("vtolTransition", [vtol(3)], { forward: true });
    expect(p.action).toEqual({ kind: "vtolTransition", forward: true });
    expect(p.risky).toBe(true);
    expect(why(vtol(3), true)).toBe("fleet.impact.vtolForward");
    expect(why(vtol(4), false)).toBe("fleet.impact.vtolHover");
    expect(why(vtol(4), true)).toBe("fleet.skip.alreadyForward");
    expect(why(vtol(3), false)).toBe("fleet.skip.alreadyHovering");
    expect(why(vtol(1), false)).toBe("fleet.skip.transitioning");
    // PX4 refuses to leave hover in these, but not to come back to it.
    expect(why(vtol(3, { mode: "ORBIT" }), true)).toBe("fleet.skip.noForwardIn");
    expect(why(vtol(4, { mode: "RTL" }), false)).toBe("fleet.impact.vtolHover");
    // An ArduPilot QuadPlane does it with its modes; a multicopter not at all.
    expect(why(flying(1, { class: "plane", vtol: "yes", vtol_state: 3 }), true)).toBe("fleet.skip.notForVehicle");
    expect(why(flying(1, { firmware: "px4" }), true)).toBe("fleet.skip.notForVehicle");
  });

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

  it("fly to centres the group on the vehicles that go, not on those left behind", () => {
    const a = flying(1, { lat: 59.9, lon: 10.7 });
    const b = flying(2, { lat: 59.902, lon: 10.7 });
    // Disarmed on the ground 400 m away, and armed but not flying: neither is sent.
    const plan = planAction("flyTo", [a, b, veh(3, { lat: 59.9, lon: 10.71 }), veh(4, { armed: true, lat: 59.91, lon: 10.7 })], { point: pt, flyAlt: 30 });
    if (plan.action.kind !== "flyTo") throw new Error("kind");
    const pts = plan.action.points!;
    expect(pts.map((p) => p[0])).toEqual([1, 2]);
    expect((pts[0][1] + pts[1][1]) / 2).toBeCloseTo(pt.lat, 6);
    expect(pts[0][2]).toBeCloseTo(pt.lon, 6);
  });

  it("fly to sends the only vehicle of the group that flies to the point itself", () => {
    const plan = planAction("flyTo", [flying(1, { lat: 59.9, lon: 10.7 }), veh(2, { lat: 59.904, lon: 10.7 })], { point: pt, flyAlt: 30 });
    if (plan.action.kind !== "flyTo") throw new Error("kind");
    expect(plan.action.points).toEqual([[1, pt.lat, pt.lon, 30]]);
  });

  it("fly to one spot warns when several vehicles go there", () => {
    const plan = planAction("flyTo", [flying(1), flying(2, { lat: 59.901 })], { point: pt, formation: false, flyAlt: 30 });
    expect(plan.rows.every((r) => r.warnings.some((w) => w.key === "fleet.warn.sameSpot"))).toBe(true);
    if (plan.action.kind !== "flyTo") throw new Error("kind");
    expect(plan.action.points!.every((p) => p[1] === pt.lat && p[2] === pt.lon)).toBe(true);
  });

  it("orbit: how each vehicle circles, with a slide", () => {
    const orbit = { radius: 40, clockwise: true, speed: 5 };
    const near = { lat: 59.901, lon: 10.7 };
    const px4 = { firmware: "px4", mode: "HOLD" } as const;
    const plan = planAction("orbit", [flying(1, px4), veh(2, px4), veh(3, { class: "rover", armed: true, airborne: true })], { point: near, flyAlt: null, orbit });
    expect(plan.rows.map((r) => r.skip?.key ?? r.impact?.key)).toEqual(["fleet.impact.orbitCw", "fleet.skip.disarmed", "fleet.skip.notForVehicle"]);
    expect(plan.rows[0].warnings).toEqual([]);
    expect(plan.risky).toBe(true);
    expect(plan.action).toEqual({ kind: "orbit", lat: near.lat, lon: near.lon, radius: 40, clockwise: true, speed: 5, alt: null, adjust: false });
    const ccw = planAction("orbit", [flying(1, px4)], { point: near, flyAlt: 30, orbit: { ...orbit, clockwise: false } });
    expect(ccw.rows[0].impact?.key).toBe("fleet.impact.orbitCcw");
    expect(ccw.action).toMatchObject({ alt: 30, clockwise: false });
    // ArduCopter's Circle mode climbs and descends with the throttle stick: never sent.
    const copter = planAction("orbit", [flying(1, { mode: "LOITER" })], { point: near, orbit });
    expect(copter.rows[0].skip?.key).toBe("fleet.skip.notForVehicle");
    expect(copter.sends).toBe(0);
    // ArduPlane flies its own airspeed.
    const plane = planAction("orbit", [flying(1, { class: "plane", vtol: "no", mode: "AUTO" })], { point: near, orbit });
    expect(plane.rows[0].impact?.key).toBe("fleet.impact.orbitCwOwn");
    expect(plane.rows[0].warnings.map((w) => w.key)).toEqual(["fleet.warn.toGuided"]);
    // Several vehicles on one circle would collide.
    const two = planAction("orbit", [flying(1, px4), flying(2, px4)], { point: near, orbit });
    expect(two.rows.every((r) => r.warnings.some((w) => w.key === "fleet.warn.sameCircle"))).toBe(true);
    // A dragged radius only changes the radius.
    const adj = planAction("orbit", [flying(1, { ...px4, mode: "ORBIT" })], { point: near, orbit: { ...orbit, radius: 60, adjust: true } });
    expect(adj.rows[0].impact?.key).toBe("fleet.impact.orbitRadius");
    expect(adj.rows[0].warnings).toEqual([]);
  });

  it("home, ROI and mission jumps need a slide only while armed", () => {
    expect(planAction("setHome", [veh(1)], { point: pt }).risky).toBe(false);
    expect(planAction("setHome", [flying(1)], { point: pt }).risky).toBe(true);
    expect(planAction("roi", [veh(1)], { point: pt }).risky).toBe(false);
    // Only a vehicle that turns to the point says so: a plane flies on.
    for (const [cls, turns] of [["copter", true], ["sub", true], ["plane", false], ["rover", false], ["boat", false]] as const) {
      const row = planAction("roi", [flying(1, { class: cls })], { point: pt }).rows[0];
      expect(row.warnings.some((w) => w.key === "fleet.warn.roiYaw")).toBe(turns);
      expect(row.impact?.key).toBe(turns ? "fleet.impact.roi" : "fleet.impact.roiGimbal");
    }
    // The ground there, counted from each vehicle's own home.
    const aim = planAction("roi", [flying(1), flying(2)], { point: pt, aimAlts: { 1: 45 } });
    expect(aim.action).toEqual({ kind: "roi", ...pt, alt: 0, alts: [[1, 45]] });
    expect(aim.rows.map((r) => r.warnings.some((w) => w.key === "fleet.warn.roiNoGround"))).toEqual([false, true]);
    expect(planAction("missionCurrent", [flying(1, { mode: "AUTO", wp_current: 2 })], { seq: 4 }).rows[0].impact?.key).toBe("fleet.impact.missionCurrentNow");
    expect(planAction("missionCurrent", [veh(1, { wp_current: 4 })], { seq: 4 }).rows[0].skip?.key).toBe("fleet.skip.atItem");
    expect(planAction("triggerCamera", [flying(1)]).risky).toBe(false);
    expect(planAction("gimbal", [flying(1)], { pitch: -90 }).action).toEqual({ kind: "gimbal", pitch: -90, yaw: 0 });
  });

  it("home and EKF origin: ground height, at the vehicle, slide while armed", () => {
    // The map's ground height goes with the point; none keeps home's altitude.
    expect(planAction("setHome", [veh(1)], { point: pt, pointAlt: 87.5 }).action).toEqual({ kind: "setHome", lat: pt.lat, lon: pt.lon, alt: 87.5 });
    expect(planAction("setOrigin", [veh(1)], { point: pt }).action).toEqual({ kind: "setOrigin", lat: pt.lat, lon: pt.lon, alt: null });
    // Home at the vehicle needs a position estimate.
    const cur = planAction("setHomeCurrent", [veh(1), veh(2, { has_position: false })]);
    expect(cur.action).toEqual({ kind: "setHomeCurrent" });
    expect(cur.rows[0].impact?.key).toBe("fleet.impact.setHomeCurrent");
    expect(cur.rows[1].skip?.key).toBe("fleet.skip.noPosition");
    expect(cur.risky).toBe(false);
    expect(planAction("setHomeCurrent", [flying(1)]).risky).toBe(true);
    // Origin: confirm while armed, and say what happens to one already set.
    expect(planAction("setOrigin", [veh(1, { gps_fix: 0 })], { point: pt }).risky).toBe(false);
    expect(planAction("setOrigin", [flying(1)], { point: pt }).risky).toBe(true);
    const keys = (v: FleetVehicle) => planAction("setOrigin", [v], { point: pt }).rows[0].warnings.map((w) => w.key);
    expect(keys(veh(1, { gps_fix: 0, has_origin: true, origin_lat: 59.9, origin_lon: 10.7 }))).toEqual(["fleet.warn.originKept"]);
    expect(keys(veh(1, { firmware: "px4", gps_fix: 0, has_origin: true, origin_lat: 59.9, origin_lon: 10.7 }))).toEqual(["fleet.warn.originMovesPx4"]);
    expect(keys(veh(1, { gps_fix: 0, has_origin: false }))).toEqual([]);
  });
});

describe("a mixed fleet: every vehicle gets its own meaning", () => {
  const mixed = () => [
    veh(1, { class: "copter", armed: true, airborne: true, alt_rel: 20, mode: "GUIDED" }),
    veh(2, { class: "plane", vtol: "no", armed: true, airborne: true, alt_rel: 80, mode: "AUTO" }),
    veh(3, { class: "plane", vtol: "yes", armed: true, airborne: true, alt_rel: 40, mode: "AUTO" }),
    veh(4, { class: "rover", armed: true, mode: "AUTO" }),
    veh(5, { class: "sub", armed: true, mode: "ALT_HOLD" }),
    veh(6, { firmware: "px4", armed: true, airborne: true, alt_rel: 20, mode: "MISSION" }),
    veh(7, { firmware: "generic", armed: true, mode: "UNKNOWN" }),
  ];
  const row = (p: ReturnType<typeof planAction>, s: number) => p.rows.find((r) => r.sysid === s)!;

  it("refuses everything but disarm on a vehicle of unknown type", () => {
    for (const kind of ["arm", "takeoff", "rtl", "land", "hold", "startMission", "flyTo", "orbit", "roi", "triggerCamera", "gimbal", "setHome"] as const) {
      const r = row(planAction(kind, mixed(), { mode: "RTL", point: { lat: 59.91, lon: 10.71 } }), 7);
      expect(r.skip?.key, kind).toBe("fleet.skip.unsupported");
      expect(r.impact).toBe(null);
    }
    const disarm = planAction("disarm", [veh(7, { firmware: "generic", armed: true })]);
    expect(disarm.rows[0].impact?.key).toBe("fleet.impact.disarm");
  });

  it("lands each vehicle its own way", () => {
    const p = planAction("land", mixed());
    expect(row(p, 1).impact?.key).toBe("fleet.impact.land");
    expect(row(p, 2).impact?.key).toBe("fleet.impact.landStart");
    expect(row(p, 3).impact?.key).toBe("fleet.impact.land");
    expect(row(p, 6).impact?.key).toBe("fleet.impact.land");
    // A plane whose parameters haven't loaded is checked by the core first.
    const unknown = planAction("land", [veh(8, { class: "plane", vtol: "unknown", airborne: true, armed: true, alt_rel: 50 })]);
    expect(unknown.rows[0].impact?.key).toBe("fleet.impact.landPlaneCheck");
  });

  it("does not send Land to a fixed-wing plane that holds no mission", () => {
    const plane = (p: Partial<FleetVehicle> = {}) => veh(2, { class: "plane", vtol: "no", armed: true, airborne: true, alt_rel: 80, mode: "TAKEOFF", dist_to_home: 900, ...p });
    // It lands by its mission's landing sequence: without a mission it can only refuse.
    const none = planAction("land", [plane({ mission_state: 1 })]);
    expect(none.sends).toBe(0);
    expect(none.rows[0].impact).toBe(null);
    expect(none.rows[0].skip?.key).toBe("fleet.skip.noLanding");
    // Its mission is known to have no landing: it isn't promised, but what the vehicle holds is its own to say.
    const bare = planAction("land", [plane({ mission_state: 3 })], { noLanding: [2] });
    expect(bare.sends).toBe(1);
    expect(bare.rows[0].impact?.key).toBe("fleet.impact.landNone");
    // With a mission, or when it doesn't say (0): sent, and the vehicle answers.
    for (const mission_state of [0, 2, 3, 4, 5]) {
      const p = planAction("land", [plane({ mission_state })]);
      expect(p.rows[0].impact?.key, String(mission_state)).toBe("fleet.impact.landStart");
      // The landing sequence ends at its own landing point: no "lands 900 m from home".
      expect(p.rows[0].warnings, String(mission_state)).toEqual([]);
    }
    // A copter or a QuadPlane lands where it is, mission or not.
    expect(planAction("land", [veh(1, { armed: true, airborne: true, alt_rel: 20, mission_state: 1, dist_to_home: 900 })]).rows[0].warnings[0].key).toBe("fleet.warn.landAway");
    expect(planAction("land", [veh(3, { class: "plane", vtol: "yes", armed: true, airborne: true, alt_rel: 40, mission_state: 1 })]).rows[0].impact?.key).toBe("fleet.impact.land");
  });

  it("takes a fixed-wing ArduPlane off in TAKEOFF mode", () => {
    const p = planAction("takeoff", [veh(4, { class: "plane", vtol: "no" })]);
    expect(p.sends).toBe(1);
    expect(p.rows[0].impact?.key).toBe("fleet.impact.takeoffPlane");
    expect(p.rows[0].warnings.map((w) => w.key)).toContain("fleet.warn.planeTakeoff");
  });

  it("never offers takeoff to rovers, boats or subs", () => {
    const ground = [
      veh(1, { class: "rover" }),
      veh(2, { class: "boat" }),
      veh(3, { class: "sub" }),
      veh(5, { class: "rover", firmware: "px4" }),
    ];
    const p = planAction("takeoff", ground);
    for (const r of p.rows) {
      expect(r.skip?.key).toBe("fleet.skip.noTakeoff");
      expect(r.impact).toBe(null);
    }
    expect(p.sends).toBe(0);
    expect(p.action).toMatchObject({ kind: "takeoff", alts: [] });
    const air = planAction("takeoff", [veh(1), veh(2, { class: "plane", vtol: "yes" }), veh(3, { firmware: "px4" })]);
    expect(air.sends).toBe(3);
  });

  it("only offers a mode to vehicles whose own table has it", () => {
    const modes = Object.fromEntries(
      mixed().map((v) => [v.sysid, kindOf(v.firmware, v.class, v.vtol).modes]),
    );
    // FBWB is mode 6 on a plane, the number Copter uses for RTL: only the planes get it.
    const p = planAction("mode", mixed(), { mode: "FBWB", modes });
    expect(p.rows.filter((r) => r.impact).map((r) => r.sysid)).toEqual([2, 3]);
    // QLAND only on the QuadPlane.
    const q = planAction("mode", mixed(), { mode: "QLAND", modes });
    expect(q.rows.filter((r) => r.impact).map((r) => r.sysid)).toEqual([3]);
  });

  it("returns each vehicle with its own mode", () => {
    const p = planAction("rtl", mixed());
    expect(p.rows.filter((r) => r.impact).map((r) => r.sysid)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rtlMode(mixed()[4])).toBe("SURFACE");
  });
});

describe("spaced start", () => {
  it("gives each vehicle after the first its wait, in send order", () => {
    const vs = [veh(3), veh(1), veh(2)];
    const plan = planAction("takeoff", vs, { takeoffAlt: 10, gap: 4 });
    expect(plan.gap).toBe(4);
    expect(plan.rows.map((r) => [r.sysid, r.delay])).toEqual([
      [1, undefined],
      [2, 4],
      [3, 8],
    ]);
  });

  it("only for takeoff and mission start, with more than one vehicle, capped", () => {
    expect(planAction("rtl", [veh(1, { armed: true }), veh(2, { armed: true })], { gap: 5 }).gap).toBe(0);
    expect(planAction("takeoff", [veh(1)], { gap: 5 }).gap).toBe(0);
    expect(planAction("startMission", [veh(1), veh(2)], { gap: 500 }).gap).toBe(120);
    expect(planAction("takeoff", [veh(1), veh(2)], { gap: -1 }).gap).toBe(0);
  });

  it("skipped vehicles don't take a turn", () => {
    const plan = planAction("takeoff", [veh(1), veh(2, { armed: true, airborne: true, alt_rel: 10 }), veh(3)], { gap: 3 });
    expect(plan.rows.find((r) => r.sysid === 3)?.delay).toBe(3);
    expect(plan.rows.find((r) => r.sysid === 2)?.delay).toBeUndefined();
  });
});

describe("pause, continue and change altitude", () => {
  it("pauses an ArduCopter mission in place, a plane by Loiter, with no slide", () => {
    const p = planAction("pause", [veh(1, { armed: true, airborne: true, mode: "AUTO" }), veh(2, { class: "plane", armed: true, airborne: true, mode: "AUTO" }), veh(3)]);
    expect(p.rows[0].impact?.key).toBe("fleet.impact.pauseInPlace");
    expect(p.rows[1].impact).toEqual({ key: "fleet.impact.pauseMission", vars: { from: "AUTO", to: "LOITER" } });
    expect(p.rows[2].skip?.key).toBe("fleet.skip.disarmed");
    expect(p.risky).toBe(false);
  });

  it("Pause after a finished mission only holds: there is nothing to continue", () => {
    const p = planAction("pause", [veh(1, { class: "rover", armed: true, mode: "AUTO", mission_state: 5 })]);
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.pauseMissionDone", vars: { from: "AUTO", to: "HOLD" } });
    // ArduCopter pauses AUTO in place, but not a finished one: it holds (BRAKE).
    const c = planAction("pause", [veh(1, { armed: true, mode: "AUTO", mission_state: 5 })]);
    expect(c.rows[0].impact?.key).toBe("fleet.impact.pauseMissionDone");
  });

  it("outside a mission, Pause is Hold", () => {
    const p = planAction("pause", [veh(1, { firmware: "px4", armed: true, airborne: true, mode: "POSCTL" })]);
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.hold", vars: { from: "POSCTL", to: "HOLD" } });
    expect(planAction("pause", [veh(1, { armed: true, mode: "AUTO", paused: "command" })]).rows[0].skip?.key).toBe("fleet.skip.alreadyPaused");
  });

  it("continues only vehicles Pause stopped, and needs a slide", () => {
    const p = planAction("continue", [veh(1, { armed: true, mode: "AUTO", paused: "command" }), veh(2, { firmware: "px4", armed: true, mode: "HOLD", paused: "mode", wp_current: 4 }), veh(3, { armed: true, mode: "BRAKE", paused: null })]);
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.continueInPlace", vars: { mode: "AUTO" } });
    expect(p.rows[1].impact).toEqual({ key: "fleet.impact.continueMode", vars: { from: "HOLD", to: "MISSION", n: 4 } });
    expect(p.rows[2].skip?.key).toBe("fleet.skip.notPaused");
    expect(p.risky).toBe(true);
  });

  it("changes altitude of flying aircraft only, warning when it leaves a mission", () => {
    const p = planAction("changeAlt", [veh(1, { armed: true, airborne: true, alt_rel: 30, mode: "AUTO" }), veh(2, { class: "rover", armed: true, airborne: true }), veh(3, { armed: true, airborne: false })], { flyAlt: 50 });
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.climbTo", vars: { from: 30, alt: 50 } });
    expect(p.rows[0].warnings.map((w) => w.key)).toContain("fleet.warn.leavesMission");
    expect(p.rows[1].skip?.key).toBe("fleet.skip.notForVehicle");
    expect(p.rows[2].skip?.key).toBe("fleet.skip.notFlying");
    expect(p.action).toEqual({ kind: "changeAlt", alt: 50 });
    expect(p.risky).toBe(true);
    const down = planAction("changeAlt", [veh(1, { firmware: "px4", armed: true, airborne: true, alt_rel: 40, mode: "POSCTL" })], { flyAlt: 3 });
    expect(down.rows[0].impact?.key).toBe("fleet.impact.descendTo");
    expect(down.rows[0].warnings.map((w) => w.key)).toEqual(["fleet.warn.toHold", "fleet.warn.lowAlt"]);
  });
});

describe("change speed", () => {
  it("sets airspeed on planes and ground speed on the rest, armed only", () => {
    const vs = [
      veh(1, { armed: true }),
      veh(2, { class: "plane", vtol: "yes", armed: true }),
      veh(3, { class: "rover", armed: true }),
      veh(4, { class: "sub", armed: true }),
      veh(5),
    ];
    const p = planAction("changeSpeed", vs, { speed: 8 });
    const row = (s: number) => p.rows.find((r) => r.sysid === s)!;
    expect(row(1).impact?.key).toBe("fleet.impact.speedGround");
    expect(row(2).impact?.key).toBe("fleet.impact.speedAir");
    expect(row(3).impact?.key).toBe("fleet.impact.speedGround");
    expect(row(4).skip?.key).toBe("fleet.skip.notForVehicle");
    expect(row(5).skip?.key).toBe("fleet.skip.disarmed");
    expect(p.action).toEqual({ kind: "changeSpeed", speed: 8 });
    expect(p.sends).toBe(3);
    expect(p.risky).toBe(false);
    expect(planAction("changeSpeed", vs, { speed: 0 }).sends).toBe(0);
    // Mode LOITER: ArduPilot only takes it in Auto and Guided.
    expect(row(1).warnings.map((w) => w.key)).toContain("fleet.warn.speedMode");
    const guided = planAction("changeSpeed", [veh(1, { armed: true, mode: "GUIDED" })], { speed: 8 });
    expect(guided.rows[0].warnings).toEqual([]);
    // The core's list per vehicle: a copter or rover in RTL takes it, a plane in LOITER doesn't.
    for (const v of [veh(1, { armed: true, mode: "RTL" }), veh(2, { class: "rover", armed: true, mode: "SMART_RTL" })])
      expect(planAction("changeSpeed", [v], { speed: 8 }).rows[0].warnings).toEqual([]);
    const plane = planAction("changeSpeed", [veh(3, { class: "plane", armed: true, mode: "RTL" })], { speed: 18 });
    expect(plane.rows[0].warnings.map((w) => w.key)).toContain("fleet.warn.speedMode");
  });
});

describe("modes that wait for arming", () => {
  const keys = (p: ReturnType<typeof planAction>, sysid: number) => p.rows.find((r) => r.sysid === sysid)!.warnings.map((w) => w.key);

  it("warns that TAKEOFF does nothing on a disarmed plane and offers arm and take off", () => {
    const vs = [veh(1, { class: "plane", mode: "MANUAL" }), veh(2, { class: "plane", mode: "MANUAL", armed: true }), veh(3, { mode: "STABILIZE" })];
    const p = planAction("mode", vs, { mode: "TAKEOFF" });
    expect(keys(p, 1)).toContain("fleet.warn.waitsForArming.takeoff");
    expect(keys(p, 2)).not.toContain("fleet.warn.waitsForArming.takeoff");
    expect(armFirstOffer(p, vs, "TAKEOFF")).toEqual({ intent: "takeoff", count: 1 });
  });

  it("warns for AUTO on a disarmed copter, not for LOITER", () => {
    const vs = [veh(1, { mode: "STABILIZE" })];
    expect(keys(planAction("mode", vs, { mode: "AUTO" }), 1)).toContain("fleet.warn.waitsForArming.mission");
    expect(armFirstOffer(planAction("mode", vs, { mode: "AUTO" }), vs, "AUTO")).toEqual({ intent: "mission", count: 1 });
    const loiter = planAction("mode", [veh(1, { mode: "STABILIZE" })], { mode: "LOITER" });
    expect(keys(loiter, 1)).toEqual([]);
    expect(armFirstOffer(loiter, vs, "LOITER")).toBeNull();
  });

  it("knows PX4's TAKEOFF and MISSION", () => {
    const vs = [veh(1, { firmware: "px4", mode: "POSCTL" })];
    expect(armFirstOffer(planAction("mode", vs, { mode: "TAKEOFF" }), vs, "TAKEOFF")?.intent).toBe("takeoff");
    expect(armFirstOffer(planAction("mode", vs, { mode: "MISSION" }), vs, "MISSION")?.intent).toBe("mission");
  });

  it("offers arm and fly for Start mission on disarmed vehicles", () => {
    const vs = [veh(1), veh(2, { armed: true })];
    const p = planAction("startMission", vs);
    expect(keys(p, 1)).toContain("fleet.warn.waitsForArming.mission");
    expect(armFirstOffer(p, vs, "")).toEqual({ intent: "mission", count: 1 });
  });

  it("shows a refused arming check before arm and takeoff", () => {
    const vs = [veh(1, { warning: "PreArm: Battery 1 unhealthy" }), veh(2, { warning: "EKF3 IMU0 origin set" })];
    const p = planAction("takeoff", vs, { takeoffAlt: 10 });
    expect(p.rows[0].warnings).toContainEqual({ key: "fleet.warn.prearm", vars: { text: "PreArm: Battery 1 unhealthy" } });
    expect(keys(p, 2)).not.toContain("fleet.warn.prearm");
  });

  it("Fly mission arms, takes off and flies; a plane uses its mission's own takeoff", () => {
    const vs = [veh(1), veh(2, { class: "plane" }), veh(3, { class: "rover" }), veh(4, { airborne: true, armed: true, mode: "AUTO" })];
    const p = planAction("flyMission", vs, { takeoffAlt: 15, takeoffStep: 3, gap: 4 });
    expect(p.rows[0].impact).toEqual({ key: "fleet.impact.flyMission", vars: { alt: 15, mode: "AUTO" } });
    expect(p.rows[1].impact?.key).toBe("fleet.impact.flyMissionOwn");
    expect(p.rows[2].impact?.key).toBe("fleet.impact.flyMissionOwn");
    expect(p.rows[3].skip?.key).toBe("fleet.skip.alreadyInMode");
    expect(p.risky).toBe(true);
    expect(p.action).toEqual({ kind: "flyMission", alt: 15, alts: [[1, 15]] });
    // Spaced start and the takeoff step, as for a fleet Takeoff.
    expect(p.gap).toBe(4);
    const two = planAction("flyMission", [veh(1), veh(2)], { takeoffAlt: 15, takeoffStep: 3 });
    expect(two.rows.map((r) => r.alt)).toEqual([15, 18]);
  });
});

describe("a mission on vehicles that hold none", () => {
  const vs = [veh(1, { mission_state: 1 }), veh(2, { mission_state: 1, firmware: "px4" }), veh(3, { mission_state: 2 })];

  it("Fly mission doesn't arm and take off a vehicle with nothing to fly", () => {
    const p = planAction("flyMission", vs, { takeoffAlt: 15 });
    expect(p.rows.map((r) => r.skip?.key)).toEqual(["armFirst.wait.noMission.title", "armFirst.wait.noMission.title", undefined]);
    expect(p.sends).toBe(1);
    // Nothing is said about a mission on board that isn't there.
    expect(p.rows[0].warnings.map((w) => w.key)).not.toContain("fleet.warn.missionOnBoard");
    expect(planAction("flyMission", vs.slice(0, 2)).sends).toBe(0);
  });

  it("Start mission says so too, and doesn't offer to arm for it", () => {
    const p = planAction("startMission", vs.slice(0, 2));
    expect(p.rows.map((r) => r.skip?.key)).toEqual(["armFirst.wait.noMission.title", "armFirst.wait.noMission.title"]);
    expect(armFirstOffer(p, vs.slice(0, 2), "")).toBeNull();
  });
});

describe("commands to a formation", () => {
  const air = (sysid: number, p: Partial<FleetVehicle> = {}) => veh(sysid, { class: "plane", armed: true, airborne: true, mode: "GUIDED", alt_rel: 100, ...p });
  const wingmen = { 2: { leader: 1, name: "DF3" }, 3: { leader: 1, name: "DF3" } };
  const pt = { lat: 59.95, lon: 10.75 };

  it("sends Fly to for the whole group to the leader only; its wingmen follow", () => {
    const plan = planAction("flyTo", [air(1), air(2, { lat: 59.901 }), air(3, { lat: 59.902 }), air(4)], { point: pt, flyAlt: 120, wingmen });
    expect(plan.rows.map((r) => r.skip?.key ?? r.impact?.key)).toEqual(["fleet.impact.flyTo", "fleet.skip.followsLeader", "fleet.skip.followsLeader", "fleet.impact.flyTo"]);
    expect(plan.rows[1].skip?.vars).toEqual({ leader: "DF3" });
    expect(plan.sends).toBe(2);
    if (plan.action.kind !== "flyTo") throw new Error("kind");
    // The group centre is worked out without the wingmen, so the leader goes
    // near the point and not off to the side by its place in the shape.
    expect(plan.action.points?.map((p) => p[0])).toEqual([1, 4]);
  });

  it("still sends a wingman its own command when its leader isn't in the group", () => {
    const plan = planAction("flyTo", [air(2), air(4)], { point: pt, flyAlt: 120, wingmen });
    expect(plan.rows.every((r) => r.impact?.key === "fleet.impact.flyTo")).toBe(true);
  });

  it("sends Return and Land to every vehicle", () => {
    for (const kind of ["rtl", "land"] as const) {
      const plan = planAction(kind, [air(1), air(2), air(3)], { wingmen });
      expect(plan.rows.some((r) => r.skip?.key === "fleet.skip.followsLeader")).toBe(false);
    }
  });
});

describe("what a vehicle can do at all", () => {
  const of = (firmware: string, cls: string) => ({ class: cls, vtol: "no", commands: table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === "no")!.commands }) as unknown as FleetVehicle;
  it("Land is no command of its own on a rover or boat: it is their Hold", () => {
    for (const cls of ["rover", "boat"]) for (const fw of ["ardupilot", "px4"]) expect(canLand(of(fw, cls))).toBe(false);
    for (const cls of ["copter", "plane"]) expect(canLand(of("ardupilot", cls))).toBe(true);
  });
  it("a submarine's Return and Land are both Surface", () => {
    expect(canLand(of("ardupilot", "sub"))).toBe(false);
    expect(surfaces([of("ardupilot", "sub")])).toBe(true);
    expect(surfaces([of("ardupilot", "sub"), of("ardupilot", "copter")])).toBe(false);
    expect(surfaces([])).toBe(false);
  });
  it("a rover never takes off", () => {
    expect(canTakeOff(of("ardupilot", "rover"))).toBe(false);
    expect(canTakeOff(of("ardupilot", "copter"))).toBe(true);
  });
});
