// Mission statistics for the Plan view: how long the flight takes (split into
// cruise, climb, descent, holds and the return home), how far it goes, how
// high it flies over the ground, how many photos it takes and how much of the
// battery it needs.
//
// Everything here is pure, so it is tested without a vehicle. Speeds come from
// the vehicle's own parameters where it has them (vehicleSpeeds), the battery
// use from the average current this vehicle drew in its last flights
// (energyLearn.ts) or what the user typed.
import type { MissionItem } from "./core";
import { bearingDeg, destination, distanceM } from "./geo";
import { CMD, isNavWithPosition, speedChange } from "./mission";
import { commandDef } from "./missionCommands";
import { paramValue, type Params } from "./paramNames";
import { legFloor, type Profile } from "./terrainProfile";

const NAV_LOITER_UNLIM = 17;
const NAV_LOITER_TURNS = 18;
const NAV_LOITER_TO_ALT = 31;
const NAV_CONTINUE_AND_CHANGE_ALT = 30;
const NAV_VTOL_TAKEOFF = 84;
const NAV_VTOL_LAND = 85;
const NAV_PAYLOAD_PLACE = 94;
const DO_DIGICAM_CONTROL = 203;
const DO_SET_CAM_TRIGG_DIST = 206;
const IMAGE_START_CAPTURE = 2000;
const IMAGE_STOP_CAPTURE = 2001;

const ABSOLUTE_FRAMES = new Set([0, 5]);
export const TERRAIN_FRAMES = new Set([10, 11]);

/** How the vehicle moves, in m/s, m/s² and metres. */
export interface SpeedModel {
  /** Horizontal speed until a DO_CHANGE_SPEED. */
  cruise: number;
  up: number;
  down: number;
  /** Landing descent rate above `landSlowAlt` (copters: LAND_SPEED_HIGH, else the waypoint descent rate). */
  landHigh: number;
  /** Final landing speed, and the height where the vehicle slows to it. */
  land: number;
  landSlowAlt: number;
  /** Horizontal acceleration; 0 for vehicles that don't stop at corners (planes). */
  accel: number;
  /** Loiter turns: the sideways acceleration the vehicle allows itself (0 = no limit), and its turn rate, deg/s (0 = it never gets around, Infinity = no limit). */
  circleAccel: number;
  circleRate: number;
  /** Fixed wing: climbs and turns while it flies on, and RTL loiters at home instead of landing. */
  fixedWing: boolean;
  /** RTL: lowest return height (null = return at the current height), speed (null = cruise), wait over home (negative = loiter there for good). */
  rtlAlt: number | null;
  rtlSpeed: number | null;
  rtlLoiterS: number;
  /** It flies to its return height on a straight slope to home (ArduPlane), instead of climbing first and coming back level. */
  rtlSlope: boolean;
}

export const DEFAULT_MODEL: SpeedModel = {
  cruise: 10,
  up: 2.5,
  down: 1.5,
  landHigh: 1.5,
  land: 0.5,
  landSlowAlt: 10,
  accel: 2.5,
  circleAccel: 1.25,
  circleRate: 20,
  fixedWing: false,
  rtlAlt: 15,
  rtlSpeed: null,
  rtlLoiterS: 5,
  rtlSlope: false,
};

/** Where each number came from, for the panel to say. */
export interface VehicleSpeeds {
  model: Omit<SpeedModel, "cruise">;
  /** The vehicle's own cruise speed, m/s, when it has one. */
  cruise: number | null;
  /** True when the rates are from the connected vehicle's parameters. */
  fromVehicle: boolean;
}

const pos = (v: number | undefined): v is number => v !== undefined && isFinite(v) && v > 0;
const pick = (...v: (number | undefined)[]) => v.find(pos);

/**
 * Speeds and rates from a vehicle's parameters. ArduPilot copter params are in
 * cm and cm/s (asked by their 4.6 names; paramValue converts the 4.7 ones).
 * Missing params fall back to each firmware's defaults.
 */
