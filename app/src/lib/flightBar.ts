// The Flight controls gadget (Pause, Altitude, Speed, Radius, ...): which
// buttons show, in what order, and when. Each kind of vehicle keeps its own
// list, so a plane's Radius never crowds a copter's bar. A button is either a
// built-in in-flight control (its popover and per-vehicle rules live in
// components/FlightStrip.tsx) or a user action button, the same as on a
// control panel gadget (lib/actionButtons.ts), sent through buttonSend.
import type { VehicleProfile } from "./core";
import { definePrefs } from "./prefs";
import type { GadgetCfg } from "./store";
import { CONFIRMS, cleanButton, newButtonId, type ActionButton, type ActionType, type Confirm } from "./actionButtons";
import { fromDisplay } from "./units";
import { cleanBtnSize, type BtnSize } from "./gadgetLook";

/** The built-in in-flight controls. Pause turns into Continue while paused. */
export const BUILTINS = ["pause", "alt", "speed", "vtolTransition", "loiter", "abortLanding", "parachute", "delivery"] as const;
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
  /** Pause, Abort landing and a Speed step: how a press is confirmed (default: a second click). */
  confirm?: Confirm;
  /** A built-in's own size (an action button keeps its size in `button.size`). */
  size?: BtnSize;
}

/** An entry's own size: a built-in's, or its action button's. */
export const entrySize = (e: BarEntry): BtnSize | undefined => (e.builtin ? e.size : e.button?.size);

/**
 * Built-ins that send at once and so ask for confirmation. Altitude (picker or
 * step), Speed's picker, Radius and Continue already confirm in their picker or
 * preview.
 */
export function confirmable(e: Pick<BarEntry, "builtin" | "press">): boolean {
  return e.builtin === "pause" || e.builtin === "abortLanding" || e.builtin === "parachute" || (e.builtin === "speed" && e.press === "step");
}

/** The parachute release can't be undone: it asks for a hold or a slide, never less. */
export const PARACHUTE_CONFIRMS: Confirm[] = ["hold", "slide"];

/** The confirmations a built-in may be set to. */
export const confirmsFor = (b: Builtin | undefined): Confirm[] => (b === "parachute" ? PARACHUTE_CONFIRMS : CONFIRMS);

/** How a press of a built-in is confirmed. */
export function builtinConfirm(e: Pick<BarEntry, "builtin" | "press" | "confirm">): Confirm {
  if (e.builtin === "parachute") return e.confirm && PARACHUTE_CONFIRMS.includes(e.confirm) ? e.confirm : "slide";
  return confirmable(e) ? (e.confirm ?? "click") : "none";
}

/** Action types that move the vehicle or change its mode: added to the row asking for a second click. */
const MOVES: ActionType[] = ["rtl", "land", "hold", "mission", "takeoff", "speed", "mode"];
export const flightButtonConfirm = (type: ActionType): Confirm | undefined => (MOVES.includes(type) ? "click" : undefined);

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

export interface FlightBarPrefs {
  /** Per vehicle group; a missing group uses the defaults. */
  layouts: Partial<Record<Group, BarEntry[]>>;
  /** The gadget has been put on the Fly view once (it is not put back after the user removes it). */
  placed: boolean;
}

/** The out-of-the-box list: every built-in (each hides itself where it doesn't apply). */
export function defaultEntries(): BarEntry[] {
  return BUILTINS.map((b) => ({ id: b, builtin: b, show: "always" }));
}

export const useFlightBar = definePrefs<FlightBarPrefs>("flightBar", { layouts: {}, placed: false });

/** Steps offered for Altitude and Speed, and the bounds of a stored step. */
export const MAX_STEP = 500;
/** A step (m or m/s, up or down) an entry can keep; any other makes its button open the picker again. */
export const validStep = (step: unknown): step is number => typeof step === "number" && Number.isFinite(step) && step !== 0 && Math.abs(step) <= MAX_STEP;
/** The step typed in the button's settings, in the unit shown, or null while it isn't one the button can keep. */
export function typedStep(b: "alt" | "speed", text: string): number | null {
  const step = fromDisplay(b, Number(text));
  return validStep(step) ? step : null;
}

/** A stored entry made safe to use: unknown built-ins and broken buttons dropped, bad values reset. */
export function cleanEntry(e: unknown): BarEntry | null {
  if (!e || typeof e !== "object") return null;
  const x = e as Partial<BarEntry>;
  if (typeof x.id !== "string" || !x.id) return null;
  const show = isShow(x.show) ? x.show : "always";
  if (x.builtin !== undefined) {
    if (!isBuiltin(x.builtin)) return null;
    const out: BarEntry = { id: x.id, builtin: x.builtin, show };
    if ((x.builtin === "alt" || x.builtin === "speed") && x.press === "step" && validStep(x.step)) {
      out.press = "step";
      out.step = x.step;
    }
    if (confirmable(out) && typeof x.confirm === "string" && (confirmsFor(out.builtin) as string[]).includes(x.confirm)) out.confirm = x.confirm;
    const size = cleanBtnSize(x.size);
    if (size) out.size = size;
    return out;
  }
  // Action buttons are checked the same way as a control panel's (steps, toggles, rules...).
  const button = cleanButton(x.button, x.id);
  return button ? { id: x.id, button, show } : null;
}

/**
 * The list for a vehicle group: the saved one (cleaned) or, when none is
 * saved, the defaults. With `empty`, a missing list is empty instead (an extra
 * Flight controls gadget starts with no buttons; the first one has the built-ins).
 */
export function entriesFor(p: Pick<FlightBarPrefs, "layouts"> & Partial<FlightBarPrefs>, g: Group, empty = false): BarEntry[] {
  const saved = p.layouts[g];
  if (!Array.isArray(saved)) return empty ? [] : defaultEntries();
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

/**
 * The other buttons a key presses, on control panels and on Flight controls
 * (their lists for the connected kind of vehicle): all of them would go off.
 */
export function alsoOnKey(b: Pick<ActionButton, "id" | "key">, gadgets: Pick<GadgetCfg, "kind" | "buttons" | "flightLayouts">[], layouts: FlightBarPrefs["layouts"], group: Group): ActionButton[] {
  if (!b.key) return [];
  const out = new Map<string, ActionButton>();
  for (const g of gadgets) {
    const on = g.kind === "flight" ? entriesFor({ layouts: g.flightLayouts ?? layouts }, group, !!g.flightLayouts).flatMap((e) => e.button ?? []) : (g.buttons ?? []);
    for (const x of on) if (x.id !== b.id && x.key === b.key) out.set(x.id, x);
  }
  return [...out.values()];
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

/**
 * Where one step press takes a value: `now + step`, or null when that falls to
 * `floor` or below (Altitude: 1 m above home; Speed: 0). Never rounded up to a
 * floor, so a "slower" press can't make anything faster.
 */
export function stepTo(now: number, step: number, floor: number): number | null {
  const to = now + step;
  return Number.isFinite(to) && to > floor ? to : null;
}
