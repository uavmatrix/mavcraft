// Undo and redo for the Plan view, and the autosave that brings an unsaved
// plan back after a crash or a close.
//
// History watches the stores the Plan view edits (mission, fence zones,
// rally points, the survey / landing / delivery tools and their settings)
// instead of every place that edits them, so any edit is undoable however it
// was made: grid, map drag, right-click menu, import, survey insert, the
// assistant. The same kind of change repeated quickly (a marker or corner
// dragged, a slider moved) is one step; adding or removing anything is always
// its own step. Only the main window keeps history: pop-out maps send their edits to
// it.
//
// Autosave keeps the plan in localStorage while it has edits that are not on
// the vehicle (missionDirty / fenceDirty / rallyDirty) and removes it once
// they are written. On the next start a plan found there is offered back.
import { create } from "zustand";
import i18n from "../i18n";
import type { MissionItem } from "./core";
import { useGeo, type FenceZone, type LatLon, type RallyPoint } from "./geofence";
import { leaveLibraryMission, useLibrary } from "./missionLibrary";
import { useApp } from "./store";
import { useSurvey, useSurveyPrefs } from "./surveyState";
import { useLanding, useLandingPrefs } from "./landingState";
import { useDelivery, useDeliveryPrefs } from "./deliveryState";

/** Everything one undo step puts back. Fields are kept by reference (stores never mutate in place). */
export interface PlanSnap {
  mission: MissionItem[];
  zones: FenceZone[];
  ret: LatLon | null;
  rally: RallyPoint[];
  survey: unknown;
  surveyBlock: unknown;
  landing: unknown;
  landingBlock: unknown;
  delivery: unknown;
  deliveryBlock: unknown;
  surveyPrefs: Record<string, unknown>;
  landingPrefs: Record<string, unknown>;
  deliveryPrefs: Record<string, unknown>;
  /** The library mission this plan was (Library › Save goes over it without asking). Not a change of its own. */
  library: unknown;
}

/** Steps kept; the oldest go first. */
export const MAX_STEPS = 100;
/** The same kind of change closer together than this is one step (a drag, a slider). */
export const MERGE_MS = 600;

/** A prefs store's values without its functions (compared field by field). */
function prefsOf(s: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) if (typeof v !== "function") out[k] = v;
  return out;
}

export function snapNow(): PlanSnap {
  const a = useApp.getState();
  const g = useGeo.getState();
  const sv = useSurvey.getState();
  const l = useLanding.getState();
  const d = useDelivery.getState();
  return {
    mission: a.mission,
    zones: g.zones,
    ret: g.ret,
    rally: g.rally,
    survey: sv.shape,
    surveyBlock: sv.block,
    landing: l.pattern,
    landingBlock: l.block,
    delivery: d.delivery,
    deliveryBlock: d.block,
    surveyPrefs: prefsOf(useSurveyPrefs.getState()),
    landingPrefs: prefsOf(useLandingPrefs.getState()),
    deliveryPrefs: prefsOf(useDeliveryPrefs.getState()),
    library: useLibrary.getState().current,
  };
}

function samePrefs(a: Record<string, unknown>, b: Record<string, unknown>) {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

export function sameSnap(a: PlanSnap, b: PlanSnap): boolean {
  return (
    a.mission === b.mission &&
    a.zones === b.zones &&
    a.ret === b.ret &&
    a.rally === b.rally &&
    a.survey === b.survey &&
    a.surveyBlock === b.surveyBlock &&
    a.landing === b.landing &&
    a.landingBlock === b.landingBlock &&
    a.delivery === b.delivery &&
    a.deliveryBlock === b.deliveryBlock &&
    samePrefs(a.surveyPrefs, b.surveyPrefs) &&
    samePrefs(a.landingPrefs, b.landingPrefs) &&
    samePrefs(a.deliveryPrefs, b.deliveryPrefs)
  );
}

/** A mission item as the vehicle gets it (without its sequence number, which renumbering changes). */
const itemKey = (it: MissionItem) => `${it.command},${it.frame},${it.param1},${it.param2},${it.param3},${it.param4},${it.x},${it.y},${it.z},${it.autocontinue}`;

/**
 * Which entries of two same-length lists differ, or null when the length
 * changed or an entry changed shape (`shape` differs: a corner added to a
 * zone), which always starts a new step.
 */
function changedAt<T>(a: T[], b: T[], key: (v: T) => string, shape: (v: T) => string = () => ""): string | null {
  if (a === b) return "";
  if (a.length !== b.length) return null;
  const out: number[] = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i] || key(a[i]) === key(b[i])) continue;
    if (shape(a[i]) !== shape(b[i])) return null;
    out.push(i);
  }
  return out.join(",");
}

