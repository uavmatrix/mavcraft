// Warning thresholds and spoken/audio alerts, like Mission Planner's speech
// settings: mode and arm changes, waypoints, battery, radio signal, GPS,
// altitude callouts, altitude and distance limits, and critical autopilot
// messages. `evaluate` is pure (telemetry in, alerts out); `startAlerts`
// wires it to the store, toasts, the speaker and the beeper.
import type { Telemetry } from "./core";
import { definePrefs } from "./prefs";
import { prefs as unitPrefs, toDisplay, unitOf, type UnitPrefs } from "./units";

export interface AlertPrefs {
  /** Speak alerts. */
  speech: boolean;
  /** Say alerts with the natural (recorded) voice where it has the words. */
  natural: boolean;
  /** The language Ava speaks alerts in (one of the voices on this computer); "" = the app's. */
  voiceLang: string;
  /** Get Ava recordings of text no voice pack has (drone names, own warnings) from UAVmatrix, once each. */
  onlineVoice: boolean;
  /** 0..1 */
  volume: number;
  /** Speaking rate, 0.5..2. */
  rate: number;
  /** Voice name ("" = system default). */
  voice: string;
  /** A short tone with every warning, a double tone with critical ones. */
  beep: boolean;
  sayMode: boolean;
  sayArm: boolean;
  sayWaypoint: boolean;
  sayBattery: boolean;
  sayLink: boolean;
  sayGps: boolean;
  /** Speak autopilot messages (STATUSTEXT) of `statusSeverity` or worse. */
  sayCritical: boolean;
  /** Worst-first MAVLink severity: 0 emergency … 2 critical, 4 warning, 5 notice, 6 info. */
  statusSeverity: number;
  /** Speak ADS-B traffic warnings. */
  sayTraffic: boolean;
  /** Call out the altitude every N altitude units while armed (0 = off). */
  altCallout: number;
  /** Speak altitude, speed and battery every N seconds while armed (0 = off). */
  readoutEvery: number;
  /** Battery warning and critical levels, % remaining (0 = off). */
  battLowPct: number;
  battCritPct: number;
  /** Battery warning and critical levels, pack volts (0 = off). */
  battLowV: number;
  battCritV: number;
  /** Warn when the first battery's cells drift this far apart, V (0 = off). */
  cellSpreadV: number;
  /** Radio signal warning, % (0 = off). */
  rssiLow: number;
  /** Link quality warning: lost packets, % (0 = off). */
  linkLossPct: number;
  /** Altitude above home that warns, m (0 = off). */
  altMax: number;
  /** Distance from home that warns, m (0 = off). */
  distMax: number;
}

export const ALERT_DEFAULTS: AlertPrefs = {
  speech: true,
  natural: true,
  voiceLang: "",
  onlineVoice: true,
  volume: 0.9,
  rate: 1.05,
  voice: "",
  beep: true,
  sayMode: true,
  sayArm: true,
  sayWaypoint: true,
  sayBattery: true,
  sayLink: true,
  sayGps: true,
  sayCritical: true,
  statusSeverity: 4,
  sayTraffic: true,
  altCallout: 0,
  readoutEvery: 0,
  battLowPct: 30,
  battCritPct: 15,
  battLowV: 0,
  battCritV: 0,
  cellSpreadV: 0.3,
  rssiLow: 0,
  linkLossPct: 20,
  altMax: 0,
  distMax: 0,
};

export const useAlerts = definePrefs<AlertPrefs>("alerts", ALERT_DEFAULTS);

export type Level = "ok" | "warn" | "crit";

/** Battery state from % remaining and pack voltage, whichever is worse. */
/**
 * Say the battery in percent or in volts: percent when the percentage is what
 * crossed `level`'s threshold (or no voltage threshold did), volts when only
 * the voltage did, so "100 percent" is never the reason given.
 */
export function batteryBy(t: Pick<Telemetry, "battery_remaining" | "battery_voltage">, p: Pick<AlertPrefs, "battLowPct" | "battCritPct" | "battLowV" | "battCritV">, level: Level): "Pct" | "Volts" {
  if (t.battery_remaining < 0) return "Volts";
  const pctLim = level === "crit" ? p.battCritPct : p.battLowPct;
  const vLim = level === "crit" ? p.battCritV : p.battLowV;
  const byPct = pctLim > 0 && t.battery_remaining <= pctLim;
  const byV = t.battery_voltage > 0.5 && vLim > 0 && t.battery_voltage <= vLim;
  return byV && !byPct ? "Volts" : "Pct";
}

export function batteryLevel(t: Pick<Telemetry, "battery_remaining" | "battery_voltage">, p: Pick<AlertPrefs, "battLowPct" | "battCritPct" | "battLowV" | "battCritV">): Level {
  const pct = t.battery_remaining;
  const v = t.battery_voltage;
  const hasPct = pct >= 0;
  const hasV = v > 0.5;
  if ((hasPct && p.battCritPct > 0 && pct <= p.battCritPct) || (hasV && p.battCritV > 0 && v <= p.battCritV)) return "crit";
  if ((hasPct && p.battLowPct > 0 && pct <= p.battLowPct) || (hasV && p.battLowV > 0 && v <= p.battLowV)) return "warn";
  return "ok";
}

