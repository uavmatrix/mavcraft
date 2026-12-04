// What a fleet command will do to each vehicle, worked out before it is sent,
// so the confirmation shows its impact per vehicle. Pure functions (tested).
import type { FleetAction, FleetVehicle, Firmware, VehicleClass } from "./core";

export type ActionKind = FleetAction["kind"];

/** Mirrors the core's choice of mode for each action. */
export function rtlMode(fw: Firmware, cls: VehicleClass) {
  return fw !== "px4" && cls === "sub" ? "SURFACE" : "RTL";
}
export function landMode(fw: Firmware, cls: VehicleClass) {
  if (fw === "px4") return "LAND";
  if (cls === "plane") return "QLAND";
  if (cls === "rover" || cls === "boat") return "HOLD";
  if (cls === "sub") return "SURFACE";
  return "LAND";
}
export function autoMode(fw: Firmware) {
  return fw === "px4" ? "MISSION" : "AUTO";
}
export function holdMode(fw: Firmware, cls: VehicleClass) {
  if (fw === "px4") return "HOLD";
  if (cls === "plane") return "LOITER";
  if (cls === "rover" || cls === "boat") return "HOLD";
  if (cls === "sub") return "POSHOLD";
  return "BRAKE";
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
}

export interface Plan {
  kind: ActionKind;
  rows: PlanRow[];
  /** Vehicles that will actually be sent the command. */
  sends: number;
  /** Needs slide-to-confirm (everything that moves or arms a vehicle). */
  risky: boolean;
  action: FleetAction;
}

export interface PlanOptions {
  mode?: string;
  takeoffAlt?: number;
  takeoffStep?: number;
  rtlBase?: number;
  rtlStep?: number;
  /** Stagger RTL altitudes (off: every vehicle uses its own setting). */
  stagger?: boolean;
  /** Modes each vehicle offers, by sysid (when known). */
  modes?: Record<number, string[]>;
  /** Map commands: the clicked or typed point. */
  point?: { lat: number; lon: number };
  /** Fly To altitude above home, m; null keeps each vehicle's altitude. */
  flyAlt?: number | null;
  /** Fly To with several vehicles: keep their offsets from the group centre. */
  formation?: boolean;
  /** Gimbal angles, degrees. */
  pitch?: number;
  yaw?: number;
  /** Jump to: the mission item (app numbering, 0 = home) or a JUMP_TAG tag. */
  seq?: number;
  tag?: number;
}

/** Commands that send a vehicle somewhere (they need a slide while armed). */
export const MOVES: ActionKind[] = ["arm", "disarm", "takeoff", "mode", "rtl", "land", "startMission", "flyTo", "setHome", "missionCurrent", "jumpTag", "roi"];

const m = (key: string, vars?: Msg["vars"]): Msg => ({ key, vars });

