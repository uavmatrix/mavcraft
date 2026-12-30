import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { destination } from "./geo";
import { batteryEstimate, batteryParams, circleSpeed, DEFAULT_MODEL, flightOrder, heightOverGround, missionStats, newTrack, vehicleSpeeds, type SpeedModel } from "./missionStats";
import { buildProfile, routeVertices, sampleRoute } from "./terrainProfile";

const HOME = { lat: -35.363261, lon: 149.16523 };
const item = (command: number, p: Partial<MissionItem> = {}): MissionItem => ({ seq: 0, frame: 3, command, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 0, ...p });
const home = () => item(16, { frame: 0, x: HOME.lat, y: HOME.lon, z: 584 });
const at = (north: number, east: number) => {
  const a = destination(HOME.lat, HOME.lon, 0, north);
  const b = destination(a.lat, a.lon, 90, east);
  return { x: b.lat, y: b.lon };
};
const wp = (north: number, east: number, z: number, p: Partial<MissionItem> = {}) => item(16, { ...at(north, east), z, ...p });
const takeoff = (z: number) => item(22, { z });
const rtl = () => item(20, { frame: 2 });
/** No corner costs and simple rates, so the sums are easy to check. */
const plain: SpeedModel = { ...DEFAULT_MODEL, cruise: 10, up: 2, down: 1, landHigh: 1, land: 0.5, landSlowAlt: 10, accel: 0, circleAccel: 0, circleRate: Infinity, rtlAlt: null, rtlLoiterS: 0 };

describe("flightOrder", () => {
  it("unrolls DO_JUMP repeats", () => {
    const items = [home(), wp(0, 0, 10), wp(100, 0, 10), item(177, { frame: 2, param1: 1, param2: 2 }), wp(0, 100, 10)];
    expect(flightOrder(items)).toEqual({ order: [1, 2, 1, 2, 1, 2, 4], endless: false });
  });
  it("keeps a used-up jump used up when a later jump passes it again", () => {
    // ArduPilot: waypoint 1, then two DO_JUMP(1, 1) rows: three visits, not four.
    const items = [home(), wp(0, 0, 10), item(177, { frame: 2, param1: 1, param2: 1 }), item(177, { frame: 2, param1: 1, param2: 1 })];
    expect(flightOrder(items).order).toEqual([1, 1, 1]);
  });
  it("stops a jump-only loop that emits nothing", () => {
    const items = [home(), wp(0, 0, 10), item(177, { frame: 2, param1: 2, param2: 1e9 })];
    expect(flightOrder(items, 1000).endless).toBe(true);
  });
  it("flags a jump that repeats forever", () => {
    const items = [home(), wp(0, 0, 10), item(177, { frame: 2, param1: 1, param2: -1 })];
    expect(flightOrder(items).endless).toBe(true);
  });
});