const zoneShape = (z: FenceZone) => `${z.kind},${z.inclusion},${z.points.length}`;

/** What changed in a survey shape: which corners moved, or null for a corner added or removed / another kind. */
function surveyChange(a: unknown, b: unknown): string | null {
  const x = a as { kind?: string; pts?: LatLon[]; center?: LatLon; radius?: number } | null;
  const y = b as typeof x;
  if (!x || !y || x.kind !== y.kind || !Array.isArray(x.pts) || !Array.isArray(y.pts)) return null;
  const pts = changedAt(x.pts, y.pts, (p) => `${p.lat},${p.lon}`);
  if (pts === null) return null;
  const parts = [`p${pts}`];
  if (x.center?.lat !== y.center?.lat || x.center?.lon !== y.center?.lon) parts.push("c");
  if (x.radius !== y.radius) parts.push("r");
  return parts.join("/");
}

/**
 * What kind of change `next` is from `prev`, for telling a continuing edit
 * (the same marker dragged on, the same corner moved) from a new one. Null
 * for changes that always start a step: something added or removed, a
 * survey inserted, a tool opened or closed.
 */
export function changeKind(prev: PlanSnap, next: PlanSnap): string | null {
  const parts: string[] = [];
  const m = changedAt(prev.mission, next.mission, itemKey);
  const z = changedAt(prev.zones, next.zones, (v) => JSON.stringify(v), zoneShape);
  const r = changedAt(prev.rally, next.rally, (v) => JSON.stringify(v));
  if (m === null || z === null || r === null) return null;
  if (m) parts.push(`m${m}`);
  if (z) parts.push(`z${z}`);
  if (r) parts.push(`r${r}`);
  if (prev.ret !== next.ret) parts.push("ret");
  if (prev.survey !== next.survey) {
    const sv = surveyChange(prev.survey, next.survey);
    if (sv === null) return null;
    parts.push(`s${sv}`);
  }
  for (const [k, a, b] of [
    ["l", prev.landing, next.landing],
    ["d", prev.delivery, next.delivery],
  ] as const) {
    if (a === b) continue;
    if (a === null || b === null) return null;
    parts.push(k);
  }
  if (prev.surveyBlock !== next.surveyBlock || prev.landingBlock !== next.landingBlock || prev.deliveryBlock !== next.deliveryBlock) return null;
  for (const [k, a, b] of [
    ["sp", prev.surveyPrefs, next.surveyPrefs],
    ["lp", prev.landingPrefs, next.landingPrefs],
    ["dp", prev.deliveryPrefs, next.deliveryPrefs],
  ] as const) {
    const keys = Object.keys(b).filter((x) => a[x] !== b[x]);
    if (keys.length) parts.push(`${k}:${keys.join(",")}`);
  }
  return parts.join(";");
}

/**
 * The undo/redo stacks as plain logic (tested on its own). `record` is called
 * with every new state; `undo`/`redo` return the state to put back.
 */