export function fmtDist(d: number) {
  return d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d)} m`;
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

function commonWarnings(v: FleetVehicle, kind: ActionKind): Msg[] {
  const w: Msg[] = [];
  if (v.health === "lost") w.push(m("fleet.warn.linkLost", { s: Math.round(v.age_ms / 1000) }));
  else if (v.health === "stale") w.push(m("fleet.warn.linkStale", { s: Math.round(v.age_ms / 1000) }));
  if ((kind === "arm" || kind === "takeoff" || kind === "startMission") && !v.armed) {
    if (v.gps_fix < 3) w.push(m("fleet.warn.noGps"));
    if (v.battery_remaining >= 0 && v.battery_remaining < 30) w.push(m("fleet.warn.lowBattery", { pct: v.battery_remaining }));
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
  const takeoffOrder = sorted.filter((v) => !v.airborne);
  const takeoffAlt = o.takeoffAlt ?? 10;
  // Vehicles climb to their RTL altitude but never descend to it, so the
  // stagger starts at or above the highest one, or they would all return at
  // the height they are flying at.
  const rtlTop = Math.max(0, ...rtlOrder.filter((v) => v.airborne).map((v) => Math.ceil(v.alt_rel)));
  const rtlBase = Math.max(o.rtlBase ?? 30, rtlTop);
  const rtlStep = o.rtlStep ?? 5;
  const pt = o.point ?? { lat: 0, lon: 0 };
  const flyPoints = flyToPoints(vehicles, pt, o.formation ?? true, o.flyAlt ?? null);

  for (const v of sorted) {
    const warnings = commonWarnings(v, kind);
    const row: PlanRow = { sysid: v.sysid, impact: null, warnings };
    const skip = (key: string, vars?: Msg["vars"]) => (row.skip = m(key, vars));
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
        const i = takeoffOrder.indexOf(v);
        row.alt = takeoffAlt + i * (o.takeoffStep ?? 0);
        const key = v.firmware === "px4" ? "fleet.impact.takeoffPx4" : "fleet.impact.takeoff";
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
        }
        break;
      }
      case "rtl": {
        const mode = rtlMode(v.firmware, v.class);
        if (v.mode === mode) {
          skip("fleet.skip.alreadyInMode", { mode });
          break;
        }
        const dist = fmtDist(v.dist_to_home);
        const flies = v.class !== "rover" && v.class !== "boat" && v.class !== "sub";
        // Over home already: it only changes altitude and lands.
        const here = v.has_home && v.dist_to_home < 5;
        if (o.stagger && flies && v.armed) {
          row.alt = rtlBase + rtlOrder.indexOf(v) * rtlStep;
          row.impact = m(here ? "fleet.impact.rtlAltHere" : "fleet.impact.rtlAlt", { dist, alt: row.alt });
        } else row.impact = m(flies ? (here ? "fleet.impact.rtlHere" : "fleet.impact.rtl") : "fleet.impact.rtlDrive", { dist });
        if (!v.armed) warnings.push(m("fleet.warn.disarmedRtl"));
        break;
      }
      case "land": {
        const mode = landMode(v.firmware, v.class);
        if (v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        else if (!v.airborne) skip("fleet.skip.notFlying");
        else {
          row.impact = m("fleet.impact.land", { alt: Math.round(v.alt_rel) });
          if (v.dist_to_home > 300) warnings.push(m("fleet.warn.landAway", { dist: fmtDist(v.dist_to_home) }));
        }
        break;
      }
      case "startMission": {
        const mode = autoMode(v.firmware);
        if (v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        else {
          row.impact = m("fleet.impact.mission", { from: v.mode, to: mode });
          if (!v.armed) warnings.push(m("fleet.warn.missionOnGround"));
        }
        break;
      }
      case "hold": {
        const mode = holdMode(v.firmware, v.class);
        if (!v.armed) skip("fleet.skip.disarmed");
        else if (v.mode === mode) skip("fleet.skip.alreadyInMode", { mode });
        else row.impact = m("fleet.impact.hold", { from: v.mode, to: mode });
        break;
      }
      case "flyTo": {
        const flies = v.class !== "rover" && v.class !== "boat" && v.class !== "sub";
        const p = flyPoints.get(v.sysid);
        if (!v.armed) skip("fleet.skip.disarmed");
        else if (flies && !v.airborne) skip("fleet.skip.notFlying");
        else if (!p || !v.has_position) skip("fleet.skip.noPosition");
        else {
          const dist = fmtDist(haversine([v.lat, v.lon], [p[0], p[1]]));
          row.alt = p[2];
          row.impact = flies ? m("fleet.impact.flyTo", { dist, alt: Math.round(p[2]) }) : m("fleet.impact.driveTo", { dist });
          if (haversine([v.lat, v.lon], [p[0], p[1]]) > 1000) warnings.push(m("fleet.warn.far"));
          if (v.firmware !== "px4" && v.mode !== "GUIDED") warnings.push(m("fleet.warn.toGuided", { mode: v.mode }));
        }
        break;
      }
      case "roi":
        if (!v.has_position) row.impact = m("fleet.impact.roi", { dist: "?" });
        else row.impact = m("fleet.impact.roi", { dist: fmtDist(haversine([v.lat, v.lon], [pt.lat, pt.lon])) });
        if (v.airborne) warnings.push(m("fleet.warn.roiYaw"));
        break;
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
      case "setOrigin":
        row.impact = m("fleet.impact.setOrigin");
        if (v.gps_fix >= 3) warnings.push(m("fleet.warn.originWithGps"));
        break;
      case "missionCurrent":
      case "jumpTag": {
        const auto = v.mode === autoMode(v.firmware);
        if (kind === "missionCurrent" && v.wp_current === o.seq) skip("fleet.skip.atItem");
        else {
          const what = kind === "jumpTag" ? m("fleet.impact.jumpTag", { tag: o.tag ?? 0 }) : m("fleet.impact.missionCurrent", { n: o.seq ?? 0 });
          row.impact = v.armed && auto ? { key: `${what.key}Now`, vars: what.vars } : what;
        }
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
  if (kind === "flyTo" && o.formation === false && sending.length > 1) {
    for (const r of sending) r.warnings.push(m("fleet.warn.sameSpot", { n: sending.length }));
  }
  let action: FleetAction;
  switch (kind) {
    case "takeoff":
      action = { kind, alt: takeoffAlt, alts: sending.map((r) => [r.sysid, r.alt ?? takeoffAlt]) };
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
    case "roi":
      action = { kind, lat: pt.lat, lon: pt.lon, alt: 0 };
      break;
    case "setHome":
    case "setOrigin":
      action = { kind, lat: pt.lat, lon: pt.lon, alt: null };
      break;
    case "gimbal":
      action = { kind, pitch: o.pitch ?? 0, yaw: o.yaw ?? 0 };
      break;
    case "missionCurrent":
      action = { kind, seq: o.seq ?? 0 };
      break;
    case "jumpTag":
      action = { kind, tag: o.tag ?? 0 };
      break;
    default:
      action = { kind } as FleetAction;
  }
  // Commands that move a vehicle need a slide, but only while one of them is armed
  // for those that are harmless on the ground (home, ROI, mission item).
  const anyArmed = vehicles.some((v) => rows.find((r) => r.sysid === v.sysid)?.impact && v.armed);
  const risky = kind === "hold" ? false : ["setHome", "roi", "missionCurrent", "jumpTag"].includes(kind) ? anyArmed : MOVES.includes(kind);
  return { kind, rows, sends: sending.length, risky, action };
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