/** What is said about the battery as it is now, or null while it is fine or unknown. */
export function batteryAlert(t: Pick<Telemetry, "battery_remaining" | "battery_voltage">, p: Pick<AlertPrefs, "battLowPct" | "battCritPct" | "battLowV" | "battCritV">): (Pick<Alert, "key" | "vars"> & { level: "warn" | "crit" }) | null {
  const level = batteryLevel(t, p);
  if (level === "ok") return null;
  const vars = { pct: t.battery_remaining >= 0 ? t.battery_remaining : "", volts: t.battery_voltage.toFixed(1) };
  return { level, key: `battery${level === "crit" ? "Crit" : "Low"}${batteryBy(t, p, level)}`, vars };
}

/** RSSI as a percentage; the radio's 0..254 scale (255 = unknown). */
export function rssiPct(t: Pick<Telemetry, "rssi">): number | null {
  if (!t.rssi || t.rssi >= 255) return null;
  return (t.rssi / 254) * 100;
}

export interface Alert {
  /** What it is about; repeats of the same id are spaced out. */
  id: string;
  level: "info" | Level;
  /** i18n key under alerts.say and its values. */
  key: string;
  vars?: Record<string, string | number>;
  /** Also show a toast (warnings that need eyes, not just ears). */
  toast?: boolean;
}

export interface AlertState {
  mode: string;
  armed: boolean | null;
  /** Waypoints reached so far (null = not seen yet). */
  wp: number | null;
  battery: Level;
  cellSpread: boolean;
  gpsOk: boolean | null;
  rssiLow: boolean;
  linkPoor: boolean;
  altHigh: boolean;
  distFar: boolean;
  /** Last altitude band called out. */
  altBand: number | null;
  lastReadout: number;
  /** When each repeating alert last fired, ms. */
  last: Record<string, number>;
}

export const initialState = (): AlertState => ({
  mode: "",
  armed: null,
  wp: null,
  battery: "ok",
  cellSpread: false,
  gpsOk: null,
  rssiLow: false,
  linkPoor: false,
  altHigh: false,
  distFar: false,
  altBand: null,
  lastReadout: 0,
  last: {},
});

/**
 * The alert state for `sysid` when it becomes the active vehicle. A drone
 * seen before keeps what was already said about it (battery low, GPS lost,
 * weak link), so switching between drones doesn't repeat those alerts; only
 * its mode and arming start fresh, so a change made while another drone was
 * active isn't announced as news, nor its waypoint progress. A new drone
 * starts from scratch. Keeps the
 * states in `states` (at most 64 drones).
 */
export function stateForVehicle(states: Map<number, AlertState>, sysid: number): AlertState {
  let s = states.get(sysid);
  if (!s) {
    s = initialState();
    if (states.size >= 64) states.delete(states.keys().next().value as number);
    states.set(sysid, s);
  } else {
    s.mode = "";
    s.armed = null;
    // Waypoints it passed while inactive aren't news either.
    s.wp = null;
  }
  return s;
}

/** Critical alerts repeat this often while they last, and a battery alert isn't told more often, ms. */
export const REPEAT_CRIT_MS = 30_000;

