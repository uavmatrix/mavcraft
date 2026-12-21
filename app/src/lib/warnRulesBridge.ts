// Runs the user's warning rules (warnRules.ts) four times a second in the main
// window: reads each value the way gadgets do, then speaks, beeps and posts a
// pop-up and a Messages panel row. Quiet while a log is replayed.
import { invoke } from "./vehicleInvoke";
import i18n from "../i18n";
import type { FleetVehicle, Telemetry } from "./core";
import { inTauri } from "./core";
import { field, fieldLabel, fmtValue, MAV, mavValues } from "./fields";
import { fleetLive, vehicleName } from "./fleet";
import { useLogs } from "./logs";
import { isMuted, useMessageLog } from "./messageLog";
import { findSilence } from "./silence";
import { beep, sayLine } from "./speech";
import { live, useApp } from "./store";
import { toDisplay } from "./units";
import { shareToast } from "./windowBridge";
import { evaluateRules, rawKeys, SEVERITY_MAV, SEVERITY_TOAST, useWarnRules, CMP_SIGN, type Firing, type RuleState, type Sample, type WarnRule } from "./warnRules";

const TICK_MS = 250;

/** Values another fleet vehicle reports (its FleetVehicle row), in SI. */
const FLEET_KEYS: Record<string, (v: FleetVehicle) => number> = {
  alt_rel: (v) => v.alt_rel,
  heading: (v) => v.heading,
  groundspeed: (v) => v.groundspeed,
  climb: (v) => v.climb,
  battery_remaining: (v) => v.battery_remaining,
  battery_voltage: (v) => v.battery_voltage,
  gps_sats: (v) => v.gps_sats,
  dist_to_home: (v) => (v.has_home ? v.dist_to_home : NaN),
  wp_dist: (v) => v.wp_dist,
  roll: (v) => (v.roll * 180) / Math.PI,
  link_loss: (v) => v.link_loss_pct,
};

/** Keys whose value is known for every vehicle in the fleet, not only the active one. */
export const fleetKeys = () => Object.keys(FLEET_KEYS);

/** A fleet vehicle's value in the user's display units, as `field(k).get` gives it. */
function fleetValue(v: FleetVehicle, key: string): number {
  const get = FLEET_KEYS[key];
  if (!get) return NaN;
  const raw = get(v);
  if (key === "battery_remaining" && raw < 0) return NaN;
  const dim = field(key).dim;
  return dim ? toDisplay(dim, raw) : raw;
}

function activeValue(t: Telemetry, key: string): number {
  const v = field(key).get(t);
  // -1 means "no battery monitor".
  if (key === "battery_remaining" && v < 0) return NaN;
  return v;
}

/** A rule's threshold in the units its value is read in. */
export function thresholdShown(r: Pick<WarnRule, "key" | "value">): number {
  const dim = field(r.key).dim;
  return dim ? toDisplay(dim, r.value) : r.value;
}

/** The words of a rule: its own text, or "<name> > <threshold> <unit>". */
export function ruleText(r: WarnRule): string {
  if (r.text.trim()) return r.text.trim();
  const f = field(r.key);
  return `${fieldLabel(i18n.t, r.key)} ${CMP_SIGN[r.cmp]} ${fmtValue(thresholdShown(r), f.decimals < 0 ? -1 : f.decimals)}${f.unit ? ` ${f.unit}` : ""}`;
}

/** The vehicle the user flies, read from its full telemetry (exported for tests). */
export const activeSample = (t: Telemetry): Sample => ({ sysid: t.sysid, active: true, armed: t.armed, read: (k) => activeValue(t, k) });

/** Another fleet vehicle, read from its fleet row (exported for tests). */
export const fleetSample = (v: FleetVehicle): Sample => ({ sysid: v.sysid, active: false, armed: v.armed, read: (k) => fleetValue(v, k) });

function samples(): Sample[] {
  const out: Sample[] = [];
  const t = live.t;
  const fresh = t && performance.now() - live.at < 3000 && !useApp.getState().vehicleLost;
  if (t && fresh) out.push(activeSample(t));
  for (const v of fleetLive.vehicles) {
    if (t && v.sysid === t.sysid) continue;
    // Stale rows (a lost vehicle) say nothing.
    if (v.age_ms > 3000) continue;
    out.push(fleetSample(v));
  }
  return out;
}

/**
 * What a firing says and shows. It stays the same while the rule repeats (no
 * live value in it), so the Messages panel folds repeats into one row and a
 * muted rule stays muted.
 */
export function firingText(r: WarnRule, vehicle: string | null): string {
  const text = ruleText(r);
  return vehicle ? `${vehicle}: ${text}` : text;
}

/** Speak, beep and post one firing (exported for tests). */
export function fire(f: Firing) {
  const r = f.rule;
  const fleet = fleetLive.vehicles.length > 1 || r.vehicle !== "active";
  const text = firingText(r, fleet ? vehicleName(f.sysid) : null);
  // Muted and silenced on the rule's own words (what the menu uses) and the vehicle id,
  // so the name in front (only with several vehicles) doesn't matter.
  const raw = ruleText(r);
  if (isMuted(text) || isMuted(raw)) return;
  const quiet = !!findSilence(raw, f.sysid);
  if (!quiet && r.tone && r.severity !== "info") beep(r.severity);
  // Said by Ava once she has the rule's words (fetched the first time), name first.
  if (!quiet && r.speak) sayLine(raw, r.severity === "crit", fleet ? vehicleName(f.sysid) : undefined, true);
  if (r.message) {
    const kind = SEVERITY_TOAST[r.severity];
    // Info is below what the panel collects on its own, so add its row here.
    const item = r.severity === "info" ? useMessageLog.getState().add({ severity: SEVERITY_MAV.info, text, raw, source: "alert", sysid: f.sysid }).id : undefined;
    const severity = SEVERITY_MAV[r.severity];
    // A user's warning or critical rule is an alarm, whatever it says.
    const alarm = r.severity !== "info";
    useApp.getState().toast(kind, text, { source: "alert", sysid: f.sysid, item, raw, severity, alarm });
    if (!quiet) shareToast(kind, text, { raw, sysid: f.sysid, severity, alarm });
  }
}

let started = false;

export function startWarnRules() {
  if (started) return;
  started = true;
  const state: RuleState = new Map();
  let polling = false;
  setInterval(() => {
    const rules = useWarnRules.getState().rules;
    if (!rules.some((r) => r.on) || useLogs.getState().replay) return;
    // Raw MAVLink fields: one poll per tick, into the gadgets' value map.
    const raw = rawKeys(rules);
    if (raw.length && inTauri && !polling) {
      polling = true;
      invoke<(number | null)[]>("mav_values", { keys: raw.map((k) => k.slice(MAV.length)) })
        .then((v) => raw.forEach((k, i) => mavValues.set(k, v[i] ?? NaN)))
        .catch(() => raw.forEach((k) => mavValues.set(k, NaN)))
        .finally(() => (polling = false));
    }
    for (const f of evaluateRules(rules, samples(), state, performance.now(), thresholdShown)) fire(f);
  }, TICK_MS);
}