describe("missionStats", () => {
  it("returns null without anything to fly", () => {
    expect(missionStats([], plain)).toBeNull();
    expect(missionStats([home()], plain)).toBeNull();
  });

  it("times takeoff, cruise and landing", () => {
    // Climb 20 m at 2 m/s, 100 m at 10 m/s, land: 10 m at 1 m/s + 10 m at 0.5 m/s.
    const s = missionStats([home(), takeoff(20), wp(100, 0, 20), item(21, { ...at(100, 0) })], plain)!;
    expect(s.time.climb).toBeCloseTo(10);
    expect(s.time.cruise).toBeCloseTo(10, 1);
    expect(s.time.descent).toBeCloseTo(30);
    expect(s.time.total).toBeCloseTo(50, 0);
    expect(s.distance).toBeCloseTo(100, 0);
    expect(s.end).toBe("land");
    expect(s.maxAlt).toBe(20);
  });

  it("gives a rover or boat no climb, descent or return height", () => {
    const m = { ...plain, rtlAlt: 30 };
    const plan = [home(), wp(100, 0, 30), wp(200, 0, 30), rtl()];
    const s = missionStats(plan, m, { surface: true, startAlt: 10 })!;
    // 200 m out and 200 m back at 10 m/s, nothing vertical.
    expect(s.time.climb).toBe(0);
    expect(s.time.descent).toBe(0);
    expect(s.time.cruise).toBeCloseTo(20, 1);
    expect(s.time.ret).toBeCloseTo(20, 1);
    expect(s.time.total).toBeCloseTo(40, 1);
    expect(s.maxAlt).toBe(0);
    // The same plan for an aircraft climbs 30 m at 2 m/s first.
    expect(missionStats(plan, m)!.time.climb).toBeGreaterThan(0);
  });

  it("lets a long climb dominate a short leg", () => {
    const s = missionStats([home(), takeoff(10), wp(10, 0, 50)], plain)!;
    // 40 m at 2 m/s takes longer than 10 m at 10 m/s.
    expect(s.time.climb).toBeCloseTo(5 + 20);
    expect(s.time.cruise).toBe(0);
    expect(s.end).toBe("air");
  });

  it("adds the RTL return: climb to RTL height, fly home, wait, land", () => {
    const m = { ...plain, rtlAlt: 30, rtlLoiterS: 5 };
    const s = missionStats([home(), takeoff(20), wp(200, 0, 20), rtl()], m)!;
    // 10 m up at 2, 200 m at 10, 5 s, 20 m at 1 then 10 m at 0.5.
    expect(s.time.ret).toBeCloseTo(5 + 20 + 5 + 20 + 20, 0);
    expect(s.returnDistance).toBeCloseTo(200, 0);
    expect(s.distance).toBeCloseTo(400, 0);
    expect(s.maxFromHome).toBeCloseTo(200, 0);
    expect(s.end).toBe("rtl");
  });

  it("planes return home and loiter instead of landing", () => {
    const s = missionStats([home(), takeoff(50), wp(1000, 0, 50), rtl()], { ...plain, fixedWing: true })!;
    expect(s.end).toBe("loiter");
    expect(s.time.ret).toBeCloseTo(100, 0);
  });

  it("ArduPlane reaches its return height on the way, up or down", () => {
    const plane = { ...plain, fixedWing: true, rtlSlope: true, rtlAlt: 100 };
    const to = (z: number, m = plane) => {
      const track = newTrack();
      const s = missionStats([home(), takeoff(z), wp(1000, 0, z), rtl()], m, { track })!;
      return [Math.round(s.time.ret), s.maxAlt, track.points.at(-1)!.alt];
    };
    expect(to(50)).toEqual([100, 100, 100]);
    expect(to(150)).toEqual([100, 150, 100]);
    // A vehicle that comes back level climbs first: 50 m at 2 m/s.
    expect(to(50, { ...plane, rtlSlope: false })).toEqual([125, 100, 100]);
  });

  it("follows DO_CHANGE_SPEED, delays and loiters", () => {
    const items = [home(), takeoff(10), item(178, { frame: 2, param1: 1, param2: 5 }), wp(100, 0, 10, { param1: 7 }), item(93, { frame: 2, param1: 3 }), item(19, { ...at(100, 0), z: 10, param1: 20 })];
    const s = missionStats(items, plain)!;
    expect(s.time.cruise).toBeCloseTo(20, 1);
    expect(s.time.hold).toBeCloseTo(7 + 3 + 20);
  });

  it("times loiter turns from their radius", () => {
    const s = missionStats([home(), takeoff(10), item(18, { ...at(0, 0), z: 10, param1: 2, param3: 50 })], plain)!;
    expect(s.time.hold).toBeCloseTo((2 * 2 * Math.PI * 50) / 10);
  });

  it("slows a copter down in tight loiter turns", () => {
    // Flown by ArduCopter 4.6.2 at 4.8 m/s: radius 20 m, WPNAV_SPEED 1000, WPNAV_ACCEL 250.
    const copter = vehicleSpeeds({ WPNAV_SPEED: { value: 1000 }, WPNAV_ACCEL: { value: 250 }, CIRCLE_RATE: { value: 20 } }, "ardupilot", "copter").model;
    expect(circleSpeed(10, 20, copter)).toBeCloseTo(5);
    expect(circleSpeed(10, 100, copter)).toBe(10); // wide enough for the cruise speed
    expect(circleSpeed(10, 20, { ...copter, circleRate: 5 })).toBeCloseTo((5 * Math.PI * 20) / 180);
    const s = missionStats([home(), takeoff(10), item(18, { ...at(0, 0), z: 10, param1: 2, param3: 20 })], { ...copter, cruise: 10 })!;
    expect(s.time.hold).toBeCloseTo((2 * 2 * Math.PI * 20) / 5);
    // CIRCLE_RATE 0: it stops on the circle and never gets around.
    expect(missionStats([home(), takeoff(10), item(18, { ...at(0, 0), z: 10, param1: 2, param3: 20 }), wp(100, 0, 10)], { ...copter, cruise: 10, circleRate: 0 })).toMatchObject({ open: true, end: "loiter" });
    // PX4 and planes keep their own speed.
    expect(circleSpeed(15, 20, vehicleSpeeds({}, "px4", "copter").model)).toBe(15);
    expect(circleSpeed(15, 20, vehicleSpeeds({}, "ardupilot", "plane").model)).toBe(15);
  });

  it("marks an unlimited loiter as open-ended", () => {
    const s = missionStats([home(), takeoff(10), item(17, { ...at(50, 0), z: 10 }), wp(100, 0, 10)], plain)!;
    expect(s.open).toBe(true);
    expect(s.end).toBe("loiter");
    expect(s.distance).toBeCloseTo(50, 0);
  });

  it("counts survey photos from the distance trigger", () => {
    const items = [home(), takeoff(10), wp(0, 0, 10), item(206, { frame: 2, param1: 10, param3: 1 }), wp(100, 0, 10), item(206, { frame: 2 }), wp(100, 100, 10)];
    // One at once, then every 10 m over 100 m; off for the last leg.
    expect(missionStats(items, plain)!.photos).toBe(11);
  });

  it("counts timed and fixed-count captures", () => {
    const items = [home(), takeoff(10), item(2000, { frame: 2, param3: 5 }), item(2000, { frame: 2, param2: 2 }), wp(100, 0, 10), item(2001, { frame: 2 }), wp(200, 0, 10)];
    // 5 fixed, then 1 at start + one every 2 s over the 10 s leg.
    expect(missionStats(items, plain)!.photos).toBe(5 + 1 + 5);
  });

  it("repeats jumped legs", () => {
    const items = [home(), takeoff(10), wp(0, 0, 10), wp(100, 0, 10), item(177, { frame: 2, param1: 2, param2: 1 })];
    const s = missionStats(items, plain)!;
    expect(s.distance).toBeCloseTo(300, 0);
  });

  it("charges a stop and a corner to a copter, nothing to a plane", () => {
    const items = [home(), takeoff(10), wp(0, 0, 10), wp(100, 0, 10), wp(100, 100, 10), wp(0, 100, 10)];
    const copter = missionStats(items, { ...plain, accel: 2.5 })!;
    const flat = missionStats(items, plain)!;
    // Start (v/2a) + two 90° corners (v/a × ½ each) + the final stop (v/a).
    expect(copter.time.total - flat.time.total).toBeCloseTo(2 + 2 + 2 + 4, 1);
    expect(missionStats(items, { ...plain, accel: 0, fixedWing: true })!.time.total).toBeCloseTo(flat.time.total);
  });

  it("lands where it is on a land without a position", () => {
    const s = missionStats([home(), takeoff(20), wp(100, 0, 20), item(21)], plain)!;
    expect(s.end).toBe("land");
    expect(s.time.descent).toBeCloseTo(30);
  });

  it("doesn't fly to an ROI", () => {
    const items = [home(), takeoff(10), wp(0, 0, 10), item(195, { ...at(0, 500), z: 10 }), wp(100, 0, 10)];
    expect(missionStats(items, plain)!.distance).toBeCloseTo(100, 0);
  });

  it("lands a plane along its approach, without a second descent", () => {
    const items = [home(), takeoff(50), wp(1000, 0, 50), item(21, { ...at(0, 0), z: 0 })];
    const s = missionStats(items, { ...plain, fixedWing: true, up: 5, down: 5 })!;
    // Approach: 1000 m at 10 m/s, descending 50 m at 5 m/s alongside.
    expect(s.time.total).toBeCloseTo(10 + 100 + 100, 0);
    expect(s.end).toBe("land");
  });

  it("changes climb and descent speed with DO_CHANGE_SPEED types 2 and 3", () => {
    const items = [home(), item(178, { frame: 2, param1: 2, param2: 4 }), takeoff(40), item(178, { frame: 2, param1: 3, param2: 4 }), item(30, { z: 0 })];
    const s = missionStats(items, plain)!;
    expect(s.time.climb).toBeCloseTo(10);
    expect(s.time.descent).toBeCloseTo(10);
  });

  it("counts a camera row only when it presses the shutter", () => {
    const row = (x: number) => [home(), takeoff(50), wp(100, 0, 50), item(203, { frame: 2, x }), rtl()];
    expect(missionStats(row(1), plain)!.photos).toBe(1);
    expect(missionStats(row(0), plain)!.photos).toBe(0);
  });

  it("flies loiter turns' circles for distance and photos", () => {
    const items = [home(), takeoff(10), wp(0, 0, 10), item(206, { frame: 2, param1: 50 }), item(18, { ...at(0, 0), z: 10, param1: 1, param3: 50 })];
    const s = missionStats(items, plain)!;
    // Out from the centre to the circle (ArduCopter flies to its edge first), then once around.
    expect(s.distance).toBeCloseTo(50 + 2 * Math.PI * 50, 0);
    expect(s.photos).toBe(7);
  });

  it("reads terrain-frame heights over the ground under them", () => {
    const items = [home(), takeoff(10), wp(100, 0, 30, { frame: 10, seq: 2 })];
    expect(missionStats(items, plain, { groundAt: (seq) => (seq === 2 ? 100 : null) })!.maxAlt).toBe(130);
    const guessed = missionStats(items, plain)!;
    expect(guessed.maxAlt).toBe(30);
    expect(guessed.terrainGuessed).toBe(true);
  });

  it("leaves a PX4 RTL that never lands open-ended", () => {
    const s = missionStats([home(), takeoff(20), wp(200, 0, 20), rtl()], { ...plain, rtlLoiterS: -1 })!;
    expect(s).toMatchObject({ end: "loiter", open: true });
    expect(s.time.ret).toBeCloseTo(20, 0);
  });

  it("reads absolute-frame heights against home", () => {
    const s = missionStats([home(), takeoff(10), wp(100, 0, 634, { frame: 0 })], plain)!;
    expect(s.maxAlt).toBeCloseTo(50);
  });
});

