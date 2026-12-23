// Rules on telemetry for action buttons: "Lit when servo 9 is above 1800",
// "Off when not armed", "Off when altitude is below 2 m". Pure: the panel
// evaluates them against the latest telemetry, sendButton checks them again at
// the moment of sending.
//
// A value is named by a key:
// - "armed" (1 armed, 0 not), "mode" (the flight mode's name)
// - "servo:N" output PWM and "rc:N" RC input PWM, µs (N from 1)
// - "relay:N" relay N on (1) or off (0), N from 1
// - any gadget value (lib/fields.ts: "alt_rel", "battery_remaining", "mav:MSG.field"), kept in
//   its own units (SI: metres, m/s), not the display units, so a rule means the
//   same thing after the user switches to feet. The editor shows and takes display units.
import type { Telemetry } from "./core";
import { baseField, field, scaleRaw, isMav } from "./fields";
import { fromDisplay, toDisplay } from "./units";

export type Op = "lt" | "gt" | "eq" | "ne";
export const OPS: Op[] = ["lt", "gt", "eq", "ne"];
export const OP_SIGN: Record<Op, string> = { lt: "<", gt: ">", eq: "=", ne: "≠" };

/** One rule: `v` compared with `x`. `x` is a mode name for "mode", a number for everything else. */
export interface Cond {
  v: string;
  op: Op;
  x: number | string;
}

/** Rules a button may carry at most, to keep the editor small. */
export const MAX_RULES = 3;

/** Kinds of value the rule editor offers, in order. */
export type SourceKind = "armed" | "mode" | "servo" | "rc" | "relay" | "field";
export const SOURCE_KINDS: SourceKind[] = ["armed", "mode", "servo", "rc", "relay", "field"];

export function sourceKind(v: string): SourceKind {
  if (v === "armed" || v === "mode") return v;
  const m = /^(servo|rc|relay):\d+$/.exec(v);
  return m ? (m[1] as SourceKind) : "field";
}
/** Output, RC channel or relay number of a "servo:9" key. */
export const sourceIndex = (v: string) => Number(v.split(":")[1]) || 1;

/** Which ops make sense for a value: on/off and mode values only compare for equality. */
export const opsFor = (v: string): Op[] => (["armed", "mode", "relay"].includes(sourceKind(v)) ? ["eq", "ne"] : OPS);

/** A fresh rule on a kind of value. */
export function newCond(kind: SourceKind, mode = "LOITER"): Cond {
  switch (kind) {
    case "armed":
      return { v: "armed", op: "eq", x: 0 };
    case "mode":
      return { v: "mode", op: "eq", x: mode };
    case "servo":
      return { v: "servo:9", op: "gt", x: 1800 };
    case "rc":
      return { v: "rc:7", op: "gt", x: 1800 };
    case "relay":
      return { v: "relay:1", op: "eq", x: 1 };
    case "field":
      return { v: "alt_rel", op: "lt", x: 2 };
  }
}

/** The value now, or undefined when the vehicle hasn't reported it (no telemetry, output not streamed). */
export function valueOf(v: string, t: Telemetry | null | undefined): number | string | undefined {
  if (!t) return undefined;
  switch (sourceKind(v)) {
    case "armed":
      return t.armed ? 1 : 0;
    case "mode":
      return t.mode || undefined;
    case "servo": {
      const pwm = t.servo?.[sourceIndex(v) - 1];
      // 0: the output is not in SERVO_OUTPUT_RAW (or messages haven't come yet).
      return pwm ? pwm : undefined;
    }
    case "rc": {
      const pwm = t.rc?.[sourceIndex(v) - 1];
      return pwm ? pwm : undefined;
    }
    case "relay": {
      const bit = 1 << (sourceIndex(v) - 1);
      // Only relays the vehicle says it has (RELAY_STATUS): before it reports, or for an unconfigured relay, unknown, not off.
      if (!(t.relay_present & bit)) return undefined;
      return t.relay_on & bit ? 1 : 0;
    }
    case "field": {
      // A key that names no value (misspelt, from an old file) is unknown, never another value.
      const f = baseField(v);
      const n = f ? f.get(t) : NaN;
      return Number.isFinite(n) ? n : undefined;
    }
  }
}