export class History {
  past: PlanSnap[] = [];
  future: PlanSnap[] = [];
  cur: PlanSnap;
  private last = -Infinity;
  private lastKind: string | null = null;
  constructor(start: PlanSnap) {
    this.cur = start;
  }
  /** A new state. The same kind of change within MERGE_MS of the last one (a drag, a slider) joins that step. */
  record(next: PlanSnap, now: number) {
    if (sameSnap(next, this.cur)) return false;
    const kind = changeKind(this.cur, next);
    const joins = kind !== null && kind === this.lastKind && now - this.last <= MERGE_MS && this.past.length > 0;
    if (!joins) {
      this.past.push(this.cur);
      if (this.past.length > MAX_STEPS) this.past.shift();
    }
    this.future = [];
    this.cur = next;
    this.last = now;
    this.lastKind = kind;
    return true;
  }
  /** Fold the state now into the last step (a follow-up of the same edit). */
  amend(next: PlanSnap) {
    if (sameSnap(next, this.cur)) return;
    if (!this.past.length) this.past.push(this.cur);
    this.future = [];
    this.cur = next;
    this.cut();
  }
  /** The next change starts a new step. */
  undoBarrier() {
    this.cut();
  }
  private cut() {
    this.last = -Infinity;
    this.lastKind = null;
  }
  undo(): PlanSnap | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(this.cur);
    this.cur = prev;
    this.cut();
    return prev;
  }
  redo(): PlanSnap | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(this.cur);
    this.cur = next;
    this.cut();
    return next;
  }
}

/** What the toolbar buttons show. */
export const usePlanHistory = create<{ canUndo: boolean; canRedo: boolean }>(() => ({ canUndo: false, canRedo: false }));

let hist: History | null = null;
let applying = false;

function publish() {
  usePlanHistory.setState({ canUndo: !!hist?.past.length, canRedo: !!hist?.future.length });
}

let pending = false;

/** Record what changed. Changes made together in one go (a survey's rows and its block) are one step. */
function onChange() {
  if (!hist || applying || pending) return;
  pending = true;
  queueMicrotask(flushPending);
}

function flushPending() {
  if (!pending) return;
  pending = false;
  if (hist?.record(snapNow(), Date.now())) publish();
}

/** Run several store changes as one undo step. */
export function asOneStep(fn: () => void) {
  flushPending();
  const was = applying;
  applying = true;
  try {
    fn();
  } finally {
    applying = was;
  }
  if (!hist || applying) return;
  // Recorded on its own, never merged with the edit before.
  hist.undoBarrier();
  if (hist.record(snapNow(), Date.now())) publish();
  hist.undoBarrier();
}

/** Run a follow-up of the last edit (a vehicle's defaults after picking it): undo takes both back together. */
export function asPartOfLastStep(fn: () => void) {
  flushPending();
  const was = applying;
  applying = true;
  try {
    fn();
  } finally {
    applying = was;
  }
  if (!hist || applying) return;
  hist.amend(snapNow());
  publish();
}

/** Change the plan without a step to undo, and leave Undo and Redo as they are (home follows the vehicle's). */
export function outsideUndo(fn: () => void) {
  flushPending();
  const was = applying;
  applying = true;
  try {
    fn();
  } finally {
    applying = was;
  }
  // Part of a larger change: that one records the state it ends in.
  if (hist && !applying) hist.cur = snapNow();
}

/** The survey vehicle an undo or redo put back, until the survey panel has seen it. */
let replayedPlanFor: unknown = undefined;
/** True (once) when this vehicle choice came from undo/redo: its defaults must not be applied over the restored settings. */
export function takeReplayedPlanFor(planFor: string): boolean {
  const hit = replayedPlanFor === planFor;
  replayedPlanFor = undefined;
  return hit;
}