describe("vehicleSpeeds", () => {
  it("reads ArduCopter's cm/s parameters", () => {
    const v = vehicleSpeeds({ WPNAV_SPEED: { value: 800 }, WPNAV_SPEED_UP: { value: 300 }, WPNAV_SPEED_DN: { value: 200 }, LAND_SPEED: { value: 40 }, RTL_ALT: { value: 3000 }, RTL_LOIT_TIME: { value: 2000 } }, "ardupilot", "copter");
    expect(v.cruise).toBe(8);
    expect(v.model).toMatchObject({ up: 3, down: 2, land: 0.4, rtlAlt: 30, rtlLoiterS: 2, fixedWing: false });
  });
  it("reads ArduCopter 4.7's renamed parameters in m/s", () => {
    const v = vehicleSpeeds({ WP_SPD: { value: 6 }, WP_SPD_UP: { value: 2 }, WP_SPD_DN: { value: 1 } }, "ardupilot", "copter");
    expect(v.cruise).toBeCloseTo(6);
    expect(v.model.up).toBeCloseTo(2);
    expect(v.model.down).toBeCloseTo(1);
  });
  it("uses LAND_SPEED_HIGH for landings only", () => {
    const m = vehicleSpeeds({ WPNAV_SPEED_DN: { value: 150 }, LAND_SPEED_HIGH: { value: 250 } }, "ardupilot", "copter").model;
    expect(m.landHigh).toBe(2.5);
    expect(m.down).toBe(1.5);
    expect(vehicleSpeeds({ WPNAV_SPEED_DN: { value: 150 }, LAND_SPEED_HIGH: { value: 0 } }, "ardupilot", "copter").model.landHigh).toBe(1.5);
  });
  it("reads QuadPlane landing and RTL settings in their own units", () => {
    const m = vehicleSpeeds({ Q_WP_SPEED_UP: { value: 300 }, Q_WP_SPEED_DN: { value: 200 }, Q_LAND_FINAL_SPD: { value: 0.4 }, Q_LAND_FINAL_ALT: { value: 5 }, Q_RTL_ALT: { value: 25 }, Q_RTL_MODE: { value: 3 }, AIRSPEED_CRUISE: { value: 20 } }, "ardupilot", "plane", true);
    expect(m.cruise).toBe(20);
    expect(m.model).toMatchObject({ up: 3, down: 2, land: 0.4, landSlowAlt: 5, rtlAlt: 25, fixedWing: false });
  });
  it("takes a QuadPlane home at RTL_ALTITUDE, and lands it only when Q_RTL_MODE says so", () => {
    // As flown in ArduPlane SITL: with Q_RTL_MODE 0, the default, it circles over home and never lands.
    const m = (mode?: number) => vehicleSpeeds({ RTL_ALTITUDE: { value: 20 }, Q_RTL_ALT: { value: 15 }, ...(mode === undefined ? {} : { Q_RTL_MODE: { value: mode } }) }, "ardupilot", "plane", true).model;
    expect([undefined, 0, 1, 2, 3].map((x) => [m(x).rtlAlt, m(x).rtlLoiterS])).toEqual([[20, -1], [20, -1], [20, 0], [20, 0], [15, 0]]);
    const plan = [home(), takeoff(30), wp(1000, 0, 60), rtl()];
    expect(missionStats(plan, { ...m(0), cruise: 20 })).toMatchObject({ end: "loiter", open: true });
    expect(missionStats(plan, { ...m(1), cruise: 20 })).toMatchObject({ end: "rtl", open: false });
    // Planned before any vehicle told where home is.
    const nowhere = [{ ...home(), x: 0, y: 0 }, ...plan.slice(1)];
    expect(missionStats(nowhere, { ...m(0), cruise: 20 })).toMatchObject({ end: "loiter", open: true });
    expect(missionStats(nowhere, { ...m(1), cruise: 20 })).toMatchObject({ end: "rtl", open: false });
  });
  it("comes home at the height it has with RTL_ALT 0", () => {
    expect(vehicleSpeeds({ RTL_ALT: { value: 0 } }, "ardupilot", "copter").model.rtlAlt).toBeNull();
    expect(vehicleSpeeds({}, "ardupilot", "copter").model.rtlAlt).toBe(15);
  });
  it("keeps PX4's never-land RTL", () => {
    expect(vehicleSpeeds({ RTL_LAND_DELAY: { value: -1 } }, "px4", "copter").model.rtlLoiterS).toBe(-1);
  });
  it("reads ArduPlane and PX4", () => {
    const plane = vehicleSpeeds({ AIRSPEED_CRUISE: { value: 22 }, TECS_CLMB_MAX: { value: 4 } }, "ardupilot", "plane");
    expect(plane.cruise).toBe(22);
    expect(plane.model).toMatchObject({ up: 4, fixedWing: true, accel: 0 });
    expect(vehicleSpeeds({ TRIM_ARSPD_CM: { value: 1500 } }, "ardupilot", "plane").cruise).toBe(15);
    const px4 = vehicleSpeeds({ MPC_XY_CRUISE: { value: 7 }, MPC_Z_V_AUTO_UP: { value: 4 }, RTL_RETURN_ALT: { value: 40 } }, "px4", "copter");
    expect(px4.cruise).toBe(7);
    expect(px4.model).toMatchObject({ up: 4, rtlAlt: 40 });
    expect(vehicleSpeeds({ FW_AIRSPD_TRIM: { value: 16 } }, "px4", "plane").model.fixedWing).toBe(true);
  });
  it("falls back to defaults without parameters", () => {
    const v = vehicleSpeeds({}, "ardupilot", "copter");
    expect(v.cruise).toBeNull();
    expect(v.model.up).toBe(2.5);
    expect(v.fromVehicle).toBe(false);
  });
});

