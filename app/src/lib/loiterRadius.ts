// Loiter radius in flight: the radius a fixed-wing circles at in Loiter,
// Guided, RTL and mission loiters (ArduPlane WP_LOITER_RAD, negative for
// anticlockwise; PX4 NAV_LOITER_RAD, always clockwise). What each vehicle
// takes comes from the core's `commands.loiter_radius`; the write goes out
// as a fleet job, so a selection of planes is set at once.
//
// "Only this flight" remembers each vehicle's old value (from the job's
// Param step) and writes it back when the vehicle disarms.
import { create } from "zustand";
import { boardKey, boardKeySoon, lastBoardKey } from "./boardKey";
import type { FleetVehicle, VehicleCommands } from "./core";
import { destination } from "./geo";
import { definePrefs } from "./prefs";

type LoiterRadius = NonNullable<VehicleCommands["loiter_radius"]>;

/** The setting for a vehicle, or null when its type has no loiter radius. */
export function loiterOf(v: Pick<FleetVehicle, "commands">): LoiterRadius | null {
  return (v.commands?.supported && v.commands.loiter_radius) || null;
}

/** Whether the radius applies in the vehicle's current mode (not while a QuadPlane hovers). */
export function circlesNow(v: Pick<FleetVehicle, "commands" | "mode">): boolean {
  const lr = loiterOf(v);
  return !!lr && !lr.hover_modes.includes(v.mode);
}

/** The vehicles of `targets` the control can set. */
export function loiterTargets(targets: FleetVehicle[]): FleetVehicle[] {
  return targets.filter((v) => loiterOf(v));
}

/** Longest radius on the slider, m; larger values are typed (up to `max`). */
export const SLIDER_MAX = 1000;

/**
 * What every target accepts (`min`, `max`), where the slider ends
 * (`sliderMax`), and whether any of them takes a direction.
 */
export function loiterRange(targets: FleetVehicle[]): { min: number; max: number; sliderMax: number; direction: boolean } {
  const lrs = targets.map(loiterOf).filter((x): x is LoiterRadius => !!x);
  if (!lrs.length) return { min: 10, max: SLIDER_MAX, sliderMax: SLIDER_MAX, direction: false };
  const max = Math.min(...lrs.map((l) => l.max));
  return {
    min: Math.max(...lrs.map((l) => l.min)),
    max,
    // A slider past 1 km is too coarse to use; type a bigger value instead.
    sliderMax: Math.min(SLIDER_MAX, max),
    direction: lrs.some((l) => l.direction),
  };
}

/** A radius (m, positive) kept within what the vehicle takes. */
export function clampLoiter(r: number, min: number, max: number): number {
  if (!Number.isFinite(r)) return min;
  return Math.min(max, Math.max(min, Math.round(Math.abs(r))));
}

/** The signed value sent: negative circles anticlockwise. */
export function signedRadius(radius: number, clockwise: boolean): number {
  return clockwise ? Math.abs(radius) : -Math.abs(radius);
}

/**
 * Where the vehicle is circling, from NAV_CONTROLLER_OUTPUT: in a loiter the
 * target is the loiter centre, so it lies `wp_dist` m along `target_bearing`.
 * null without nav data or a position.
 */
export function loiterCentre(v: Pick<FleetVehicle, "lat" | "lon" | "has_position" | "has_nav" | "wp_dist" | "target_bearing">): { lat: number; lon: number } | null {
  if (!v.has_position || !v.has_nav || !(v.wp_dist >= 0)) return null;
  return destination(v.lat, v.lon, v.target_bearing, v.wp_dist);
}

/** The value the vehicle holds now, from the active vehicle's loaded parameters, or null. */
export function currentRadius(params: Record<string, { value: number } | undefined>, lr: LoiterRadius | null): number | null {
  const p = lr ? params[lr.param] : undefined;
  return p && Number.isFinite(p.value) ? p.value : null;
}

// --------------------------------------------------------- the open panel

/** The panel's draft, shown as a dashed circle around each target's loiter centre. */
export interface LoiterDraft {
  sysids: number[];
  /** Metres, positive. */
  radius: number;
  clockwise: boolean;
  min: number;
  max: number;
}

export const useLoiterDraft = create<{
  draft: LoiterDraft | null;
  set: (d: LoiterDraft | null) => void;
  setRadius: (r: number) => void;
}>((set, get) => ({
  draft: null,
  set: (draft) => set({ draft }),
  setRadius: (r) => {
    const d = get().draft;
    if (d) set({ draft: { ...d, radius: clampLoiter(r, d.min, d.max) } });
  },
}));

// ------------------------------------------------ the detached map

const DRAFT_EVENT = "mavcraft://loiter-draft";
const RADIUS_EVENT = "mavcraft://loiter-radius";

/**
 * The popover lives in the main window, the Fly map may be in a pop-out:
 * the main window sends its draft to every pop-out, and a drag on a
 * pop-out's handle sends the new radius back. Call once per window, in Tauri.
 */
