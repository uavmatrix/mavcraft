// User-defined warning rules on any telemetry value, like Mission Planner's
// Warning Manager: "when RPM > 5000 for 2 s, say 'RPM high' and show a
// warning". The value list is the gadgets' one (common values and any
// MAVLink field). `evaluateRules` is pure (samples in, firings out);
// warnRulesBridge.ts runs it on live telemetry and speaks, beeps and posts.
import { definePrefs } from "./prefs";

export type Cmp = "gt" | "ge" | "lt" | "le" | "eq" | "ne";
export const CMPS: Cmp[] = ["gt", "ge", "lt", "le", "eq", "ne"];
export const CMP_SIGN: Record<Cmp, string> = { gt: ">", ge: "≥", lt: "<", le: "≤", eq: "=", ne: "≠" };

export type RuleSeverity = "info" | "warn" | "crit";
export const SEVERITIES: RuleSeverity[] = ["info", "warn", "crit"];

/** Which vehicle a rule watches: the active one, every vehicle in the fleet, or one system id. */
export type RuleVehicle = "active" | "all" | number;

export interface WarnRule {
  id: string;
  on: boolean;
  /** Value key, as in gadgets: a common field (`alt_rel`) or `mav:MESSAGE.field`. */
  key: string;
  cmp: Cmp;
  /** Threshold in the field's base unit (SI for values with a unit dimension). */
  value: number;
  /** The condition has to hold this long before the rule fires, s. */
  holdS: number;
  severity: RuleSeverity;
  /** What to say and show; empty = "<value name> <sign> <threshold>". */
  text: string;
  speak: boolean;
  tone: boolean;
  /** Pop-up and a row in the Messages panel. */
  message: boolean;
  vehicle: RuleVehicle;
  /** Only while armed. */
  armedOnly: boolean;
  /** Fire again every N s while the condition lasts (0 = once until it clears). */
  repeatS: number;
}

export interface WarnRulePrefs {
  rules: WarnRule[];
}

export const useWarnRules = definePrefs<WarnRulePrefs>("warnRules", { rules: [] });

let seq = 0;
export const newRuleId = () => `r${Date.now().toString(36)}${(++seq).toString(36)}`;

export function newRule(p: Partial<WarnRule> = {}): WarnRule {
  return {
    id: newRuleId(),
    on: true,
    key: "battery_current",
    cmp: "gt",
    value: 0,
    holdS: 2,
    severity: "warn",
    text: "",
    speak: true,
    tone: true,
    message: true,
    vehicle: "active",
    armedOnly: false,
    repeatS: 30,
    ...p,
  };
}

/** A saved rule with every field present and sane (an older or hand-edited save). */
export function normalizeRule(r: Partial<WarnRule> | null | undefined): WarnRule | null {
  if (!r || typeof r !== "object" || typeof r.key !== "string" || !r.key) return null;
  const d = newRule({ id: typeof r.id === "string" && r.id ? r.id : newRuleId() });
  const num = (v: unknown, fb: number, min = 0) => (typeof v === "number" && isFinite(v) ? Math.max(min, v) : fb);
  const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
  const vehicle: RuleVehicle = r.vehicle === "all" || r.vehicle === "active" ? r.vehicle : typeof r.vehicle === "number" && r.vehicle > 0 ? Math.round(r.vehicle) : "active";
  return {
    id: d.id,
    on: bool(r.on, d.on),
    key: r.key,
    cmp: CMPS.includes(r.cmp as Cmp) ? (r.cmp as Cmp) : d.cmp,
    value: num(r.value, 0, -Infinity),
    holdS: num(r.holdS, d.holdS),
    severity: SEVERITIES.includes(r.severity as RuleSeverity) ? (r.severity as RuleSeverity) : d.severity,
    text: typeof r.text === "string" ? r.text : "",
    speak: bool(r.speak, d.speak),
    tone: bool(r.tone, d.tone),
    message: bool(r.message, d.message),
    vehicle,
    armedOnly: bool(r.armedOnly, d.armedOnly),
    repeatS: num(r.repeatS, d.repeatS),
  };
}

export const normalizeRules = (rs: unknown): WarnRule[] => (Array.isArray(rs) ? rs.map((r) => normalizeRule(r as Partial<WarnRule>)).filter((r): r is WarnRule => !!r) : []);

