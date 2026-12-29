// Formation flight: the saved shape and spacing, the live status the core
// reports, and small pure helpers for the dialog and the map. The core flies
// the formation (crates/mavcraft-core/src/gcs/formation.rs); nothing here
// computes a point a vehicle is sent.
import { create } from "zustand";
import { core, inTauri, onCoreEvent, type FormationLeave, type FormationSettings, type FormationShape, type FormationStatus, type FormationWing } from "./core";
import { definePrefs } from "./prefs";
import { errorText } from "./actions";
import { useApp } from "./store";

export const SHAPES: FormationShape[] = ["vee", "lineAbreast", "column", "echelonRight", "echelonLeft", "diamond", "box", "circle"];

/** The same limits the core clamps to. */
export const GAP = { min: 5, max: 200 };
export const ALT_STEP = { min: 0, max: 20 };

export const useFormationPrefs = definePrefs("formation", {
  shape: "vee" as FormationShape,
  gap: 15,
  altStep: 5,
});

export function settingsFrom(p: { shape: FormationShape; gap: number; altStep: number }): FormationSettings {
  const clamp = (v: number, r: { min: number; max: number }, d: number) => (Number.isFinite(v) ? Math.min(r.max, Math.max(r.min, v)) : d);
  return { shape: p.shape, gap: clamp(p.gap, GAP, 15), altStep: clamp(p.altStep, ALT_STEP, 5) };
}

export const useFormation = create<{
  /** Every formation the core knows: running, or stopped until dismissed. */
  list: FormationStatus[];
  /** The start dialog, with the vehicles it was opened for. */
  dialog: { targets: number[]; leader: number | null } | null;
  set: (p: Partial<{ list: FormationStatus[]; dialog: { targets: number[]; leader: number | null } | null }>) => void;
}>((set) => ({ list: [], dialog: null, set: (p) => set(p) }));

export const isRunning = (s: FormationStatus) => s.state === "running";
export const anyRunning = (list: FormationStatus[]) => list.some(isRunning);

/** The running formation `sysid` is in (as leader or a wingman still in it). */
export function formationOf(list: FormationStatus[], sysid: number): { status: FormationStatus; role: "leader" | "wingman" } | null {
  for (const s of list) {
    if (!isRunning(s)) continue;
    if (s.leader === sysid) return { status: s, role: "leader" };
    if (s.wingmen.some((w) => w.sysid === sysid && w.state !== "dropped")) return { status: s, role: "wingman" };
  }
  return null;
}

/**
 * Every wingman flying in a formation now, with its leader (sysid and the
 * name `nameOf` gives it): for `PlanOptions.wingmen`, so a group command
 * goes to the leader and its wingmen follow.
 */
export function formationWingmen(nameOf: (sysid: number) => string, list = useFormation.getState().list): Record<number, { leader: number; name: string }> {
  const out: Record<number, { leader: number; name: string }> = {};
  for (const s of list) {
    if (!isRunning(s) || s.leader === null) continue;
    for (const w of s.wingmen) if (w.state !== "dropped") out[w.sysid] = { leader: s.leader, name: nameOf(s.leader) };
  }
  return out;
}

let timer: ReturnType<typeof setInterval> | null = null;
let bridged = false;

export async function refreshFormation() {
  if (!inTauri) return;
  try {
    const list = await core.formationList();
    useFormation.getState().set({ list });
    if (anyRunning(list)) poll();
    else stopPoll();
  } catch {
    /* core not ready */
  }
}

function poll() {
  if (timer) return;
  timer = setInterval(() => void refreshFormation(), 500);
}

function stopPoll() {
  if (timer) clearInterval(timer);
  timer = null;
}

function bridge() {
  if (bridged || !inTauri) return;
  bridged = true;
  void onCoreEvent((e) => {
    if (e.type === "formationChanged") void refreshFormation();
  });
}

/** Start listening for formation changes (the app calls this once). */
export function watchFormations() {
  bridge();
  void refreshFormation();
}

/** Open the start dialog for `targets` (the fleet selection, or the whole fleet). */
export function openFormation(targets: number[], leader: number | null = null) {
  bridge();
  useFormation.getState().set({ dialog: { targets, leader } });
}

function upsert(status: FormationStatus) {
  const rest = useFormation.getState().list.filter((s) => s.leader !== status.leader);
  useFormation.getState().set({ list: [...rest, status].sort((a, b) => (a.leader ?? 0) - (b.leader ?? 0)) });
}

/**
 * Start flying `wingmen` around `leader`. Switches the wingmen to their follow
 * mode, so it runs only from the dialog's SlideToConfirm. Returns the status;
 * a wingman the core left out says why. Other formations keep flying; a
 * wingman taken from one of them leaves it.
 */