export function vehicleSpeeds(params: Params, firmware: string | null | undefined, cls: string | null | undefined, vtol = false): VehicleSpeeds {
  const p = (n: string) => paramValue(params, n, firmware);
  const has = Object.keys(params).length > 0;
  // Only ArduCopter slows down for loiter turns.
  const base = { ...DEFAULT_MODEL, circleAccel: 0, circleRate: Infinity };
  if (firmware === "px4") {
    // RTL_LAND_DELAY -1: loiter over home and never land.
    const landDelay = p("RTL_LAND_DELAY") ?? 0;
    const rtlLoiterS = landDelay < 0 ? -1 : landDelay;
    if (cls === "plane") {
      // A VTOL goes back to hovering over home and lands there (PX4 rtl_direct.cpp), a plane circles.
      const hover = vtol ? { fixedWing: false, rtlLoiterS, landHigh: pick(p("MPC_Z_V_AUTO_DN")) ?? 1.5, land: pick(p("MPC_LAND_SPEED")) ?? 0.7, landSlowAlt: pick(p("MPC_LAND_ALT2")) ?? 5 } : {};
      const cruise = pick(p("FW_AIRSPD_TRIM")) ?? null;
      return {
        cruise,
        fromVehicle: has,
        model: { ...base, up: pick(p("FW_T_CLMB_MAX")) ?? 5, down: pick(p("FW_T_SINK_MAX")) ?? 5, landHigh: pick(p("FW_T_SINK_MAX")) ?? 5, land: 1.5, landSlowAlt: 0, accel: 0, fixedWing: true, rtlAlt: pick(p("RTL_RETURN_ALT")) ?? 60, rtlSpeed: null, rtlLoiterS: 0, ...hover },
      };
    }
    if (cls === "rover" || cls === "boat") {
      return { cruise: pick(p("GND_SPEED_THR_SC"), p("RO_SPEED_LIM")) ?? null, fromVehicle: has, model: { ...base, up: 1, down: 1, accel: pick(p("RO_ACCEL_LIM")) ?? 1, rtlAlt: null, rtlLoiterS: 0, landSlowAlt: 0 } };
    }
    return {
      cruise: pick(p("MPC_XY_CRUISE")) ?? null,
      fromVehicle: has,
      model: {
        ...base,
        up: pick(p("MPC_Z_V_AUTO_UP")) ?? 3,
        down: pick(p("MPC_Z_V_AUTO_DN")) ?? 1.5,
        landHigh: pick(p("MPC_Z_V_AUTO_DN")) ?? 1.5,
        land: pick(p("MPC_LAND_SPEED")) ?? 0.7,
        landSlowAlt: pick(p("MPC_LAND_ALT2")) ?? 5,
        accel: pick(p("MPC_ACC_HOR")) ?? 3,
        rtlAlt: pick(p("RTL_RETURN_ALT")) ?? 60,
        rtlSpeed: null,
        rtlLoiterS,
      },
    };
  }
  // ALT_HOLD_RTL is in cm; RTL_ALTITUDE (4.7) in m. -1 means "return at the current height". 100 m is its default.
  const rtl = p("RTL_ALTITUDE") ?? p("ALT_HOLD_RTL");
  const planeRtl = rtl === undefined ? 100 : rtl < 0 ? null : p("RTL_ALTITUDE") !== undefined ? rtl : rtl / 100;
  if (cls === "plane" && !vtol) {
    const cruise = pick(p("AIRSPEED_CRUISE")) ?? (pick(p("TRIM_ARSPD_CM")) !== undefined ? p("TRIM_ARSPD_CM")! / 100 : null);
    return {
      cruise,
      fromVehicle: has,
      model: {
        ...base,
        up: pick(p("TECS_CLMB_MAX")) ?? 5,
        down: pick(p("TECS_SINK_MAX")) ?? 5,
        landHigh: pick(p("TECS_SINK_MAX")) ?? 5,
        land: pick(p("TECS_LAND_SINK")) ?? 0.25,
        landSlowAlt: pick(p("LAND_FLARE_ALT")) ?? 3,
        accel: 0,
        fixedWing: true,
        rtlAlt: planeRtl,
        rtlSpeed: null,
        rtlLoiterS: 0,
        rtlSlope: true,
      },
    };
  }
  if (cls === "rover" || cls === "boat") {
    return { cruise: pick(p("WP_SPEED"), p("CRUISE_SPEED")) ?? null, fromVehicle: has, model: { ...base, up: 1, down: 1, accel: pick(p("ATC_ACCEL_MAX")) ?? 1, rtlAlt: null, rtlLoiterS: 0, landSlowAlt: 0 } };
  }
  // ArduCopter, heli, and QuadPlane in VTOL flight use the copter navigation.
  const cms = (n: string, d: number) => {
    const v = p(n);
    return pos(v) ? v / 100 : d;
  };
  const si = (n: string, d: number) => pick(p(n)) ?? d;
  if (vtol && cls === "plane") {
    // QuadPlane: Q_WP_SPEED_UP/DN in cm/s; Q_LAND_FINAL_SPD (m/s), Q_LAND_FINAL_ALT and Q_RTL_ALT (m).
    const down = cms("Q_WP_SPEED_DN", 1.5);
    // It comes home on its wing at RTL_ALTITUDE and circles there, unless Q_RTL_MODE has it land: at home (1, 2), or with a QRTL from where it is (3).
    const mode = p("Q_RTL_MODE") ?? 0;
    return {
      cruise: pick(p("AIRSPEED_CRUISE")) ?? null,
      fromVehicle: has,
      model: {
        ...base,
        up: cms("Q_WP_SPEED_UP", 2.5),
        down,
        landHigh: down,
        land: si("Q_LAND_FINAL_SPD", 0.5),
        landSlowAlt: si("Q_LAND_FINAL_ALT", 6),
        accel: 2.5,
        fixedWing: false,
        rtlAlt: mode === 3 ? si("Q_RTL_ALT", 15) : planeRtl,
        rtlSpeed: null,
        rtlLoiterS: mode === 0 ? -1 : 0,
        rtlSlope: true,
      },
    };
  }
  const wpSpeed = pick(p("WPNAV_SPEED"));
  const down = cms("WPNAV_SPEED_DN", 1.5);
  const rtlLoiter = p("RTL_LOIT_TIME") ?? 5000;
  return {
    cruise: wpSpeed !== undefined ? wpSpeed / 100 : null,
    fromVehicle: has,
    model: {
      ...base,
      up: cms("WPNAV_SPEED_UP", 2.5),
      down,
      // A landing descends at LAND_SPEED_HIGH (0 = the waypoint descent rate) down to LAND_ALT_LOW.
      landHigh: cms("LAND_SPEED_HIGH", down),
      land: cms("LAND_SPEED", 0.5),
      landSlowAlt: cms("LAND_ALT_LOW", 10),
      accel: cms("WPNAV_ACCEL", 2.5),
      // AC_Circle::calc_velocities: half the acceleration, and never faster than CIRCLE_RATE.
      circleAccel: cms("WPNAV_ACCEL", 2.5) / 2,
      circleRate: Math.abs(p("CIRCLE_RATE") ?? 20),
      fixedWing: false,
      // RTL_ALT 0: at the height it has.
      rtlAlt: (p("RTL_ALT") ?? 1500) > 0 ? cms("RTL_ALT", 15) : null,
      rtlSpeed: pos(p("RTL_SPEED")) ? p("RTL_SPEED")! / 100 : null,
      rtlLoiterS: Math.max(0, rtlLoiter / 1000),
    },
  };
}