/** Equal within a small tolerance (values arrive as floats). */
const EPS = 1e-6;

/** Does `v` meet the condition? NaN (no data) never does. */
export function test(cmp: Cmp, v: number, x: number): boolean {
  if (!isFinite(v) || !isFinite(x)) return false;
  switch (cmp) {
    case "gt":
      return v > x;
    case "ge":
      return v >= x - EPS;
    case "lt":
      return v < x;
    case "le":
      return v <= x + EPS;
    case "eq":
      return Math.abs(v - x) <= Math.max(EPS, Math.abs(x) * EPS);
    case "ne":
      return Math.abs(v - x) > Math.max(EPS, Math.abs(x) * EPS);
  }
}

/** One vehicle's values at one moment. */
export interface Sample {
  sysid: number;
  /** The vehicle the user is flying (full telemetry and raw MAVLink fields). */
  active: boolean;
  armed: boolean;
  /** The value of a key in the same unit as `threshold` gives; NaN when it isn't known. */
  read: (key: string) => number;
}

/** Per rule and vehicle: since when the condition holds, when it last fired. */
export interface RuleRun {
  since: number | null;
  fired: number | null;
  /** When the condition stopped holding after firing (the episode ends after CLEAR_MS). */
  falseSince: number | null;
}
export type RuleState = Map<string, RuleRun>;

/** A fired rule's condition has to be false this long before it can fire anew, ms. */
export const CLEAR_MS = 2000;

export interface Firing {
  rule: WarnRule;
  sysid: number;
  /** The value that fired it, in the sample's units. */
  value: number;
  /** A repeat while the condition lasts (not the first time). */
  repeat: boolean;
}

/** The samples a rule looks at. */
export function samplesFor(rule: WarnRule, samples: Sample[]): Sample[] {
  if (rule.vehicle === "active") return samples.filter((s) => s.active);
  if (rule.vehicle === "all") return samples;
  return samples.filter((s) => s.sysid === rule.vehicle);
}

/**
 * Run every rule on the samples. `threshold` turns a rule's stored value into
 * the units `read` returns (display units). Mutates `state`.
 */
export function evaluateRules(rules: WarnRule[], samples: Sample[], state: RuleState, now: number, threshold: (r: WarnRule) => number = (r) => r.value): Firing[] {
  const out: Firing[] = [];
  const seen = new Set<string>();
  for (const r of rules) {
    if (!r.on) continue;
    const x = threshold(r);
    for (const s of samplesFor(r, samples)) {
      const id = `${r.id}@${s.sysid}`;
      seen.add(id);
      let run = state.get(id);
      if (!run) state.set(id, (run = { since: null, fired: null, falseSince: null }));
      const v = s.read(r.key);
      const holds = (!r.armedOnly || s.armed) && test(r.cmp, v, x);
      if (!holds) {
        run.since = null;
        if (run.fired !== null) {
          run.falseSince ??= now;
          if (now - run.falseSince >= CLEAR_MS) run.fired = run.falseSince = null;
        }
        continue;
      }
      run.falseSince = null;
      run.since ??= now;
      if (now - run.since < r.holdS * 1000) continue;
      if (run.fired === null) {
        run.fired = now;
        out.push({ rule: r, sysid: s.sysid, value: v, repeat: false });
      } else if (r.repeatS > 0 && now - run.fired >= r.repeatS * 1000) {
        run.fired = now;
        out.push({ rule: r, sysid: s.sysid, value: v, repeat: true });
      }
    }
  }
  // Rules deleted or vehicles gone: forget them, so they start fresh.
  for (const k of state.keys()) if (!seen.has(k)) state.delete(k);
  return out;
}

/** Rule keys that are raw MAVLink fields and need polling. */
export const rawKeys = (rules: WarnRule[]) => [...new Set(rules.filter((r) => r.on && r.key.startsWith("mav:")).map((r) => r.key))];

/** Severity as MAVLink's (for the Messages panel) and as a toast kind. */
export const SEVERITY_MAV: Record<RuleSeverity, number> = { info: 6, warn: 4, crit: 2 };
export const SEVERITY_TOAST = { info: "info", warn: "warn", crit: "error" } as const;
