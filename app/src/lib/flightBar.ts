// The top bar's flight controls (Pause, Altitude, Speed, Radius, ...): which
// buttons show, in what order, and when. Each kind of vehicle keeps its own
// list, so a plane's Radius never crowds a copter's bar. A button is either a
// built-in in-flight control (its popover and per-vehicle rules live in
// components/FlightStrip.tsx) or a user action button, the same as on a
// control panel gadget (lib/actionButtons.ts), sent through buttonSend.
import type { VehicleProfile } from "./core";
import { definePrefs } from "./prefs";
import { ACTION_TYPES, isColor, isIcon, newButtonId, type ActionButton } from "./actionButtons";

/** The built-in in-flight controls. Pause turns into Continue while paused. */
export const BUILTINS = ["pause", "alt", "speed", "loiter", "abortLanding"] as const;
export type Builtin = (typeof BUILTINS)[number];
export const isBuiltin = (x: unknown): x is Builtin => typeof x === "string" && (BUILTINS as readonly string[]).includes(x);

/** When a button (or the whole group) shows: always, only while armed, or only while flying. */
export type Show = "always" | "armed" | "flying";
export const SHOWS: Show[] = ["always", "armed", "flying"];
const isShow = (x: unknown): x is Show => typeof x === "string" && (SHOWS as string[]).includes(x);

/** What a click on Altitude or Speed does: open the picker, or go straight to a step / a value. */
export type Press = "picker" | "step";

export interface BarEntry {
  id: string;
  builtin?: Builtin;
  /** A user action button (when not a built-in). */
  button?: ActionButton;
  show: Show;
  /** Altitude and Speed: one click changes by `step` (m or m/s, may be negative) instead of opening the picker. */
  press?: Press;
  step?: number;
}

/** Vehicle groups with a list each. */
export const GROUPS = ["copter", "plane", "vtol", "rover", "sub", "other"] as const;
export type Group = (typeof GROUPS)[number];

export function groupOf(p: VehicleProfile | null | undefined): Group {
  if (!p) return "other";
  const { class: cls, vtol } = p.kind;
  if (cls === "plane") return vtol === "yes" ? "vtol" : "plane";
  if (cls === "boat") return "rover";
  if (cls === "copter" || cls === "rover" || cls === "sub") return cls;
  return "other";
}

/** Labels beside the icons: always, never, or only when the window is wide enough. */
export type Labels = "auto" | "on" | "off";

export interface FlightBarPrefs {
  /** The whole group shows only while (any target is) armed / flying. */
  show: Show;
  labels: Labels;
  /** Per vehicle group; a missing group uses the defaults. */
  layouts: Partial<Record<Group, BarEntry[]>>;
}

/** The out-of-the-box list: every built-in (each hides itself where it doesn't apply). */
export function defaultEntries(): BarEntry[] {
  return BUILTINS.map((b) => ({ id: b, builtin: b, show: "always" }));
}

export const useFlightBar = definePrefs<FlightBarPrefs>("flightBar", { show: "always", labels: "auto", layouts: {} });

/** Steps offered for Altitude and Speed, and the bounds of a stored step. */
export const MAX_STEP = 500;

/** A stored entry made safe to use: unknown built-ins and broken buttons dropped, bad values reset. */
export function cleanEntry(e: unknown): BarEntry | null {
  if (!e || typeof e !== "object") return null;
  const x = e as Partial<BarEntry>;
  if (typeof x.id !== "string" || !x.id) return null;
  const show = isShow(x.show) ? x.show : "always";
  if (x.builtin !== undefined) {
    if (!isBuiltin(x.builtin)) return null;
    const out: BarEntry = { id: x.id, builtin: x.builtin, show };
    if ((x.builtin === "alt" || x.builtin === "speed") && x.press === "step" && typeof x.step === "number" && Number.isFinite(x.step) && x.step !== 0 && Math.abs(x.step) <= MAX_STEP) {
      out.press = "step";
      out.step = x.step;
    }
    return out;
  }
  const b = x.button;
  if (!b || typeof b !== "object" || typeof b.id !== "string" || !b.action || !ACTION_TYPES.includes(b.action.type)) return null;
  const button: ActionButton = { ...b };
  if (button.icon !== undefined && !isIcon(button.icon)) delete button.icon;
  if (button.color !== undefined && !isColor(button.color)) delete button.color;
  return { id: x.id, button, show };
}

/** The list for a vehicle group: the saved one (cleaned) or the defaults. */
export function entriesFor(p: FlightBarPrefs, g: Group): BarEntry[] {
  const saved = p.layouts[g];
  if (!Array.isArray(saved)) return defaultEntries();
  const seen = new Set<string>();
  const out: BarEntry[] = [];
  for (const e of saved) {
    const c = cleanEntry(e);
    // One of each built-in, and no two entries with one id.
    if (!c || seen.has(c.id) || (c.builtin && seen.has(`b:${c.builtin}`))) continue;
    seen.add(c.id);
    if (c.builtin) seen.add(`b:${c.builtin}`);
    out.push(c);
  }
  return out;
}

/** Whether something set to show `show` shows for these targets. */
export function showsFor(show: Show, targets: { armed: boolean; airborne: boolean }[]): boolean {
  if (show === "always") return true;
  if (show === "armed") return targets.some((v) => v.armed);
  return targets.some((v) => v.armed && v.airborne);
}

/** Built-ins not on the list yet, to offer in the Add menu. */
export const missingBuiltins = (list: BarEntry[]): Builtin[] => BUILTINS.filter((b) => !list.some((e) => e.builtin === b));

/** A new entry for a built-in or a user button. */
export function newEntry(what: Builtin | ActionButton): BarEntry {
  if (typeof what === "string") return { id: what, builtin: what, show: "always" };
  return { id: newButtonId(), button: what, show: "always" };
}

/** Moves entry `from` to index `to`. */
export function moveEntry(list: BarEntry[], from: number, to: number): BarEntry[] {
  if (from === to || from < 0 || from >= list.length) return list;
  const out = [...list];
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, x);
  return out;
}

/** Saves the list of one vehicle group. */
export function setEntries(g: Group, list: BarEntry[]) {
  const p = useFlightBar.getState();
  p.set({ layouts: { ...p.layouts, [g]: list } });
}

/** Puts one group back to the defaults. */
export function resetGroup(g: Group) {
  const p = useFlightBar.getState();
  const layouts = { ...p.layouts };
  delete layouts[g];
  p.set({ layouts });
}