/** How fast the vehicle flies loiter turns of radius `r`, m, when it cruises at `v`, m/s: tight circles are flown slower. */
export function circleSpeed(v: number, r: number, m: Pick<SpeedModel, "circleAccel" | "circleRate">): number {
  const byAccel = m.circleAccel > 0 ? Math.sqrt(m.circleAccel * r) : Infinity;
  return Math.min(v, byAccel, (m.circleRate * Math.PI * r) / 180);
}

// ------------------------------------------------------------------ flight order

/**
 * Mission rows in the order the vehicle runs them, DO_JUMPs unrolled. Rows are
 * indexes into `items` (home, row 0, is left out). `endless` is true when a
 * jump repeats forever (repeat -1) or the order grew past `cap`.
 */
export function flightOrder(items: MissionItem[], cap = 20000): { order: number[]; endless: boolean } {
  const order: number[] = [];
  // Repeats left per jump row. Like the autopilot, a used-up jump stays used up for the
  // whole run, so a later jump back over it doesn't restart it.
  const left = new Map<number, number>();
  let i = 1;
  let steps = 0;
  while (i < items.length) {
    // Bound the work as well as the output: jump-only loops emit no rows.
    if (order.length >= cap || ++steps > cap * 4) return { order, endless: true };
    const it = items[i];
    if (it.command === CMD.DO_JUMP) {
      const target = Math.round(it.param1);
      const repeat = Math.round(it.param2);
      if (repeat < 0) return { order, endless: true };
      const n = left.has(i) ? left.get(i)! : repeat;
      if (n > 0 && target >= 1 && target < items.length) {
        left.set(i, n - 1);
        i = target;
        continue;
      }
      left.set(i, 0);
      i++;
      continue;
    }
    order.push(i);
    i++;
  }
  return { order, endless: false };
}

