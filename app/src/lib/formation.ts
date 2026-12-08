// Formation flight: the saved shape and spacing, the live status the core
// reports, and small pure helpers for the dialog and the map. The core flies
// the formation (crates/mavcraft-core/src/gcs/formation.rs); nothing here
// computes a point a vehicle is sent.
import { create } from "zustand";
import { core, inTauri, onCoreEvent, type FormationLeave, type FormationSettings, type FormationShape, type FormationStatus } from "./core";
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

const OFF: FormationStatus = { state: "off", leader: null, settings: null, wingmen: [], sent: 0 };

export const useFormation = create<{
  status: FormationStatus;
  /** The start dialog, with the vehicles it was opened for. */
  dialog: { targets: number[]; leader: number | null } | null;
  set: (p: Partial<{ status: FormationStatus; dialog: { targets: number[]; leader: number | null } | null }>) => void;
}>((set) => ({ status: OFF, dialog: null, set: (p) => set(p) }));

export const isRunning = (s: FormationStatus) => s.state === "running";

let timer: ReturnType<typeof setInterval> | null = null;
let bridged = false;

export async function refreshFormation() {
  if (!inTauri) return;
  try {
    const status = await core.formationStatus();
    useFormation.getState().set({ status });
    if (isRunning(status)) poll();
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

/** Open the start dialog for `targets` (the fleet selection, or the whole fleet). */
export function openFormation(targets: number[], leader: number | null = null) {
  bridge();
  useFormation.getState().set({ dialog: { targets, leader } });
}

/**
 * Start flying `wingmen` around `leader`. Switches the wingmen to their follow
 * mode, so it runs only from the dialog's SlideToConfirm. Returns the status;
 * a wingman the core left out says why.
 */
export async function startFormation(leader: number, wingmen: number[], settings: FormationSettings): Promise<FormationStatus | null> {
  bridge();
  try {
    const status = await core.formationStart(leader, wingmen, settings);
    useFormation.getState().set({ status });
    if (isRunning(status)) poll();
    return status;
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return null;
  }
}

export async function stopFormation() {
  try {
    await core.formationStop();
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
  await refreshFormation();
}

/** Change the shape or spacing while flying: saved, and the wingmen re-form. */
export function changeFormation(p: Partial<{ shape: FormationShape; gap: number; altStep: number }>) {
  const prefs = useFormationPrefs.getState();
  prefs.set(p);
  const next = settingsFrom({ ...useFormationPrefs.getState() });
  const st = useFormation.getState().status;
  if (isRunning(st)) {
    void core.formationSettings(next).catch(() => {});
    useFormation.getState().set({ status: { ...st, settings: next } });
  }
}

export function removeWingman(sysid: number) {
  void core.formationRemove(sysid).catch(() => {});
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
