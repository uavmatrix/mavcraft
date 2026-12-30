// What a fleet command will do to each vehicle, worked out before it is sent,
// so the confirmation shows its impact per vehicle. Pure functions (tested).
import type { FleetAction, FleetVehicle } from "./core";
import { speedTakesEffect, validSpeed } from "./speed";
import { fmtUnit } from "./units";
import { waitsForArming, type ArmIntent } from "./armIntent";
import { isolate } from "./bidi";

export type ActionKind = FleetAction["kind"];

/**
 * The mode each generic action switches to on vehicle `v`, as the core sends
 * it (from the core's per-vehicle command table, never worked out here).
 * null: the action does not apply to this vehicle and the core refuses it.
 */
export function rtlMode(v: FleetVehicle) {
  return v.commands?.rtl ?? null;
}
export function landMode(v: FleetVehicle) {
  const l = v.commands?.land;
  return l?.type === "mode" ? l.mode : null;
}
export function autoMode(v: FleetVehicle) {
  return v.commands?.mission ?? null;
}
/** A PX4 vehicle in its Hold mode may still be flying to a point it was sent to: Hold and Pause stop it there. */
const underWayInHold = (v: FleetVehicle) => v.commands.holds_in_hold && (v.airborne || !v.commands.change_alt);

export function holdMode(v: FleetVehicle) {
  return v.commands?.hold ?? null;
}

/** Modes that need a pilot on the sticks; risky to select in the air. */
const MANUAL = ["STABILIZE", "ACRO", "ALT_HOLD", "MANUAL", "STABILIZED", "ALTCTL", "POSCTL", "FBWA", "FBWB", "TRAINING", "SPORT", "DRIFT"];

/** A translation key with values, so the UI can render it in any language. */
export interface Msg {
  key: string;
  vars?: Record<string, string | number>;
}

export interface PlanRow {
  sysid: number;
  /** What will happen; null when the vehicle is skipped. */
  impact: Msg | null;
  /** Why the vehicle is skipped (it is not sent anything). */
  skip?: Msg;
  /** Things to know before confirming. */
  warnings: Msg[];
  /** Per-vehicle altitude for staggered takeoff and RTL. */
  alt?: number;
  /** Seconds this vehicle waits for its turn (spaced start), when > 0. */
  delay?: number;
}

export interface Plan {
  kind: ActionKind;
  rows: PlanRow[];
  /** Vehicles that will actually be sent the command. */
  sends: number;
  /** Needs slide-to-confirm (everything that moves or arms a vehicle). */
  risky: boolean;
  action: FleetAction;
  /** Seconds between vehicles (spaced start); 0 = all at once. */
  gap: number;
}

export interface PlanOptions {
  mode?: string;
  takeoffAlt?: number;
  /** Takeoff: the height for fixed-wing planes, m (they circle there: a copter's hover height is too low). */
  planeTakeoffAlt?: number;
  takeoffStep?: number;
  rtlBase?: number;
  rtlStep?: number;
  /** Stagger RTL altitudes (off: every vehicle uses its own setting). */
  stagger?: boolean;
  /** Modes each vehicle offers, by sysid (when known). */
  modes?: Record<number, string[]>;
  /** Map commands: the clicked or typed point. */
  point?: { lat: number; lon: number };
  /** Ground height at `point` above sea level, m, when known (Set home, Set EKF origin). */
  pointAlt?: number | null;
  /** Point camera: the ground at `point` above each vehicle's home, m, by sysid (when known). */
  aimAlts?: Record<number, number>;
  /** "roi": the aim each vehicle's lookup began as (`core.aimBegin`); the core drops it if the camera was aimed again since. */
  aims?: Record<number, number>;
  /** Fly To altitude above home, m; null keeps each vehicle's altitude. */
  flyAlt?: number | null;
  /** Fly To with several vehicles: keep their offsets from the group centre. */
  formation?: boolean;
  /** Gimbal angles, degrees. */
  pitch?: number;
  yaw?: number;
  /** Takeoff and Start mission: seconds between vehicles, in send order. */
  gap?: number;
  /** Jump to: the mission item (app numbering, 0 = home) or a JUMP_TAG tag. */
  seq?: number;
  tag?: number;
  /** The vehicles whose mission is known to have no landing sequence (planOnVehicle.ts lacksLanding). */
  noLanding?: number[];
  /** Loiter radius, m; negative circles anticlockwise. */
  loiterRadius?: number;
  /** Change speed: the new speed, m/s. */
  speed?: number;
  /** VTOL transition: to forward flight, or back to hover. */
  forward?: boolean;
  /** Orbit here: radius (m), direction, speed (m/s; 0 = the vehicle's own), and
   * `adjust` when only the radius of a running orbit changes. Altitude is `flyAlt`. */
  orbit?: OrbitOptions;
  /**
   * Wingmen flying in a formation now: wingman sysid → its leader's sysid and
   * name. A command in `TO_LEADER` sent to a group that holds the leader goes
   * to the leader only, and its wingmen follow it.
   */
  wingmen?: Record<number, { leader: number; name: string }>;
}