export async function startFormation(leader: number, wingmen: number[], settings: FormationSettings): Promise<FormationStatus | null> {
  bridge();
  try {
    const status = await core.formationStart(leader, wingmen, settings);
    upsert(status);
    void refreshFormation();
    if (isRunning(status)) poll();
    return status;
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return null;
  }
}

/** Stop the formation `leader` leads (none: every formation). */
export async function stopFormation(leader?: number) {
  try {
    await core.formationStop(leader);
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
  await refreshFormation();
}

/** Hide a stopped formation's bar. */
export async function dismissFormation(leader: number) {
  useFormation.getState().set({ list: useFormation.getState().list.filter((s) => s.leader !== leader) });
  await core.formationDismiss(leader).catch(() => {});
}

/** Change one formation's shape or spacing while flying (saved as the default for the next one too). */
export function changeFormation(leader: number, p: Partial<{ shape: FormationShape; gap: number; altStep: number }>) {
  const st = useFormation.getState().list.find((s) => s.leader === leader);
  const cur = st?.settings ?? settingsFrom(useFormationPrefs.getState());
  useFormationPrefs.getState().set(p);
  const next = settingsFrom({ ...cur, ...p });
  if (st && isRunning(st)) {
    void core.formationSettings(leader, next).catch(() => {});
    upsert({ ...st, settings: next });
  }
}

export function removeWingman(leader: number, sysid: number) {
  void core.formationRemove(leader, sysid).catch(() => {});
}

/** A wingman this close to its slot on the map is in place (m). */
export const IN_PLACE_M = 5;
/**
 * The same for a plane: it can't stop on its slot. It steers at a point ahead
 * of it and keeps station by its speed, a few dozen metres around the slot.
 */
export const PLANE_IN_PLACE_M = 40;

/**
 * Where a wingman is on its way into the shape. The core calls it in its slot
 * as soon as it flies there, so "in place" also needs it to have arrived:
 * until its distance is known it is still joining.
 */
export function wingPlace(w: FormationWing, plane = false): "joining" | "moving" | "inPlace" | "dropped" {
  if (w.state === "dropped") return "dropped";
  if (w.state === "joining" || w.offBy === null) return "joining";
  return w.offBy > (plane ? PLANE_IN_PLACE_M : IN_PLACE_M) ? "moving" : "inPlace";
}

/** i18n key and values for why a wingman left. */
export function leaveText(l: FormationLeave): { key: string; vars?: Record<string, string | number> } {
  switch (l.reason) {
    case "tooFar":
      return { key: "formation.leave.tooFar", vars: { m: l.metres } };
    case "modeChanged":
      return { key: "formation.leave.modeChanged", vars: { mode: l.mode } };
    case "slotJumped":
      return { key: "formation.leave.slotJumped" };
    case "error":
      return { key: "formation.leave.error", vars: { detail: l.detail } };
    case "joinedOther":
      return { key: "formation.leave.joinedOther", vars: { n: l.leader } };
    case "otherCommand":
      return l.command ? { key: "formation.leave.otherCommandNamed", vars: { command: l.command } } : { key: "formation.leave.otherCommand" };
    default:
      return { key: `formation.leave.${l.reason}` };
  }
}

/**
 * Where slot `i` of `n` sits, as metres (forward, right) from the leader: the
 * shape diagrams in the dialog. Mirrors `formation::slot` in the core, which
 * is what the vehicles are actually sent.
 */
export function slot(shape: FormationShape, i: number, n: number, gap: number): [number, number] {
  const k = Math.floor(i / 2) + 1;
  const side = i % 2 === 0 ? 1 : -1;
  const r = i + 1;
  switch (shape) {
    case "vee":
      return [-k * gap, side * k * gap];
    case "lineAbreast":
      return [0, side * k * gap];
    case "column":
      return [-r * gap, 0];
    case "echelonRight":
      return [-r * gap, r * gap];
    case "echelonLeft":
      return [-r * gap, -r * gap];
    case "diamond": {
      const ring = Math.floor(i / 3) + 1;
      return i % 3 === 0 ? [-ring * gap, ring * gap] : i % 3 === 1 ? [-ring * gap, -ring * gap] : [-2 * ring * gap, 0];
    }
    case "box": {
      const cols = Math.max(2, Math.ceil(Math.sqrt(n + 1)));
      const j = i + 1;
      return [-Math.floor(j / cols) * gap, (j % cols) * gap];
    }
    case "circle": {
      const m = Math.max(1, n);
      const rad = m > 2 ? Math.max(gap, gap / (2 * Math.sin(Math.PI / m))) : gap;
      const a = ((360 * i) / m + 180) * (Math.PI / 180);
      return [Math.cos(a) * rad, Math.sin(a) * rad];
    }
  }
}