/** Telemetry in, alerts out. Mutates and returns `s`. */
export function evaluate(s: AlertState, t: Telemetry, p: AlertPrefs, now: number, u: UnitPrefs = unitPrefs()): Alert[] {
  const out: Alert[] = [];
  const repeat = (id: string, every: number) => {
    if (now - (s.last[id] ?? -Infinity) < every) return false;
    s.last[id] = now;
    return true;
  };

  // mode and arming
  if (t.mode && t.mode !== s.mode) {
    if (s.mode && p.sayMode) out.push({ id: "mode", level: "info", key: "mode", vars: { mode: t.mode } });
    s.mode = t.mode;
  }
  if (s.armed !== null && t.armed !== s.armed && p.sayArm) out.push({ id: "arm", level: "info", key: t.armed ? "armed" : "disarmed" });
  if (t.armed !== s.armed) {
    s.armed = t.armed;
    s.altBand = null;
    s.lastReadout = now;
  }

  // waypoints the vehicle says it reached (a jump to another one isn't)
  if (t.armed && s.wp !== null && t.wp_reached_count > s.wp && p.sayWaypoint) out.push({ id: "wp", level: "info", key: "waypoint", vars: { n: t.wp_reached } });
  s.wp = t.wp_reached_count;

  // battery: on every step up, then critical repeats
  const bat = batteryLevel(t, p);
  const rank = { ok: 0, warn: 1, crit: 2 };
  const told = batteryAlert(t, p);
  // The voltage sags with the throttle, so it can cross a limit many times a
  // minute: the same level isn't told again within REPEAT_CRIT_MS.
  const worse = rank[bat] > rank[s.battery];
  if (told && (worse || (bat === "crit" && t.armed)) && repeat(bat === "crit" ? "battCrit" : "battLow", REPEAT_CRIT_MS)) {
    if (p.sayBattery || bat === "crit") out.push({ id: "battery", ...told, toast: worse });
  }
  s.battery = bat;

  // cells drifting apart (a weak or damaged cell), with 20 mV of hysteresis
  if (p.cellSpreadV > 0 && t.has_cells) {
    const wide = s.cellSpread ? t.battery_cell_spread > p.cellSpreadV - 0.02 : t.battery_cell_spread > p.cellSpreadV;
    if (wide && (!s.cellSpread || (t.armed && repeat("cellSpread", REPEAT_CRIT_MS)))) {
      s.last.cellSpread = now;
      if (p.sayBattery) out.push({ id: "cellSpread", level: "warn", key: "cellSpread", vars: { mv: Math.round(t.battery_cell_spread * 1000) }, toast: !s.cellSpread });
    }
    s.cellSpread = wide;
  } else s.cellSpread = false;

  // GPS fix lost and back
  const gpsOk = t.gps_fix >= 3;
  if (s.gpsOk !== null && gpsOk !== s.gpsOk && p.sayGps) out.push({ id: "gps", level: gpsOk ? "info" : "warn", key: gpsOk ? "gpsBack" : "gpsLost", toast: !gpsOk });
  s.gpsOk = gpsOk;

  // radio signal, with 5 points of hysteresis
  const r = rssiPct(t);
  if (p.rssiLow > 0 && r !== null) {
    const low = s.rssiLow ? r < p.rssiLow + 5 : r < p.rssiLow;
    if (low && (!s.rssiLow || (t.armed && repeat("rssi", REPEAT_CRIT_MS)))) {
      s.last.rssi = now;
      out.push({ id: "rssi", level: "warn", key: "rssiLow", vars: { pct: Math.round(r) }, toast: !s.rssiLow });
    }
    s.rssiLow = low;
  } else s.rssiLow = false;

  // link quality
  if (p.linkLossPct > 0) {
    const poor = s.linkPoor ? t.link_loss_pct > p.linkLossPct / 2 : t.link_loss_pct > p.linkLossPct;
    if (poor && !s.linkPoor && p.sayLink) out.push({ id: "linkPoor", level: "warn", key: "linkPoor", vars: { pct: Math.round(t.link_loss_pct) }, toast: true });
    s.linkPoor = poor;
  }

  // altitude and distance limits (SI, spoken in the user's units)
  const altShown = Math.round(toDisplay("alt", t.alt_rel, u));
  if (p.altMax > 0) {
    const high = s.altHigh ? t.alt_rel > p.altMax - 2 : t.alt_rel > p.altMax;
    if (high && (!s.altHigh || repeat("altHigh", 15_000))) {
      s.last.altHigh = now;
      out.push({ id: "altHigh", level: "crit", key: "altHigh", vars: { alt: altShown, unit: unitOf("alt", u) }, toast: !s.altHigh });
    }
    s.altHigh = high;
  }
  if (p.distMax > 0 && t.has_home) {
    const far = s.distFar ? t.dist_to_home > p.distMax - 5 : t.dist_to_home > p.distMax;
    if (far && (!s.distFar || repeat("distFar", 15_000))) {
      s.last.distFar = now;
      const d = Math.round(toDisplay("dist", t.dist_to_home, u));
      out.push({ id: "distFar", level: "crit", key: "distFar", vars: { dist: d, unit: unitOf("dist", u) }, toast: !s.distFar });
    }
    s.distFar = far;
  }

  // altitude callouts every N display units: each boundary as it is
  // crossed; hovering on one doesn't repeat it (the last one called is kept)
  if (t.armed && p.altCallout > 0) {
    const step = p.altCallout;
    const shown = toDisplay("alt", t.alt_rel, u);
    const up = Math.floor(shown / step);
    const down = Math.ceil(shown / step);
    if (s.altBand === null) s.altBand = Math.max(0, up);
    else if (up > s.altBand || down < s.altBand) {
      s.altBand = up > s.altBand ? up : down;
      out.push({ id: "altCall", level: "info", key: "altitude", vars: { alt: Math.max(0, Math.round(s.altBand * step)), unit: unitOf("alt", u) } });
    }
  }

  // periodic readout
  if (t.armed && p.readoutEvery > 0 && now - s.lastReadout >= p.readoutEvery * 1000) {
    s.lastReadout = now;
    out.push({
      id: "readout",
      level: "info",
      key: t.battery_remaining >= 0 ? "readout" : "readoutNoBattery",
      vars: {
        alt: altShown,
        altUnit: unitOf("alt", u),
        spd: Math.round(toDisplay("speed", t.groundspeed, u)),
        spdUnit: unitOf("speed", u),
        pct: t.battery_remaining,
      },
    });
  }
  return out;
}

/** Values whose name ends in "Unit"/"unit" are unit symbols; speech says them as words. */
export const isUnitVar = (name: string) => /unit$/i.test(name);