/** Put a state back: everything that differs from now is marked as not on the vehicle. */
function applySnap(p: PlanSnap) {
  const a = useApp.getState();
  const g = useGeo.getState();
  applying = true;
  try {
    // A plan from before the library mission was opened or saved is not that mission.
    if (p.library !== useLibrary.getState().current) leaveLibraryMission();
    if (a.mission !== p.mission) {
      const sel = a.selectedWp;
      a.set({ mission: p.mission, missionDirty: true, selectedWp: sel !== null && sel < p.mission.length ? sel : null });
    }
    const fence = g.zones !== p.zones || g.ret !== p.ret;
    const rally = g.rally !== p.rally;
    if (fence || rally) {
      // A picked zone or point that is gone is let go.
      const sel = g.sel && (g.sel.kind === "zone" ? g.sel.i < p.zones.length : g.sel.i < p.rally.length) ? g.sel : null;
      g.set({ zones: p.zones, ret: p.ret, rally: p.rally, sel, ...(fence ? { fenceDirty: true } : {}), ...(rally ? { rallyDirty: true } : {}) });
    }
    useSurvey.getState().set({ shape: p.survey as never, block: p.surveyBlock as never });
    useLanding.getState().set({ pattern: p.landing as never, block: p.landingBlock as never });
    useDelivery.getState().set({ delivery: p.delivery as never, block: p.deliveryBlock as never });
    const sp = useSurveyPrefs.getState();
    if (sp.planFor !== p.surveyPrefs.planFor) replayedPlanFor = p.surveyPrefs.planFor;
    if (!samePrefs(prefsOf(sp), p.surveyPrefs)) sp.set(p.surveyPrefs as never);
    if (!samePrefs(prefsOf(useLandingPrefs.getState()), p.landingPrefs)) useLandingPrefs.getState().set(p.landingPrefs as never);
    if (!samePrefs(prefsOf(useDeliveryPrefs.getState()), p.deliveryPrefs)) useDeliveryPrefs.getState().set(p.deliveryPrefs as never);
  } finally {
    applying = false;
  }
  // The stores may have tidied what was put back (renumbering): that is the state now.
  if (hist) hist.cur = snapNow();
}

export function undoPlan(): boolean {
  flushPending();
  const p = hist?.undo();
  if (!p) return false;
  applySnap(p);
  publish();
  return true;
}

export function redoPlan(): boolean {
  flushPending();
  const p = hist?.redo();
  if (!p) return false;
  applySnap(p);
  publish();
  return true;
}

// ------------------------------------------------------------- autosave

export const AUTOSAVE_KEY = "mavcraft.planAutosave";
const AUTOSAVE_MS = 1000;

/** A plan kept in case the app closes before it is written. */
export interface SavedPlan {
  v: 1;
  /** When it was saved, ms since epoch. */
  at: number;
  mission: MissionItem[];
  zones: FenceZone[];
  ret: LatLon | null;
  rally: RallyPoint[];
  missionDirty: boolean;
  fenceDirty: boolean;
  rallyDirty: boolean;
}

/** The unsaved plan to keep now, or null when nothing has unsaved edits. */
export function planToKeep(now: number): SavedPlan | null {
  const a = useApp.getState();
  const g = useGeo.getState();
  const missionDirty = a.missionDirty && a.mission.length > 1;
  // An emptied fence or rally layer is an edit too: writing it clears the vehicle's.
  const fenceDirty = g.fenceDirty;
  const rallyDirty = g.rallyDirty;
  if (!missionDirty && !fenceDirty && !rallyDirty) return null;
  return {
    v: 1,
    at: now,
    mission: missionDirty ? a.mission : [],
    zones: fenceDirty ? g.zones : [],
    ret: fenceDirty ? g.ret : null,
    rally: rallyDirty ? g.rally : [],
    missionDirty,
    fenceDirty,
    rallyDirty,
  };
}

/** A saved plan read back; null if missing, empty or not one of ours. */
export function parseSaved(raw: string | null): SavedPlan | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<SavedPlan>;
    if (p?.v !== 1 || typeof p.at !== "number" || !Array.isArray(p.mission) || !Array.isArray(p.zones) || !Array.isArray(p.rally)) return null;
    const out: SavedPlan = {
      v: 1,
      at: p.at,
      mission: p.mission,
      zones: p.zones,
      ret: p.ret && typeof p.ret === "object" ? p.ret : null,
      rally: p.rally,
      missionDirty: !!p.missionDirty && p.mission.length > 1,
      fenceDirty: !!p.fenceDirty,
      rallyDirty: !!p.rallyDirty,
    };
    return out.missionDirty || out.fenceDirty || out.rallyDirty ? out : null;
  } catch {
    return null;
  }
}

/** The plan found from last time, until it is restored or discarded. */
export const usePlanRecovery = create<{ saved: SavedPlan | null }>(() => ({ saved: null }));

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let unsubs: (() => void)[] = [];
/** True once this session has had edits of its own: from then on its autosave replaces last time's. */
let ownEdits = false;