// ------------------------------------------------------------------ stats

export interface MissionStats {
  /** Seconds, by what the vehicle is doing. */
  time: { total: number; cruise: number; climb: number; descent: number; hold: number; ret: number };
  /** Horizontal distance flown, metres, the return home included. */
  distance: number;
  /** Of that, the flight back home after an RTL (or the straight line home when the mission ends in the air). */
  returnDistance: number;
  maxFromHome: number;
  /** Highest point over home, metres. */
  maxAlt: number;
  photos: number;
  /** How the mission ends. "air": no landing or RTL; the vehicle stays where the last item left it. */
  end: "land" | "rtl" | "loiter" | "air";
  /** A DO_JUMP repeats forever: the numbers cover one pass. */
  endless: boolean;
  /** Includes a wait the planner can't time (unlimited loiter, loiter to altitude, RTL that never lands). */
  open: boolean;
  /** Terrain-frame heights were taken as heights over home, for want of elevation data. */
  terrainGuessed: boolean;
}

/** What the vehicle is doing on a stretch of the flight track. */
export type Phase = "cruise" | "climb" | "descent" | "hold" | "ret";

/**
 * One corner of the flight track: where the vehicle is `t` seconds after the
 * mission starts. The vehicle moves in a straight line (position and height
 * together) from one point to the next, as ArduPilot and PX4 fly a leg.
 */
export interface TrackPoint {
  t: number;
  lat: number;
  lon: number;
  /** Height over home, metres. */
  alt: number;
  /** Index into `Track.order` of the mission row being flown (-1 before the first). */
  k: number;
  /** That mission row. */
  seq: number;
  /** What the vehicle does from this point to the next. */
  phase: Phase;
}

/** The flight as a timeline, filled in by missionStats when asked for. */
export interface Track {
  points: TrackPoint[];
  /** Mission rows in flight order (DO_JUMPs unrolled), as flightOrder gives them. */
  order: number[];
  /** Seconds into the flight of every picture taken. */
  shots: number[];
}

export const newTrack = (): Track => ({ points: [], order: [], shots: [] });

export interface StatsOptions {
  /** Height over home the mission starts from (already in the air). */
  startAlt?: number;
  /**
   * Ground height over home's ground at a mission row, metres, for terrain-frame
   * items (10, 11). From the terrain profile; null when not known.
   */
  groundAt?: (seq: number) => number | null;
  /** Filled in with the flight as a timeline (see Track). */
  track?: Track;
  /**
   * A rover or boat (lib/mission.ts ignoresAltitude): it drives every row at the
   * height of the ground or water, so no climb, descent or return height.
   */
  surface?: boolean;
  /** Where a Return from a place ends when not over home (a rally point), and the height over home it is flown at (lib/returnTo.ts returnPlace). */
  returnPlace?: (from: { lat: number; lon: number }) => { lat: number; lon: number; alt: number | null } | null;
}

/**
 * Walk the mission as the vehicle would fly it. Corner and stop costs come
 * from `accel`: a vehicle that stops (or nearly stops) at a turn loses about
 * v/a seconds over flying straight through it.
 */