/**
 * Commands that move the group: sent to a selection with a formation leader
 * in it, they go to the leader and its wingmen stay in formation. Return,
 * Land, modes and Disarm still go to every vehicle (each returns or lands
 * on its own), which takes a wingman out of the formation.
 */
export const TO_LEADER: ActionKind[] = ["flyTo", "changeAlt", "orbit", "hold", "pause", "continue", "startMission", "changeSpeed", "loiterRadius"];

/** The wingmen in `vehicles` whose leader is in `vehicles` too, for `kind`. */
export function followingLeader(kind: ActionKind, vehicles: FleetVehicle[], wingmen: PlanOptions["wingmen"]): Map<number, string> {
  const out = new Map<number, string>();
  if (!wingmen || !TO_LEADER.includes(kind)) return out;
  for (const v of vehicles) {
    const w = wingmen[v.sysid];
    if (w && vehicles.some((x) => x.sysid === w.leader)) out.set(v.sysid, w.name);
  }
  return out;
}

export interface OrbitOptions {
  radius: number;
  clockwise: boolean;
  speed: number;
  adjust?: boolean;
}

/** Orbit radius limits, m (the core refuses anything outside). */
export const MIN_ORBIT_RADIUS = 5;
export const MAX_ORBIT_RADIUS = 2000;

/** Commands that can start vehicles one after another (spaced start). */
export const SPACED: ActionKind[] = ["takeoff", "startMission", "flyMission"];
/** Longest gap between vehicles, s (the core clamps to the same). */
export const MAX_GAP = 120;

/** Commands that send a vehicle somewhere (they need a slide while armed). */
export const MOVES: ActionKind[] = ["arm", "disarm", "takeoff", "flyMission", "mode", "rtl", "land", "startMission", "continue", "changeAlt", "flyTo", "orbit", "vtolTransition", "setHome", "setHomeCurrent", "missionCurrent", "jumpTag", "roi"];

/** `FleetVehicle.vtol_state` (MAV_VTOL_STATE). */
/** MISSION_CURRENT.mission_state: the vehicle holds no mission. */
const NO_MISSION = 1;
const VTOL_TO_FORWARD = 1;
const VTOL_TO_HOVER = 2;
export const VTOL_HOVER = 3;
export const VTOL_FORWARD = 4;
/** Modes in which PX4 refuses to leave hover (`vtol_att_control`). */
const NO_FORWARD: readonly string[] = ["TAKEOFF", "LAND", "RTL", "ORBIT"];

/**
 * Which way the hover/forward switch goes: forward while any flying VTOL can
 * leave hover, else back to hover. One on the ground has no say, or the
 * others could never be told to hover.
 */
export function switchesForward(vs: FleetVehicle[]): boolean {
  const flying = vs.filter((v) => v.commands.vtol_transition && v.armed && v.airborne);
  if (flying.some((v) => v.vtol_state === VTOL_HOVER && !NO_FORWARD.includes(v.mode))) return true;
  return !flying.some((v) => v.vtol_state === VTOL_FORWARD || v.vtol_state === VTOL_TO_FORWARD);
}

const m = (key: string, vars?: Msg["vars"]): Msg => ({ key, vars });

export function fmtDist(d: number) {
  return d >= 1000 ? isolate(`${(d / 1000).toFixed(1)} km`) : isolate(`${Math.round(d)} m`);
}