/** Whether the rule holds; undefined when its value isn't known. */
export function test(c: Cond, t: Telemetry | null | undefined): boolean | undefined {
  const val = valueOf(c.v, t);
  if (val === undefined) return undefined;
  if (typeof val === "string" || typeof c.x === "string") {
    const eq = String(val) === String(c.x);
    return c.op === "eq" ? eq : c.op === "ne" ? !eq : undefined;
  }
  switch (c.op) {
    case "lt":
      return val < c.x;
    case "gt":
      return val > c.x;
    // Equality on measured values allows half a unit, so "= 1500" holds at 1500.3.
    case "eq":
      return Math.abs(val - c.x) < 0.5;
    case "ne":
      return Math.abs(val - c.x) >= 0.5;
  }
}

/**
 * The first "disable when" rule that blocks the button, or null. A rule whose
 * value isn't known blocks too: we can't tell whether it is safe to press.
 */
export function blockingRule(rules: Cond[] | undefined, t: Telemetry | null | undefined): { cond: Cond; unknown: boolean } | null {
  for (const c of rules ?? []) {
    const r = test(c, t);
    if (r === undefined) return { cond: c, unknown: true };
    if (r) return { cond: c, unknown: false };
  }
  return null;
}

// ------------------------------------------------------------ stored data

// A message sent once per battery, port or name is kept as `MESSAGE#n` or `MESSAGE#name`.
const KEY = /^(armed|mode|(servo|rc):([1-9]|[1-2][0-9]|3[0-2])|relay:([1-9]|1[0-6])|[a-z][a-z0-9_]{0,40}|mav:[A-Z0-9_]{1,50}(#.{1,10})?\.[A-Za-z0-9_]{1,40}(\[\d{1,2}\])?)$/;

/** A rule from a file or old settings, or null when it can't be one. */
export function cleanCond(x: unknown): Cond | null {
  if (!x || typeof x !== "object") return null;
  const c = x as Record<string, unknown>;
  if (typeof c.v !== "string" || !KEY.test(c.v)) return null;
  if (!OPS.includes(c.op as Op) || !opsFor(c.v).includes(c.op as Op)) return null;
  if (c.v === "mode") return typeof c.x === "string" && /^[A-Z0-9_]{1,24}$/.test(c.x) ? { v: c.v, op: c.op as Op, x: c.x } : null;
  return typeof c.x === "number" && Number.isFinite(c.x) ? { v: c.v, op: c.op as Op, x: c.x } : null;
}

export function cleanConds(x: unknown): Cond[] | undefined {
  if (!Array.isArray(x)) return undefined;
  const out = x.map(cleanCond).filter((c): c is Cond => !!c).slice(0, MAX_RULES);
  return out.length ? out : undefined;
}

/** A "field" rule's threshold as the editor shows it, in the user's units. */
export function toShown(v: string, x: number): number {
  const f = baseField(v);
  return f?.dim ? toDisplay(f.dim, x) : x;
}
/** A threshold typed in the user's units, as the rule keeps it. */
export function fromShown(v: string, x: number): number {
  const f = baseField(v);
  return f?.dim ? fromDisplay(f.dim, x) : x;
}
/** A sample the value picker gives (display units; raw for MAVLink fields) as the rule keeps it. */
export function fromSample(v: string, sample: number): number {
  const f = baseField(v);
  if (!f || !Number.isFinite(sample)) return 0;
  const x = isMav(v) ? scaleRaw(f, sample) : fromShown(v, sample);
  return Number.isFinite(x) ? x : 0;
}
/** The unit a rule's value is shown in. */
export const shownUnit = (v: string) => (baseField(v) ? field(v).unit : "");

/** Telemetry values the rules of these buttons read, as one string: changes only when a result changes (cheap re-render check). */
export function rulesSig(conds: (Cond | undefined)[], t: Telemetry | null | undefined): string {
  let s = "";
  for (const c of conds) {
    const r = c ? test(c, t) : null;
    s += r === null ? "-" : r === undefined ? "?" : r ? "1" : "0";
  }
  return s;
}