export function missionStats(items: MissionItem[], m: SpeedModel, opt: StatsOptions = {}): MissionStats | null {
  const home = items[0];
  if (!home || !items.slice(1).some((it) => isNavWithPosition(it) || it.command === CMD.NAV_TAKEOFF || it.command === NAV_VTOL_TAKEOFF)) return null;
  const homeOk = home.x !== 0 || home.y !== 0;
  const time = { total: 0, cruise: 0, climb: 0, descent: 0, hold: 0, ret: 0 };
  const startAlt = opt.surface ? 0 : (opt.startAlt ?? 0);
  const out: MissionStats = { time, distance: 0, returnDistance: 0, maxFromHome: 0, maxAlt: startAlt, photos: 0, end: "air", endless: false, open: false, terrainGuessed: false };
  const { order, endless } = flightOrder(items);
  out.endless = endless;
  const track = opt.track;
  if (track) {
    track.points = [];
    track.shots = [];
    track.order = order;
  }
  // The row being flown, for the track.
  let curK = -1;
  let curSeq = 0;
  let phase: Phase = "climb";

  let lat = homeOk ? home.x : NaN;
  let lon = homeOk ? home.y : NaN;
  let alt = startAlt;
  let v = m.cruise > 0 ? m.cruise : DEFAULT_MODEL.cruise;
  // DO_CHANGE_SPEED can change the climb and descent rates too.
  let up = m.up;
  let down = m.down;
  let heading: number | null = null;
  let moving = false; // flying at speed, so a stop costs v/a
  // Camera: distance trigger (metres between shots, 0 = off), interval capture.
  let trig = 0;
  let trigAcc = 0;
  let capInterval = 0;
  let capAcc = 0;

  /** Add the vehicle's place now to the track; `next` is what it does from here. */
  const mark = (next: Phase = phase) => {
    phase = next;
    if (!track || !isFinite(lat)) return;
    const p = track.points;
    const last = p[p.length - 1];
    const pt: TrackPoint = { t: time.total, lat, lon, alt, k: curK, seq: curSeq, phase: next };
    // Nothing moved and no time passed: update in place.
    if (last && last.t === pt.t && last.lat === lat && last.lon === lon && last.alt === alt) p[p.length - 1] = pt;
    else p.push(pt);
  };
  const shot = (at: number) => track?.shots.push(at);

  const rel = (it: MissionItem) => {
    if (opt.surface) return 0;
    if (ABSOLUTE_FRAMES.has(it.frame)) return it.z - home.z;
    if (TERRAIN_FRAMES.has(it.frame)) {
      const g = opt.groundAt?.(it.seq) ?? null;
      if (g === null) {
        out.terrainGuessed = true;
        return it.z;
      }
      return g + it.z;
    }
    return it.z;
  };
  /** Distance flown at speed: feeds the distance camera trigger. The leg ran from `t0` for `dt` seconds. */
  const travelled = (d: number, t0 = time.total, dt = 0) => {
    out.distance += d;
    if (trig > 0) {
      let at = -trigAcc; // distance into the leg of the next picture, less a trigger spacing
      trigAcc += d;
      while (trigAcc >= trig) {
        out.photos++;
        trigAcc -= trig;
        at += trig;
        shot(t0 + (d > 0 ? (Math.max(0, at) / d) * dt : 0));
      }
    }
  };
  const spend = (s: number, kind: "cruise" | "climb" | "descent" | "hold" | "ret") => {
    if (!(s > 0)) return;
    time[kind] += s;
    time.total += s;
    if (capInterval > 0) {
      let at = time.total - s - capAcc;
      capAcc += s;
      while (capAcc >= capInterval) {
        out.photos++;
        capAcc -= capInterval;
        at += capInterval;
        shot(at);
      }
    }
  };
  const stop = (kind: "cruise" | "ret" = "cruise") => {
    if (moving && m.accel > 0) {
      mark(kind);
      spend(v / m.accel, kind);
      mark();
    }
    moving = false;
  };
  const vertical = (to: number, kind: "climb" | "descent" | "ret" = to > alt ? "climb" : "descent") => {
    const dz = to - alt;
    if (Math.abs(dz) < 1e-6) return;
    mark(kind);
    spend(dz > 0 ? dz / up : -dz / down, kind);
    alt = to;
    out.maxAlt = Math.max(out.maxAlt, alt);
    mark();
  };
  /** Fly from here to a point and height; climbs and descents overlap the horizontal leg. */
  const legTo = (tlat: number, tlon: number, talt: number, speed: number, ret = false) => {
    if (!isFinite(lat)) [lat, lon] = [tlat, tlon];
    const d = distanceM(lat, lon, tlat, tlon);
    const dz = talt - alt;
    const tv = dz > 0 ? dz / up : -dz / down;
    const th = d / speed;
    if (d > 0.5) {
      const b = bearingDeg(lat, lon, tlat, tlon);
      // Corner: slow down in proportion to how sharp the turn is.
      if (m.accel > 0) {
        mark(ret ? "ret" : "cruise");
        if (!moving) spend(speed / m.accel / 2, ret ? "ret" : "cruise");
        else if (heading !== null) {
          const turn = Math.abs(((b - heading + 540) % 360) - 180);
          spend((speed / m.accel) * (turn / 180), ret ? "ret" : "cruise");
        }
      }
      heading = b;
      moving = true;
    }
    const legKind: Phase = ret ? "ret" : th >= tv ? "cruise" : dz > 0 ? "climb" : "descent";
    mark(legKind);
    const t0 = time.total;
    spend(Math.max(th, tv), legKind);
    travelled(d, t0, time.total - t0);
    if (ret) out.returnDistance += d;
    lat = tlat;
    lon = tlon;
    alt = talt;
    out.maxAlt = Math.max(out.maxAlt, alt);
    if (homeOk) out.maxFromHome = Math.max(out.maxFromHome, distanceM(home.x, home.y, lat, lon));
    mark();
  };
  /** A vertical landing from here: fast down to landSlowAlt, then slow. */
  const land = (kind: "descent" | "ret" = "descent") => {
    const slow = Math.min(alt, Math.max(0, m.landSlowAlt));
    mark(kind);
    spend((alt - slow) / m.landHigh, kind);
    alt = slow;
    mark();
    spend(slow / m.land, kind);
    alt = 0;
    mark();
  };

  mark("climb");
  for (let k = 0; k < order.length; k++) {
    const i = order[k];
    const it = items[i];
    const def = commandDef(it.command);
    // The row being flown changes when a navigation row starts; DO rows run alongside it.
    if (def ? def.cat === "nav" : it.command < 100) {
      curK = k;
      curSeq = i;
      mark();
    }
    const params: [number, number, number, number] = [it.param1, it.param2, it.param3, it.param4];
    switch (it.command) {
      case CMD.DO_CHANGE_SPEED: {
        const set = speedChange(it);
        if (set?.sets === "up") up = set.v;
        else if (set?.sets === "down") down = set.v;
        else if (set) v = set.v;
        continue;
      }
      case DO_SET_CAM_TRIGG_DIST:
        trig = Math.max(0, it.param1);
        trigAcc = 0;
        if (trig > 0 && it.param3 === 1) {
          out.photos++;
          shot(time.total);
        }
        continue;
      case DO_DIGICAM_CONTROL:
        // Without the shutter (parameter 5) it only zooms or locks the focus.
        if (Math.round(it.x) !== 1) continue;
        out.photos++;
        shot(time.total);
        continue;
      case IMAGE_START_CAPTURE: {
        const total = Math.round(it.param3);
        if (total > 0) {
          out.photos += total;
          for (let j = 0; j < total; j++) shot(time.total + j * Math.max(0, it.param2));
        } else if (it.param2 > 0) {
          capInterval = it.param2;
          capAcc = 0;
          out.photos++;
          shot(time.total);
        } else {
          out.photos++;
          shot(time.total);
        }
        continue;
      }
      case IMAGE_STOP_CAPTURE:
        capInterval = 0;
        continue;
      case CMD.NAV_TAKEOFF:
      case NAV_VTOL_TAKEOFF:
        vertical(Math.max(alt, rel(it)), "climb");
        continue;
      case NAV_CONTINUE_AND_CHANGE_ALT:
        vertical(rel(it));
        continue;
      case CMD.NAV_RETURN_TO_LAUNCH: {
        // A wait that never ends circles or hovers over home, also when home isn't known yet.
        out.open = !m.fixedWing && m.rtlLoiterS < 0;
        out.end = m.fixedWing || out.open ? "loiter" : "rtl";
        if (!homeOk) break;
        stop();
        const place = opt.returnPlace?.({ lat, lon }) ?? { lat: home.x, lon: home.y, alt: m.rtlAlt };
        const at = opt.surface ? null : place.alt;
        // Up to its return height first, unless it flies there in a straight line.
        if (at !== null && alt < at && !m.rtlSlope) vertical(at, "ret");
        legTo(place.lat, place.lon, m.rtlSlope ? (at ?? alt) : alt, m.rtlSpeed ?? v, true);
        stop("ret");
        if (out.end === "rtl") {
          spend(m.rtlLoiterS, "ret");
          land("ret");
        }
        break;
      }
      default:
        break;
    }
    if (it.command === CMD.NAV_RETURN_TO_LAUNCH) break;
    const isLand = it.command === CMD.NAV_LAND || it.command === NAV_VTOL_LAND;
    // A landing without a position lands where the vehicle is.
    if (isLand && !isNavWithPosition(it)) {
      stop();
      land();
      out.end = "land";
      break;
    }
    // Only navigation commands are flown to; a DO command with a position (ROI) is not.
    if (isNavWithPosition(it) && (def ? def.cat === "nav" : it.command < 80)) {
      if (isLand && m.fixedWing) {
        // A plane descends along the final approach to the touchdown height.
        legTo(it.x, it.y, Math.min(alt, rel(it)), v);
        stop();
        alt = 0;
        mark();
        out.end = "land";
        break;
      }
      const talt = isLand || it.command === NAV_PAYLOAD_PLACE ? alt : rel(it);
      const turns = it.command === NAV_LOITER_TURNS ? Math.max(0, it.param1) : 0;
      const r = Math.abs(it.param3) || 30;
      // Loiter turns: the vehicle flies to the nearest point on the circle, then
      // around it (ArduCopter ModeAuto::circle_movetoedge_start); param3 < 0 turns counter-clockwise.
      const from = isFinite(lat) && distanceM(it.x, it.y, lat, lon) > 0.5 ? bearingDeg(it.x, it.y, lat, lon) : (heading ?? 0);
      const edge = turns > 0 ? destination(it.x, it.y, from, r) : null;
      if (edge) legTo(edge.lat, edge.lon, talt, v);
      else legTo(it.x, it.y, talt, v);
      if (isLand) {
        stop();
        land();
        out.end = "land";
        break;
      }
      if (it.command === NAV_LOITER_UNLIM || (turns > 0 && m.circleRate === 0)) {
        out.open = true;
        out.end = "loiter";
        break;
      }
      if (it.command === NAV_LOITER_TO_ALT) out.open = true;
      if (turns > 0) {
        stop();
        const ccw = it.param3 < 0;
        const steps = Math.max(8, Math.ceil(turns * 36));
        const seg = (turns * 2 * Math.PI * r) / steps;
        const around = circleSpeed(v, r, m);
        mark("hold");
        for (let j = 1; j <= steps; j++) {
          const t0 = time.total;
          spend(seg / around, "hold");
          travelled(seg, t0, time.total - t0);
          const p = destination(it.x, it.y, from + ((ccw ? -360 : 360) * turns * j) / steps, r);
          lat = p.lat;
          lon = p.lon;
          mark();
        }
        heading = null;
      }
      const hold = def?.holdS ? Math.max(0, def.holdS(params)) : 0;
      if (hold > 0) {
        stop();
        mark("hold");
        spend(hold, "hold");
        mark();
      }
    } else if (def?.holdS) {
      const hold = Math.max(0, def.holdS(params));
      if (hold > 0) {
        stop();
        mark("hold");
        spend(hold, "hold");
        mark();
      }
    }
  }
  if (out.end === "air") stop();
  return out;
}