export function haversine(a: [number, number], b: [number, number]) {
  const r = 6371000;
  const p1 = (a[0] * Math.PI) / 180;
  const p2 = (b[0] * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((b[1] - a[1]) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** A vehicle text about why it won't arm ("PreArm: …", "Arm: …"). */
const PREARM = /^(pre-?arm|arm)\b/i;

function commonWarnings(v: FleetVehicle, kind: ActionKind): Msg[] {
  const w: Msg[] = [];
  if (v.health === "lost") w.push(m("fleet.warn.linkLost", { s: Math.round(v.age_ms / 1000) }));
  else if (v.health === "stale") w.push(m("fleet.warn.linkStale", { s: Math.round(v.age_ms / 1000) }));
  if ((kind === "arm" || kind === "takeoff" || kind === "startMission" || kind === "flyMission") && !v.armed) {
    if (v.gps_fix < 3) w.push(m("fleet.warn.noGps"));
    if (v.battery_remaining >= 0 && v.battery_remaining < 30) w.push(m("fleet.warn.lowBattery", { pct: v.battery_remaining }));
  }
  // Arming checks it is failing now, in its own words, before anything is sent.
  if ((kind === "arm" || kind === "takeoff" || kind === "flyMission") && !v.armed && v.warning && PREARM.test(v.warning)) {
    w.push(m("fleet.warn.prearm", { text: v.warning }));
  }
  return w;
}

/** Work out what `kind` does to each of `vehicles`. */
export function planAction(kind: ActionKind, vehicles: FleetVehicle[], o: PlanOptions = {}): Plan {
  const rows: PlanRow[] = [];
  const sorted = [...vehicles].sort((a, b) => a.sysid - b.sysid);
  // RTL: the vehicle closest to home gets the lowest altitude, so it arrives
  // and lands first while the others pass above it.
  const rtlOrder = [...vehicles].filter((v) => v.armed).sort((a, b) => a.dist_to_home - b.dist_to_home || a.sysid - b.sysid);
  // One vehicle alone has nothing to stay clear of: it keeps its own RTL altitude.
  const stagger = !!o.stagger && vehicles.length > 1;
  const takeoffOrder = sorted.filter((v) => !v.airborne);
  const takeoffAlt = o.takeoffAlt ?? 10;
  // Vehicles climb to their RTL altitude but never descend to it, so the
  // stagger starts at or above the highest one, or they would all return at
  // the height they are flying at.
  const rtlTop = Math.max(0, ...rtlOrder.filter((v) => v.airborne).map((v) => Math.ceil(v.alt_rel)));
  const rtlBase = Math.max(o.rtlBase ?? 30, rtlTop);
  const rtlStep = o.rtlStep ?? 5;
  const pt = o.point ?? { lat: 0, lon: 0 };
  const follows = followingLeader(kind, vehicles, o.wingmen);
  // The group's centre is that of the vehicles that go: one left on the ground,
  // or following its leader, must not push the others off the point.
  const flyPoints = flyToPoints(
    vehicles.filter((v) => !follows.has(v.sysid) && v.commands?.supported && !cantFlyTo(v)),
    pt,
    o.formation ?? true,
    o.flyAlt ?? null,
  );

  for (const v of sorted) {
    const warnings = commonWarnings(v, kind);
    const row: PlanRow = { sysid: v.sysid, impact: null, warnings };
    const skip = (key: string, vars?: Msg["vars"]) => (row.skip = m(key, vars));
    // An unknown kind of vehicle is sent nothing but disarm: every other
    // command means something different per vehicle type.
    if (!v.commands?.supported && kind !== "disarm") {
      skip("fleet.skip.unsupported");
      rows.push(row);
      continue;
    }
    // A wingman whose leader gets this command follows the leader instead.
    const leaderName = follows.get(v.sysid);
    if (leaderName !== undefined) {
      skip("fleet.skip.followsLeader", { leader: leaderName });
      rows.push(row);
      continue;
    }
    switch (kind) {
      case "arm":
        if (v.armed) skip("fleet.skip.alreadyArmed");
        else row.impact = m("fleet.impact.arm", { mode: v.mode });
        break;
      case "disarm":
        if (!v.armed) skip("fleet.skip.alreadyDisarmed");
        else if (v.airborne) skip("fleet.skip.airborne");
        else row.impact = m("fleet.impact.disarm");
        break;
      case "takeoff": {
        if (v.airborne) {
          skip("fleet.skip.airborne");
          break;
        }
        const method = v.commands.takeoff;
        // A fixed-wing ArduPlane whose parameters haven't loaded: the core asks
        // it whether it is a QuadPlane first, and uses TAKEOFF mode if it is not.
        const check = !method && v.class === "plane" && v.vtol === "unknown";
        if (!method && !check) {
          skip("fleet.skip.noTakeoff");
          break;
        }
        const i = takeoffOrder.indexOf(v);
        row.alt = (method === "plane_takeoff_mode" || check ? (o.planeTakeoffAlt ?? takeoffAlt) : takeoffAlt) + i * (o.takeoffStep ?? 0);
        const key = check
          ? "fleet.impact.takeoffPlaneCheck"
          : method === "px4_nav_takeoff"
            ? "fleet.impact.takeoffPx4"
            : method === "plane_takeoff_mode"
              ? "fleet.impact.takeoffPlane"
              : "fleet.impact.takeoff";
        row.impact = m(v.armed ? `${key}Armed` : key, { alt: row.alt });
        if (v.class === "plane") warnings.push(m("fleet.warn.planeTakeoff"));
        break;
      }
      case "mode": {
        const to = o.mode ?? "";
        const offered = o.modes?.[v.sysid];
        if (offered && !offered.includes(to)) skip("fleet.skip.noSuchMode", { mode: to });
        else if (v.mode === to) skip("fleet.skip.alreadyInMode", { mode: to });
        else {
          row.impact = m("fleet.impact.mode", { from: v.mode, to });
          if (v.airborne && MANUAL.includes(to)) warnings.push(m("fleet.warn.manualInAir"));
          // TAKEOFF or AUTO on a disarmed vehicle: accepted, then nothing happens.
          const waits = v.armed ? null : waitsForArming(v.commands, to);
          if (waits) warnings.push(m(`fleet.warn.waitsForArming.${waits}`, { mode: to }));
        }
        break;
      }
      case "rtl": {
        const mode = rtlMode(v);
        if (!mode) {
          skip("fleet.skip.notForVehicle");
          break;
        }
        if (v.mode === mode) {
          skip("fleet.skip.alreadyInMode", { mode });
          break;
        }
        // ArduSub has no Return mode: it surfaces, and stays there.
        if (surfaces([v])) {
          row.impact = m("fleet.impact.surface");
          if (!v.armed) warnings.push(m("fleet.warn.disarmedRtl"));
          break;
        }
        const dist = fmtDist(v.dist_to_home);
        const flies = v.class !== "rover" && v.class !== "boat" && v.class !== "sub";
        // Over home already: it only changes altitude and lands.
        const here = v.has_home && v.dist_to_home < 5;
        if (stagger && flies && v.armed) {
          row.alt = rtlBase + rtlOrder.indexOf(v) * rtlStep;
          row.impact = m(here ? "fleet.impact.rtlAltHere" : "fleet.impact.rtlAlt", { dist, alt: row.alt });
        } else row.impact = m(flies ? (here ? "fleet.impact.rtlHere" : "fleet.impact.rtl") : "fleet.impact.rtlDrive", { dist });
        if (!v.armed) warnings.push(m("fleet.warn.disarmedRtl"));
        break;
      }
      case "land": {
        const land = v.commands.land;
        const mode = landMode(v);
        // A fixed-wing ArduPlane whose parameters haven't loaded: the core asks
        // it for Q_ENABLE first and refuses if it can't tell.
        if (!land && !(v.class === "plane" && v.vtol === "unknown")) skip("fleet.skip.notForVehicle");
        else if (mode && v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        else if (!v.airborne) skip("fleet.skip.notFlying");
        // A fixed-wing plane lands by its mission's landing sequence: with no
        // mission on board it can only refuse, so say so before it is sent.
        else if (land?.type === "land_start" && v.mission_state === NO_MISSION) skip("fleet.skip.noLanding");
        else {
          row.impact =
            land?.type === "land_start"
              ? // Still sent when asked for: what the vehicle holds is its own to say.
                m(o.noLanding?.includes(v.sysid) ? "fleet.impact.landNone" : "fleet.impact.landStart")
              : !land
                ? m("fleet.impact.landPlaneCheck")
                : m("fleet.impact.land", { alt: Math.round(v.alt_rel) });
          // A landing sequence ends at its own landing point, not under the vehicle.
          if (land?.type !== "land_start" && v.dist_to_home > 300) warnings.push(m("fleet.warn.landAway", { dist: fmtDist(v.dist_to_home) }));
        }
        break;
      }
      case "startMission": {
        const mode = autoMode(v);
        if (!mode) skip("fleet.skip.notForVehicle");
        else if (v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        else if (v.mission_state === NO_MISSION) skip("armFirst.wait.noMission.title");
        else {
          row.impact = m("fleet.impact.mission", { from: v.mode, to: mode });
          if (!v.armed) warnings.push(m("fleet.warn.waitsForArming.mission", { mode }));
        }
        break;
      }
      case "flyMission": {
        // Arm, take off (a fixed-wing uses its mission's own takeoff), fly the mission on board.
        const mode = autoMode(v);
        if (!mode) skip("fleet.skip.notForVehicle");
        else if (v.airborne && v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        // It would arm and take off, then refuse the mission and hang there.
        else if (v.mission_state === NO_MISSION) skip("armFirst.wait.noMission.title");
        else if (v.airborne) row.impact = m("fleet.impact.flyMissionInAir", { from: v.mode, to: mode });
        else if (v.commands.takeoff && v.commands.takeoff !== "plane_takeoff_mode") {
          // Same vertical spacing as a fleet Takeoff.
          row.alt = takeoffAlt + takeoffOrder.indexOf(v) * (o.takeoffStep ?? 0);
          row.impact = m(v.armed ? "fleet.impact.flyMissionArmed" : "fleet.impact.flyMission", { alt: row.alt, mode });
        } else row.impact = m(v.armed ? "fleet.impact.flyMissionOwnArmed" : "fleet.impact.flyMissionOwn", { mode });
        if (row.impact) warnings.push(m("fleet.warn.missionOnBoard"));
        break;
      }
      case "hold": {
        const mode = holdMode(v);
        if (!mode) skip("fleet.skip.notForVehicle");
        else if (!v.armed) skip("fleet.skip.disarmed");
        else if (v.mode === mode && underWayInHold(v)) row.impact = m("fleet.impact.holdHere");
        else if (v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        else row.impact = m("fleet.impact.hold", { from: v.mode, to: mode });
        break;
      }
      case "pause": {
        const hold = holdMode(v);
        if (!hold) skip("fleet.skip.notForVehicle");
        else if (!v.armed) skip("fleet.skip.disarmed");
        else if (v.paused) skip("fleet.skip.alreadyPaused");
        // A finished mission (MISSION_STATE_COMPLETE) can't be resumed: its
        // mission mode would fly it again from item 1, so Pause only holds
        // (the core switches to the hold mode, even where it pauses in place).
        else if (v.mode === autoMode(v) && v.mission_state === 5) row.impact = m("fleet.impact.pauseMissionDone", { from: v.mode, to: hold });
        else if (v.commands.pause_in.includes(v.mode)) row.impact = m("fleet.impact.pauseInPlace", { mode: v.mode, hold });
        else if (v.mode === hold && underWayInHold(v)) row.impact = m("fleet.impact.holdHere");
        else if (v.mode === hold) skip("fleet.skip.alreadyInMode", { mode: hold });
        else if (v.mode === autoMode(v)) row.impact = m("fleet.impact.pauseMission", { from: v.mode, to: hold });
        else row.impact = m("fleet.impact.hold", { from: v.mode, to: hold });
        break;
      }
      case "continue": {
        const auto = autoMode(v);
        if (!v.paused) skip("fleet.skip.notPaused");
        else if (v.paused === "command") row.impact = m("fleet.impact.continueInPlace", { mode: v.mode });
        else if (!auto) skip("fleet.skip.notForVehicle");
        else row.impact = m("fleet.impact.continueMode", { from: v.mode, to: auto, n: v.wp_current });
        break;
      }
      case "changeAlt": {
        const to = o.flyAlt ?? 0;
        if (!v.commands.change_alt) skip("fleet.skip.notForVehicle");
        else if (!v.armed) skip("fleet.skip.disarmed");
        else if (!v.airborne) skip("fleet.skip.notFlying");
        else if (!v.has_position) skip("fleet.skip.noPosition");
        else {
          row.alt = to;
          row.impact = m(to >= v.alt_rel ? "fleet.impact.climbTo" : "fleet.impact.descendTo", { from: Math.round(v.alt_rel), alt: Math.round(to) });
          if (v.firmware === "px4") {
            if (v.mode !== holdMode(v)) warnings.push(m("fleet.warn.toHold", { mode: v.mode }));
          }
          else if (v.mode !== "GUIDED") warnings.push(m(v.mode === autoMode(v) ? "fleet.warn.leavesMission" : "fleet.warn.toGuided", { mode: v.mode }));
          if (to < 5) warnings.push(m("fleet.warn.lowAlt", { alt: Math.round(to) }));
        }
        break;
      }
      case "loiterRadius": {
        const lr = v.commands.loiter_radius;
        const r = o.loiterRadius ?? 0;
        if (!lr) skip("fleet.skip.notForVehicle");
        else {
          const ccw = r < 0 && lr.direction;
          const to = Math.min(lr.max, Math.max(lr.min, Math.round(Math.abs(r))));
          row.impact = m(ccw ? "fleet.impact.loiterRadiusCcw" : "fleet.impact.loiterRadius", { r: to, name: lr.param });
          if (r < 0 && !lr.direction) warnings.push(m("fleet.warn.noLoiterDirection"));
          if (lr.hover_modes.includes(v.mode)) warnings.push(m("fleet.warn.hovering", { mode: v.mode }));
        }
        break;
      }
      case "flyTo": {
        const p = flyPoints.get(v.sysid);
        const no = cantFlyTo(v);
        if (no || !p) skip(no ?? "fleet.skip.noPosition");
        else {
          const dist = fmtDist(haversine([v.lat, v.lon], [p[0], p[1]]));
          row.alt = p[2];
          row.impact = flies(v) ? m("fleet.impact.flyTo", { dist, alt: Math.round(p[2]) }) : m("fleet.impact.driveTo", { dist });
          if (haversine([v.lat, v.lon], [p[0], p[1]]) > 1000) warnings.push(m("fleet.warn.far"));
          if (v.firmware !== "px4" && v.mode !== "GUIDED") warnings.push(m("fleet.warn.toGuided", { mode: v.mode }));
        }
        break;
      }
      case "orbit": {
        const how = v.commands?.orbit;
        const oo = o.orbit;
        if (!how || !oo) skip("fleet.skip.notForVehicle");
        else if (!v.armed) skip("fleet.skip.disarmed");
        else if (!v.airborne) skip("fleet.skip.notFlying");
        else if (!v.has_position) skip("fleet.skip.noPosition");
        else {
          const d = haversine([v.lat, v.lon], [pt.lat, pt.lon]);
          const dir = oo.clockwise ? "Cw" : "Ccw";
          const speed = how.speed ? Math.max(0, oo.speed) : 0;
          const vars = { radius: fmtDist(oo.radius), dist: fmtDist(d), speed: Math.round(speed * 10) / 10 };
          if (oo.adjust) row.impact = m("fleet.impact.orbitRadius", vars);
          else row.impact = m(`fleet.impact.orbit${dir}${speed > 0 ? "" : "Own"}`, vars);
          if (o.flyAlt != null) row.alt = o.flyAlt;
          if (!oo.adjust) {
            if (d > 1000) warnings.push(m("fleet.warn.far"));
            if (how.method !== "do_orbit" && v.mode !== "GUIDED" && v.mode !== how.mode) warnings.push(m("fleet.warn.toGuided", { mode: v.mode }));
          }
        }
        break;
      }
      case "roi": {
        // Only a copter or sub turns to the point. Planes, rovers and boats
        // keep their way (VTOL planes too), so there only the gimbal points.
        const turns = v.class !== "plane" && v.class !== "rover" && v.class !== "boat";
        const dist = v.has_position ? fmtDist(haversine([v.lat, v.lon], [pt.lat, pt.lon])) : "?";
        row.impact = m(turns ? "fleet.impact.roi" : "fleet.impact.roiGimbal", { dist });
        if (turns && v.airborne) warnings.push(m("fleet.warn.roiYaw"));
        if (o.aimAlts?.[v.sysid] === undefined) warnings.push(m("fleet.warn.roiNoGround"));
        break;
      }
      case "roiNone":
        row.impact = m("fleet.impact.roiNone");
        break;
      case "triggerCamera":
        row.impact = m("fleet.impact.triggerCamera");
        break;
      case "gimbal":
        row.impact = m("fleet.impact.gimbal", { pitch: Math.round(o.pitch ?? 0), yaw: Math.round(o.yaw ?? 0) });
        break;
      case "setHome": {
        const d = v.has_home ? haversine([v.home_lat, v.home_lon], [pt.lat, pt.lon]) : null;
        row.impact = d === null ? m("fleet.impact.setHomeNew") : m("fleet.impact.setHome", { dist: fmtDist(d) });
        if (v.armed) warnings.push(m("fleet.warn.homeArmed"));
        break;
      }
      case "setHomeCurrent": {
        if (!v.has_position) {
          skip("fleet.skip.noPosition");
          break;
        }
        const d = v.has_home ? haversine([v.home_lat, v.home_lon], [v.lat, v.lon]) : null;
        row.impact = d === null ? m("fleet.impact.setHomeCurrentNew") : m("fleet.impact.setHomeCurrent", { dist: fmtDist(d) });
        if (v.armed) warnings.push(m("fleet.warn.homeArmed"));
        break;
      }
      case "setOrigin": {
        row.impact = m("fleet.impact.setOrigin");
        if (v.has_origin) {
          const d = fmtDist(haversine([v.origin_lat, v.origin_lon], [pt.lat, pt.lon]));
          // ArduPilot never moves its origin until it reboots; PX4 moves it,
          // and the position estimate jumps with it.
          warnings.push(v.firmware === "px4" ? m("fleet.warn.originMovesPx4", { dist: d }) : m("fleet.warn.originKept", { dist: d }));
        }
        if (v.gps_fix >= 3) warnings.push(m("fleet.warn.originWithGps"));
        if (v.armed) warnings.push(m("fleet.warn.originArmed"));
        break;
      }
      case "missionCurrent":
      case "jumpTag": {
        const auto = v.mode === autoMode(v);
        if (kind === "missionCurrent" && v.wp_current === o.seq) skip("fleet.skip.atItem");
        else {
          const what = kind === "jumpTag" ? m("fleet.impact.jumpTag", { tag: o.tag ?? 0 }) : m("fleet.impact.missionCurrent", { n: o.seq ?? 0 });
          row.impact = v.armed && auto ? { key: `${what.key}Now`, vars: what.vars } : what;
        }
        break;
      }
      case "changeSpeed": {
        const type = v.commands.speed;
        if (!type) skip("fleet.skip.notForVehicle");
        else if (!v.armed) skip("fleet.skip.disarmed");
        else if (!validSpeed(o.speed ?? 0)) skip("fleet.skip.badSpeed");
        else {
          row.impact = m(type === "air" ? "fleet.impact.speedAir" : "fleet.impact.speedGround", { to: fmtUnit("speed", o.speed!) });
          if (!speedTakesEffect(v.commands.speed_modes, v.mode)) warnings.push(m("fleet.warn.speedMode", { mode: v.mode }));
        }
        break;
      }
      case "vtolTransition": {
        const s = v.vtol_state ?? 0;
        if (!v.commands.vtol_transition || !s) skip("fleet.skip.notForVehicle");
        else if (!v.armed) skip("fleet.skip.disarmed");
        else if (!v.airborne) skip("fleet.skip.notFlying");
        else if (s === VTOL_TO_FORWARD || s === VTOL_TO_HOVER) skip("fleet.skip.transitioning");
        else if (s === (o.forward ? VTOL_FORWARD : VTOL_HOVER)) skip(o.forward ? "fleet.skip.alreadyForward" : "fleet.skip.alreadyHovering");
        else if (o.forward && NO_FORWARD.includes(v.mode)) skip("fleet.skip.noForwardIn", { mode: v.mode });
        else row.impact = m(o.forward ? "fleet.impact.vtolForward" : "fleet.impact.vtolHover");
        break;
      }
    }
    rows.push(row);
  }

  // Vehicles that share a home land on the same spot.
  if (kind === "rtl") {
    for (const r of rows) {
      if (!r.impact) continue;
      const v = vehicles.find((x) => x.sysid === r.sysid)!;
      if (!v.has_home) continue;
      const twin = rows.find((o2) => {
        if (o2 === r || !o2.impact) return false;
        const w = vehicles.find((x) => x.sysid === o2.sysid)!;
        return w.has_home && haversine([v.home_lat, v.home_lon], [w.home_lat, w.home_lon]) < 5;
      });
      if (twin) r.warnings.push(m("fleet.warn.sameHome", { other: twin.sysid }));
    }
  }

  const sending = rows.filter((r) => r.impact);
  const gap = SPACED.includes(kind) && sending.length > 1 ? Math.min(MAX_GAP, Math.max(0, o.gap ?? 0)) : 0;
  if (gap > 0) sending.forEach((r, i) => i > 0 && (r.delay = Math.round(i * gap * 10) / 10));
  if (kind === "orbit" && sending.length > 1) {
    for (const r of sending) r.warnings.push(m("fleet.warn.sameCircle", { n: sending.length }));
  }
  if (kind === "flyTo" && o.formation === false && sending.length > 1) {
    for (const r of sending) r.warnings.push(m("fleet.warn.sameSpot", { n: sending.length }));
  }
  let action: FleetAction;
  switch (kind) {
    case "takeoff":
      action = { kind, alt: takeoffAlt, alts: sending.map((r) => [r.sysid, r.alt ?? takeoffAlt]) };
      break;
    case "flyMission":
      action = { kind, alt: takeoffAlt, alts: sending.filter((r) => r.alt !== undefined).map((r) => [r.sysid, r.alt!]) };
      break;
    case "rtl":
      action = { kind, alts: sending.filter((r) => r.alt !== undefined).map((r) => [r.sysid, r.alt!]) };
      break;
    case "mode":
      action = { kind, mode: o.mode ?? "" };
      break;
    case "flyTo":
      action = {
        kind,
        lat: pt.lat,
        lon: pt.lon,
        alt: o.flyAlt ?? 0,
        points: sending.map((r) => [r.sysid, ...(flyPoints.get(r.sysid) ?? [pt.lat, pt.lon, o.flyAlt ?? 0])] as [number, number, number, number]),
      };
      break;
    case "orbit": {
      const oo = o.orbit ?? { radius: 0, clockwise: true, speed: 0 };
      action = { kind, lat: pt.lat, lon: pt.lon, radius: oo.radius, clockwise: oo.clockwise, speed: oo.speed, alt: o.flyAlt ?? null, adjust: oo.adjust ?? false };
      break;
    }
    case "roi":
      action = { kind, lat: pt.lat, lon: pt.lon, alt: 0, alts: sending.filter((r) => o.aimAlts?.[r.sysid] !== undefined).map((r) => [r.sysid, o.aimAlts![r.sysid]]), ...(o.aims && { aims: sending.map((r): [number, number] => [r.sysid, o.aims![r.sysid]]) }) };
      break;
    case "setHome":
    case "setOrigin":
      // The ground height at the point when the map knows it (as the home
      // a vehicle sets itself is where it stands); else the core keeps
      // home's altitude.
      action = { kind, lat: pt.lat, lon: pt.lon, alt: o.pointAlt ?? null };
      break;
    case "gimbal":
      action = { kind, pitch: o.pitch ?? 0, yaw: o.yaw ?? 0 };
      break;
    case "changeAlt":
      action = { kind, alt: o.flyAlt ?? 0 };
      break;
    case "missionCurrent":
      action = { kind, seq: o.seq ?? 0 };
      break;
    case "jumpTag":
      action = { kind, tag: o.tag ?? 0 };
      break;
    case "loiterRadius":
      action = { kind, radius: o.loiterRadius ?? 0 };
      break;
    case "changeSpeed":
      action = { kind, speed: o.speed ?? 0 };
      break;
    case "vtolTransition":
      action = { kind, forward: !!o.forward };
      break;
    default:
      action = { kind } as FleetAction;
  }
  // Commands that move a vehicle need a slide, but only while one of them is armed
  // for those that are harmless on the ground (home, ROI, mission item).
  const anyArmed = vehicles.some((v) => rows.find((r) => r.sysid === v.sysid)?.impact && v.armed);
  const risky = kind === "hold" || kind === "pause" ? false : ["setHome", "setHomeCurrent", "setOrigin", "roi", "missionCurrent", "jumpTag"].includes(kind) ? anyArmed : MOVES.includes(kind);
  return { kind, rows, sends: sending.length, risky, action, gap };
}

/**
 * A mode change (or Start mission) that does nothing to the disarmed vehicles
 * it goes to (TAKEOFF, AUTO): what "arm and …" should be offered instead, and
 * for how many of them.
 */
export function armFirstOffer(plan: Plan, vehicles: FleetVehicle[], mode: string): { intent: ArmIntent; count: number } | null {
  if (plan.kind === "startMission") {
    const count = plan.rows.filter((r) => r.impact && vehicles.find((x) => x.sysid === r.sysid)?.armed === false).length;
    return count ? { intent: "mission", count } : null;
  }
  if (plan.kind !== "mode") return null;
  let intent: ArmIntent | null = null;
  let count = 0;
  for (const r of plan.rows) {
    const v = vehicles.find((x) => x.sysid === r.sysid);
    if (!r.impact || !v || v.armed) continue;
    const w = waitsForArming(v.commands, mode);
    if (!w) continue;
    intent ??= w;
    if (w === intent) count++;
  }
  return intent ? { intent, count } : null;
}

export const flies = (v: FleetVehicle) => v.class !== "rover" && v.class !== "boat" && v.class !== "sub";

/** Rovers and boats only: they drive to a point, at no height of their own. */
export const allDrive = (vs: FleetVehicle[]) => vs.length > 0 && vs.every((v) => v.class === "rover" || v.class === "boat");

/** Whether it can ever take off on command (a plane whose parameters haven't loaded may be a QuadPlane). */
export const canTakeOff = (v: FleetVehicle) => !!v.commands?.takeoff || (v.class === "plane" && v.vtol === "unknown");

/** Submarines only: Return and Land both bring them up to the surface, not home. */
export const surfaces = (vs: FleetVehicle[]) => vs.length > 0 && vs.every((v) => v.commands?.rtl === "SURFACE");

/** Whether Land is more than its Hold or its Return (a rover's Land is Hold, a submarine's is Surface). */
export const canLand = (v: FleetVehicle) => {
  const land = v.commands?.land;
  return !!land && !(land.type === "mode" && (land.mode === v.commands.hold || land.mode === v.commands.rtl));
};

/** Why a vehicle can't be sent to a point now, or null when it can. */
export function cantFlyTo(v: FleetVehicle): string | null {
  if (!v.armed) return "fleet.skip.disarmed";
  if (flies(v) && !v.airborne) return "fleet.skip.notFlying";
  return v.has_position ? null : "fleet.skip.noPosition";
}

/**
 * Where each vehicle goes for Fly To: the point itself, or with `formation`
 * the point plus the vehicle's offset from the group's centre, so a group
 * arrives in the same shape instead of meeting at one spot. Altitude is
 * `alt` or, when null, the vehicle's own.
 */
export function flyToPoints(vehicles: FleetVehicle[], pt: { lat: number; lon: number }, formation: boolean, alt: number | null) {
  const placed = vehicles.filter((v) => v.has_position);
  const out = new Map<number, [number, number, number]>();
  if (!placed.length) return out;
  const cLat = placed.reduce((a, v) => a + v.lat, 0) / placed.length;
  const cLon = placed.reduce((a, v) => a + v.lon, 0) / placed.length;
  for (const v of placed) {
    const keep = formation && placed.length > 1;
    const lat = keep ? pt.lat + (v.lat - cLat) : pt.lat;
    const lon = keep ? pt.lon + (v.lon - cLon) * (Math.cos((cLat * Math.PI) / 180) / Math.cos((pt.lat * Math.PI) / 180)) : pt.lon;
    out.set(v.sysid, [lat, lon, alt ?? Math.max(2, Math.round(v.alt_rel))]);
  }
  return out;
}