function writeAutosave() {
  saveTimer = null;
  const keep = planToKeep(Date.now());
  if (!keep && !ownEdits) return; // Leave last session's plan there until it is restored or discarded.
  try {
    if (keep) {
      ownEdits = true;
      globalThis.localStorage?.setItem(AUTOSAVE_KEY, JSON.stringify(keep));
    } else globalThis.localStorage?.removeItem(AUTOSAVE_KEY);
  } catch {
    /* storage full or unavailable: nothing to keep */
  }
}

function scheduleAutosave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(writeAutosave, AUTOSAVE_MS);
}

/** Put last session's plan back (one undo step) and forget it. */
export function restoreSaved() {
  const s = usePlanRecovery.getState().saved;
  if (!s) return;
  usePlanRecovery.setState({ saved: null });
  asOneStep(() => {
    const a = useApp.getState();
    const g = useGeo.getState();
    if (s.missionDirty) leaveLibraryMission();
    if (s.missionDirty) a.set({ mission: s.mission, missionDirty: true, selectedWp: null });
    if (s.fenceDirty || s.rallyDirty)
      g.set({
        ...(s.fenceDirty ? { zones: s.zones, ret: s.ret, fenceDirty: true } : {}),
        ...(s.rallyDirty ? { rally: s.rally, rallyDirty: true } : {}),
        sel: null,
      });
  });
  ownEdits = true;
  writeAutosave();
}

/** Drop last session's plan. */
export function discardSaved() {
  usePlanRecovery.setState({ saved: null });
  if (!ownEdits) {
    try {
      globalThis.localStorage?.removeItem(AUTOSAVE_KEY);
    } catch {
      /* ignore */
    }
  }
}

/** Main window only: start history and autosave, and pick up last session's plan. */
export function startPlanHistory() {
  if (hist) return;
  hist = new History(snapNow());
  let saved: SavedPlan | null = null;
  try {
    saved = parseSaved(globalThis.localStorage?.getItem(AUTOSAVE_KEY));
  } catch {
    saved = null;
  }
  usePlanRecovery.setState({ saved });
  // Say so once, unless Plan (which shows the card) is already open.
  if (saved)
    setTimeout(() => {
      if (usePlanRecovery.getState().saved && useApp.getState().view !== "plan") useApp.getState().toast("info", i18n.t("planHistory.startToast"));
    }, 1500);
  unsubs = [
    useApp.subscribe((s, p) => {
      if (s.mission !== p.mission) onChange();
      if (s.mission !== p.mission || s.missionDirty !== p.missionDirty) scheduleAutosave();
    }),
    useGeo.subscribe((s, p) => {
      if (s.zones !== p.zones || s.ret !== p.ret || s.rally !== p.rally) onChange();
      if (s.zones !== p.zones || s.ret !== p.ret || s.rally !== p.rally || s.fenceDirty !== p.fenceDirty || s.rallyDirty !== p.rallyDirty) scheduleAutosave();
    }),
    useSurvey.subscribe((s, p) => {
      if (s.shape !== p.shape || s.block !== p.block) onChange();
    }),
    useLanding.subscribe((s, p) => {
      if (s.pattern !== p.pattern || s.block !== p.block) onChange();
    }),
    useDelivery.subscribe((s, p) => {
      if (s.delivery !== p.delivery || s.block !== p.block) onChange();
    }),
    useSurveyPrefs.subscribe(onChange),
    // Opened from or saved to the library: that goes with the plan as it is now.
    useLibrary.subscribe((s, p) => {
      if (s.current === p.current || applying || !hist) return;
      flushPending();
      hist.cur = { ...hist.cur, library: s.current };
    }),
    useLandingPrefs.subscribe(onChange),
    useDeliveryPrefs.subscribe(onChange),
  ];
  // Closing the window: keep the last edits even if the timer hadn't run.
  globalThis.addEventListener?.("beforeunload", flushAutosave);
}

function flushAutosave() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  writeAutosave();
}

/** Tests: forget everything. */
export function resetPlanHistoryForTests() {
  for (const u of unsubs) u();
  unsubs = [];
  globalThis.removeEventListener?.("beforeunload", flushAutosave);
  hist = null;
  pending = false;
  replayedPlanFor = undefined;
  ownEdits = false;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  usePlanHistory.setState({ canUndo: false, canRedo: false });
  usePlanRecovery.setState({ saved: null });
}