// ------------------------------------------------------------------ battery

export interface BatteryInput {
  /** Pack size, mAh (BATT_CAPACITY / BAT1_CAPACITY); null when not set. */
  capacity: number | null;
  /** Charge at the start, percent. */
  startPct: number;
  /** Average current in flight, amps. */
  amps: number | null;
  /** Failsafe levels as mAh left (ArduPilot BATT_LOW_MAH / BATT_CRT_MAH, PX4 thresholds × capacity). */
  lowMah: number | null;
  critMah: number | null;
}

export interface BatteryEstimate {
  usedMah: number;
  /** Of the pack, percent; null without a capacity. */
  usedPct: number | null;
  /** Left at the end of the flight. */
  leftMah: number | null;
  leftPct: number | null;
  /** ok, low (under the low failsafe, or 20 % without one), crit (critical failsafe, 10 %, or empty). */
  level: "ok" | "low" | "crit";
  /** True when the levels come from the vehicle's own failsafe parameters. */
  fromFailsafe: boolean;
}

/** Battery use for a flight of `seconds`. Null without a current to go on. */
export function batteryEstimate(seconds: number, b: BatteryInput): BatteryEstimate | null {
  if (!(b.amps !== null && b.amps > 0) || !(seconds >= 0)) return null;
  const usedMah = (b.amps * 1000 * seconds) / 3600;
  if (!(b.capacity !== null && b.capacity > 0)) return { usedMah, usedPct: null, leftMah: null, leftPct: null, level: "ok", fromFailsafe: false };
  const startMah = (b.capacity * Math.min(100, Math.max(0, b.startPct))) / 100;
  const leftMah = startMah - usedMah;
  const leftPct = (leftMah / b.capacity) * 100;
  const fromFailsafe = (b.lowMah ?? 0) > 0 || (b.critMah ?? 0) > 0;
  const low = (b.lowMah ?? 0) > 0 ? b.lowMah! : b.capacity * 0.2;
  const crit = (b.critMah ?? 0) > 0 ? b.critMah! : b.capacity * 0.1;
  // Critical first, on its own: a configured critical level above the fallback low one still counts.
  const level = leftMah <= 0 || leftMah <= crit ? "crit" : leftMah <= low ? "low" : "ok";
  return { usedMah, usedPct: (usedMah / b.capacity) * 100, leftMah, leftPct, level, fromFailsafe };
}