describe("battery", () => {
  it("estimates use and what is left", () => {
    const b = batteryEstimate(600, { capacity: 5000, startPct: 100, amps: 15, lowMah: 1000, critMah: 500 })!;
    expect(b.usedMah).toBeCloseTo(2500);
    expect(b.usedPct).toBeCloseTo(50);
    expect(b.leftPct).toBeCloseTo(50);
    expect(b.level).toBe("ok");
  });
  it("turns low and critical at the failsafe levels", () => {
    const base = { capacity: 5000, startPct: 100, lowMah: 1000, critMah: 500 };
    expect(batteryEstimate(600, { ...base, amps: 25 })!.level).toBe("low"); // 833 left
    expect(batteryEstimate(600, { ...base, amps: 28 })!).toMatchObject({ level: "crit", fromFailsafe: true }); // 333 left
    expect(batteryEstimate(600, { ...base, lowMah: null, critMah: null, amps: 25 })!).toMatchObject({ level: "low", fromFailsafe: false }); // 16.7 %
    // A critical level above the 20 % fallback low level still counts.
    expect(batteryEstimate(600, { ...base, lowMah: null, critMah: 1500, amps: 22.5 })!.level).toBe("crit"); // 1250 left
  });
  it("starts from the charge the battery has now", () => {
    expect(batteryEstimate(0, { capacity: 4000, startPct: 50, amps: 10, lowMah: null, critMah: null })!.leftMah).toBe(2000);
  });
  it("needs a current, and gives only mAh without a capacity", () => {
    expect(batteryEstimate(60, { capacity: 5000, startPct: 100, amps: null, lowMah: null, critMah: null })).toBeNull();
    expect(batteryEstimate(3600, { capacity: null, startPct: 100, amps: 2, lowMah: null, critMah: null })).toMatchObject({ usedMah: 2000, leftPct: null });
  });
  it("reads capacity and failsafes from ArduPilot and PX4", () => {
    expect(batteryParams({ BATT_CAPACITY: { value: 5200 }, BATT_LOW_MAH: { value: 1000 }, BATT_CRT_MAH: { value: 0 } }, "ardupilot")).toEqual({ capacity: 5200, lowMah: 1000, critMah: null });
    expect(batteryParams({ BAT1_CAPACITY: { value: 4000 }, BAT_LOW_THR: { value: 0.15 }, BAT_CRIT_THR: { value: 0.07 } }, "px4")).toEqual({ capacity: 4000, lowMah: 600, critMah: 280 });
    expect(batteryParams({ BAT1_CAPACITY: { value: -1 } }, "px4").capacity).toBeNull();
  });
});