export async function startLoiterBridge(popout: boolean) {
  const { emit, listen } = await import("@tauri-apps/api/event");
  if (popout) {
    let applying = false;
    await listen<LoiterDraft | null>(DRAFT_EVENT, (e) => {
      applying = true;
      useLoiterDraft.getState().set(e.payload);
      applying = false;
    });
    useLoiterDraft.subscribe((s, prev) => {
      if (!applying && s.draft && s.draft.radius !== prev.draft?.radius) void emit(RADIUS_EVENT, s.draft.radius).catch(() => {});
    });
  } else {
    useLoiterDraft.subscribe((s, prev) => s.draft !== prev.draft && void emit(DRAFT_EVENT, s.draft).catch(() => {}));
    await listen<number>(RADIUS_EVENT, (e) => useLoiterDraft.getState().setRadius(e.payload));
  }
}

// --------------------------------------------------- only this flight

/** `restore`: per vehicle (`restoreKey`), the signed value to write back on disarm. */
export const useLoiterPrefs = definePrefs("loiter", {
  onlyThisFlight: false,
  restore: {} as Record<string, number>,
});

// Values an earlier version kept by the bare system id: whose they are isn't known.
{
  const { restore, set } = useLoiterPrefs.getState();
  const known = Object.entries(restore).filter(([k]) => k.includes(":"));
  if (known.length < Object.keys(restore).length) set({ restore: Object.fromEntries(known) });
}

/**
 * Whose old value it is: the flight controller's own key. The next plane often
 * has the same id, and its radius is its own. One that doesn't tell its serial
 * goes by its id, and only ever matches another that doesn't.
 */
export const restoreKey = (sysid: number, board: string | null) => board ?? `id:${sysid}`;

/** Ask who it is for as long as the core does (a minute), before it goes by its id. */
const askBoard = (sysid: number) => boardKeySoon(sysid, 120);

/** How long a request to remember an old value waits for its write, ms. */
const PENDING_MS = 30_000;

/** Sysids whose next radius write should be undone on disarm, until when. */
const pending = new Map<number, number>();

/** Called just before sending: the old values of these vehicles get remembered. */
export function rememberOldRadius(sysids: number[], now = Date.now()) {
  for (const s of sysids) pending.set(s, now + PENDING_MS);
}

/** The write for this vehicle failed or was cancelled: nothing to remember. */
export function forgetOldRadius(sysid: number) {
  pending.delete(sysid);
}

/**
 * A fleet job wrote a parameter: when it is a loiter radius this flight
 * should undo, keep the first old value (later changes in the same flight
 * must not overwrite what it had before the flight).
 */
export async function onLoiterParam(sysid: number, name: string, from: number | null, now = Date.now(), ask: (sysid: number) => Promise<string | null> = askBoard) {
  if (!name.endsWith("LOITER_RAD")) return;
  const until = pending.get(sysid);
  pending.delete(sysid);
  if (until === undefined || until < now || from === null) return;
  // Not the last answer: a plane that just took over the id is asked still.
  const key = restoreKey(sysid, await ask(sysid));
  const p = useLoiterPrefs.getState();
  if (key in p.restore) return;
  p.set({ restore: { ...p.restore, [key]: from } });
}

/**
 * The vehicles to put back now: those with a remembered value that are
 * connected and disarmed. `board` tells which flight controller an id is.
 */
export function restoresDue(restore: Record<string, number>, vehicles: Pick<FleetVehicle, "sysid" | "armed" | "health">[], board: (sysid: number) => string | null = lastBoardKey): [number, string, number][] {
  if (!Object.keys(restore).length) return [];
  const out: [number, string, number][] = [];
  for (const v of vehicles) {
    const key = restoreKey(v.sysid, board(v.sysid));
    if (key in restore && !v.armed && v.health !== "lost") out.push([v.sysid, key, restore[key]]);
  }
  return out;
}

/** Wait between tries when a write back fails, ms. */
const RETRY_MS = 15_000;
/** Per vehicle: a write back is running (Infinity) or may be tried again after this time. */
const restoring = new Map<string, number>();

/**
 * Fleet update (main window only): write back the remembered radius of each
 * vehicle that disarmed, exactly as it was. `send` runs the write and says
 * whether the vehicle took it; the value is forgotten only then. The vehicle
 * is asked who it is first: the last answer can be of the one before it.
 */
export function checkLoiterRestore(vehicles: Pick<FleetVehicle, "sysid" | "armed" | "health">[], send: (sysid: number, value: number) => Promise<boolean>, now = Date.now(), ask: (sysid: number) => Promise<string | null> = boardKey) {
  const restore = useLoiterPrefs.getState().restore;
  for (const [sysid, key, value] of restoresDue(restore, vehicles)) {
    if ((restoring.get(key) ?? 0) > now) continue;
    restoring.set(key, Infinity);
    ask(sysid)
      .then((board) => restoreKey(sysid, board) === key && send(sysid, value))
      .catch(() => false)
      .then((ok) => {
        if (ok) {
          const r = { ...useLoiterPrefs.getState().restore };
          if (r[key] === value) delete r[key];
          useLoiterPrefs.getState().set({ restore: r });
          restoring.delete(key);
        } else restoring.set(key, Date.now() + RETRY_MS);
      });
  }
}