/** Pack size and failsafe levels from the vehicle's parameters (battery 1). */
export function batteryParams(params: Params, firmware: string | null | undefined): Pick<BatteryInput, "capacity" | "lowMah" | "critMah"> {
  const p = (n: string) => paramValue(params, n, firmware);
  if (firmware === "px4") {
    const cap = p("BAT1_CAPACITY") ?? p("BAT_CAPACITY");
    const capacity = cap !== undefined && cap > 0 ? cap : null;
    const frac = (n: string) => {
      const f = p(n);
      return capacity !== null && f !== undefined && f > 0 ? capacity * f : null;
    };
    return { capacity, lowMah: frac("BAT_LOW_THR"), critMah: frac("BAT_CRIT_THR") };
  }
  const cap = p("BATT_CAPACITY");
  const mah = (n: string) => {
    const v = p(n);
    return v !== undefined && v > 0 ? v : null;
  };
  return { capacity: cap !== undefined && cap > 0 ? cap : null, lowMah: mah("BATT_LOW_MAH"), critMah: mah("BATT_CRT_MAH") };
}

// ------------------------------------------------------------------ terrain

/**
 * Lowest and highest height over the ground along the route, from the terrain
 * profile. The lowest skips the climb out of home, and the descent into a
 * landing (not the level flight a copter makes to one) but for where it is
 * under the ground, like the profile's clearance warnings (legFloor).
 */
export function heightOverGround(p: Profile | null): { min: number; max: number } | null {
  if (!p) return null;
  const firstAir = p.vertices[0]?.seq === 0 ? 2 : 1;
  let min = Infinity;
  let max = -Infinity;
  p.samples.forEach((s, i) => {
    const a = p.planned[i];
    const g = p.ground[i];
    if (a === null || g === null) return;
    const h = a - g;
    max = Math.max(max, h);
    const floor = legFloor(p.vertices[s.to], Infinity);
    if (s.to >= firstAir && floor !== null && h < floor) min = Math.min(min, h);
  });
  if (!isFinite(max)) return null;
  return { min: isFinite(min) ? min : max, max };
}