describe("heightOverGround", () => {
  it("finds the lowest and highest clearance, skipping the climb out and the landing", () => {
    const items = [home(), takeoff(30), wp(0, 0, 30), wp(200, 0, 30), item(21, { ...at(300, 0) })];
    const v = routeVertices(items);
    const s = sampleRoute(v, 20);
    // Ground rises 15 m in the middle of the 200 m leg.
    const g = (lat: number) => (lat > at(80, 0).x && lat < at(120, 0).x ? 600 : 585);
    const p = buildProfile(v, s, s.map((x) => g(x.lat)), v.map((x) => g(x.lat)), 20);
    const h = heightOverGround(p)!;
    // Planned: home ground 585 + 30 = 615 AMSL.
    expect(h.min).toBeCloseTo(15);
    expect(h.max).toBeCloseTo(30);
  });
  it("counts the level flight a copter makes to a landing", () => {
    // The landing is on ground 40 m higher than home: flown to at 30 m over home, 10 m inside it.
    const items = [home(), takeoff(30), wp(0, 0, 30), item(21, { ...at(300, 0) })];
    const g = (lat: number) => (lat > at(250, 0).x ? 625 : 585);
    const of = (copter: boolean) => {
      const v = routeVertices(items, copter);
      const s = sampleRoute(v, 20);
      return heightOverGround(buildProfile(v, s, s.map((x) => g(x.lat)), v.map((x) => g(x.lat)), 20))!;
    };
    expect(of(true).min).toBeCloseTo(-10);
    // A plane's glide down to it counts where it is under the ground: it ends 40 m inside the rise.
    expect(of(false).min).toBeCloseTo(-40);
    // Down to level ground it is left out, however low it comes.
    const flat = routeVertices(items);
    const s = sampleRoute(flat, 20);
    expect(heightOverGround(buildProfile(flat, s, s.map(() => 585), flat.map(() => 585), 20))!.min).toBeCloseTo(30);
  });
  it("is null without ground data", () => {
    expect(heightOverGround(null)).toBeNull();
  });
});
