import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MissionItem } from "./core";
import { useApp } from "./store";
import { useGeo } from "./geofence";
import { useLibrary } from "./missionLibrary";
import { useSurvey, useSurveyPrefs } from "./surveyState";
import { AUTOSAVE_KEY, History, asPartOfLastStep, changeKind, takeReplayedPlanFor, MERGE_MS, discardSaved, parseSaved, planToKeep, redoPlan, resetPlanHistoryForTests, restoreSaved, snapNow, startPlanHistory, undoPlan, usePlanHistory, usePlanRecovery } from "./planHistory";
import { historyKey, keepsOwnUndo } from "../components/plan/PlanHistory";

const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

const wp = (seq: number, x = 60 + seq / 1000): MissionItem => ({ seq, frame: 3, command: 16, current: false, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x, y: 10, z: 30 });

function reset() {
  resetPlanHistoryForTests();
  localStorage.clear();
  useApp.getState().set({ mission: [], missionDirty: false, selectedWp: null, view: "fly" });
  useGeo.getState().set({ zones: [], ret: null, rally: [], fenceDirty: false, rallyDirty: false, sel: null, layer: "mission" });
  useSurvey.getState().set({ shape: null, block: null });
  useLibrary.getState().set({ current: null });
}

describe("History", () => {
  it("undoes and redoes, and a new edit drops the redo steps", () => {
    const base = snapNow();
    const h = new History(base);
    const a = { ...base, mission: [wp(0)] };
    const b = { ...base, mission: [wp(0), wp(1)] };
    h.record(a, 1000);
    h.record(b, 5000);
    expect(h.undo()).toBe(a);
    expect(h.undo()).toBe(base);
    expect(h.undo()).toBeNull();
    expect(h.redo()).toBe(a);
    h.record({ ...base, rally: [{ lat: 1, lon: 2, alt: 3 }] }, 9000);
    expect(h.redo()).toBeNull();
  });

  it("merges a drag of one point into one step", () => {
    const base = { ...snapNow(), mission: [wp(0), wp(1)] };
    const h = new History(base);
    for (let i = 0; i < 10; i++) h.record({ ...base, mission: [wp(0), wp(1, 61 + i)] }, 1000 + i * (MERGE_MS / 3));
    expect(h.past.length).toBe(1);
    expect(h.undo()).toBe(base);
  });

  it("keeps quick but different edits apart (clicking waypoints in fast)", () => {
    const base = snapNow();
    const h = new History(base);
    h.record({ ...base, mission: [wp(0), wp(1)] }, 1000);
    h.record({ ...base, mission: [wp(0), wp(1), wp(2)] }, 1100);
    h.record({ ...base, mission: [wp(0), wp(1), wp(2, 70)] }, 1200);
    h.record({ ...base, mission: [wp(0), wp(1, 70), wp(2, 70)] }, 1300);
    expect(h.past.length).toBe(4);
  });

  it("ignores a state that is the same", () => {
    const base = snapNow();
    const h = new History(base);
    expect(h.record({ ...base, surveyPrefs: { ...base.surveyPrefs } }, 1000)).toBe(false);
    expect(h.past.length).toBe(0);
  });
});

describe("changeKind", () => {
  it("a corner added to a fence zone or survey always starts a step", () => {
    const base = snapNow();
    const zone = (n: number) => ({ kind: "polygon" as const, inclusion: true, radius: 0, points: Array.from({ length: n }, (_, i) => ({ lat: i, lon: i })) });
    expect(changeKind({ ...base, zones: [zone(3)] }, { ...base, zones: [zone(4)] })).toBeNull();
    const moved = zone(3);
    moved.points[1] = { lat: 9, lon: 9 };
    expect(changeKind({ ...base, zones: [zone(3)] }, { ...base, zones: [moved] })).toBe("z0");
    const sv = (pts: { lat: number; lon: number }[]) => ({ kind: "grid", pts, center: { lat: 0, lon: 0 }, radius: 0 });
    const p3 = [{ lat: 0, lon: 0 }, { lat: 1, lon: 1 }, { lat: 2, lon: 2 }];
    expect(changeKind({ ...base, survey: sv(p3) }, { ...base, survey: sv([...p3, { lat: 3, lon: 3 }]) })).toBeNull();
    const a = changeKind({ ...base, survey: sv(p3) }, { ...base, survey: sv([p3[0], { lat: 5, lon: 5 }, p3[2]]) });
    const b = changeKind({ ...base, survey: sv(p3) }, { ...base, survey: sv([{ lat: 5, lon: 5 }, p3[1], p3[2]]) });
    expect(a).not.toBeNull();
    expect(a).not.toBe(b);
  });
});

describe("plan history in the stores", () => {
  beforeEach(() => {
    reset();
    vi.useFakeTimers();
    startPlanHistory();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("undoes mission, fence and rally edits in order", async () => {
    useApp.getState().set({ mission: [wp(0), wp(1)], missionDirty: true });
    await Promise.resolve();
    useGeo.getState().set({ zones: [{ kind: "circle", inclusion: true, points: [{ lat: 1, lon: 2 }], radius: 50 }], fenceDirty: true });
    await Promise.resolve();
    useGeo.getState().set({ rally: [{ lat: 1, lon: 2, alt: 30 }], rallyDirty: true });
    await Promise.resolve();
    expect(usePlanHistory.getState().canUndo).toBe(true);

    expect(undoPlan()).toBe(true);
    expect(useGeo.getState().rally).toEqual([]);
    expect(useGeo.getState().zones.length).toBe(1);
    expect(undoPlan()).toBe(true);
    expect(useGeo.getState().zones).toEqual([]);
    expect(useApp.getState().mission.length).toBe(2);
    expect(undoPlan()).toBe(true);
    expect(useApp.getState().mission).toEqual([]);
    expect(usePlanHistory.getState().canUndo).toBe(false);

    expect(redoPlan()).toBe(true);
    expect(useApp.getState().mission.length).toBe(2);
    expect(useApp.getState().missionDirty).toBe(true);
    expect(usePlanHistory.getState().canRedo).toBe(true);
  });

  it("a survey insert (rows + its block) is one step", async () => {
    useApp.getState().set({ mission: [wp(0)], missionDirty: true });
    await Promise.resolve();
    vi.advanceTimersByTime(MERGE_MS + 10);
    useApp.getState().set({ mission: [wp(0), wp(1), wp(2)], missionDirty: true });
    useSurvey.getState().set({ block: { start: 1, rows: "[]" } });
    await Promise.resolve();
    undoPlan();
    expect(useApp.getState().mission.length).toBe(1);
    expect(useSurvey.getState().block).toBeNull();
  });

  it("a vehicle pick and its defaults are one step; undo doesn't reapply defaults", async () => {
    const sp = useSurveyPrefs.getState();
    sp.set({ planFor: "ap-copter", speed: 7 });
    await Promise.resolve();
    vi.advanceTimersByTime(MERGE_MS + 10);
    useSurveyPrefs.getState().set({ planFor: "ap-plane" });
    asPartOfLastStep(() => useSurveyPrefs.getState().set({ speed: 18 }));
    undoPlan();
    expect(useSurveyPrefs.getState().planFor).toBe("ap-copter");
    expect(useSurveyPrefs.getState().speed).toBe(7);
    expect(takeReplayedPlanFor("ap-copter")).toBe(true);
    expect(takeReplayedPlanFor("ap-copter")).toBe(false);
    expect(usePlanHistory.getState().canRedo).toBe(true);
  });

  it("undo past opening a library mission forgets it; undoing an edit of it doesn't", async () => {
    const current = () => useLibrary.getState().current?.name ?? null;
    useApp.getState().set({ mission: [wp(0), wp(1)] });
    await Promise.resolve();
    useApp.getState().set({ mission: [wp(0), wp(5), wp(6)] });
    useLibrary.getState().set({ current: { path: "p", name: "Farm", site: "" } });
    await Promise.resolve();
    useApp.getState().set({ mission: [wp(0), wp(5)] });
    await Promise.resolve();
    undoPlan();
    expect(useApp.getState().mission.length).toBe(3);
    expect(current()).toBe("Farm");
    undoPlan();
    expect(useApp.getState().mission[1].seq).toBe(1);
    expect(current()).toBeNull();
    // Not guessed on the way back either: Save asks.
    redoPlan();
    expect(current()).toBeNull();
  });

  it("undoes a survey shape edit", () => {
    const shape = { kind: "grid", pts: [], center: { lat: 1, lon: 2 } } as never;
    useSurvey.getState().set({ shape });
    undoPlan();
    expect(useSurvey.getState().shape).toBeNull();
    redoPlan();
    expect(useSurvey.getState().shape).toBe(shape);
  });

  it("autosaves unsaved edits and removes them once written", () => {
    useApp.getState().set({ mission: [wp(0), wp(1)], missionDirty: true });
    vi.advanceTimersByTime(1100);
    const saved = parseSaved(localStorage.getItem(AUTOSAVE_KEY));
    expect(saved?.mission.length).toBe(2);
    useApp.getState().set({ missionDirty: false });
    vi.advanceTimersByTime(1100);
    expect(localStorage.getItem(AUTOSAVE_KEY)).toBeNull();
  });
});

describe("recovery", () => {
  beforeEach(() => {
    reset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const lastTime = () =>
    localStorage.setItem(
      AUTOSAVE_KEY,
      JSON.stringify({ v: 1, at: 1, mission: [wp(0), wp(1), wp(2)], zones: [], ret: null, rally: [{ lat: 1, lon: 2, alt: 3 }], missionDirty: true, fenceDirty: false, rallyDirty: true }),
    );

  it("offers last session's plan, restores it as one undo step", () => {
    lastTime();
    startPlanHistory();
    expect(usePlanRecovery.getState().saved?.mission.length).toBe(3);
    // Starting up with a clean plan leaves it there.
    useApp.getState().set({ missionDirty: false });
    vi.advanceTimersByTime(1100);
    expect(localStorage.getItem(AUTOSAVE_KEY)).not.toBeNull();
    restoreSaved();
    expect(useApp.getState().mission.length).toBe(3);
    expect(useGeo.getState().rally.length).toBe(1);
    expect(usePlanRecovery.getState().saved).toBeNull();
    undoPlan();
    expect(useApp.getState().mission).toEqual([]);
  });

  it("discard forgets it", () => {
    lastTime();
    startPlanHistory();
    discardSaved();
    expect(usePlanRecovery.getState().saved).toBeNull();
    expect(localStorage.getItem(AUTOSAVE_KEY)).toBeNull();
  });

  it("keeps an emptied fence (writing it clears the vehicle's)", () => {
    useGeo.getState().set({ zones: [], fenceDirty: true });
    expect(planToKeep(1)?.fenceDirty).toBe(true);
    expect(parseSaved(JSON.stringify(planToKeep(1)))?.fenceDirty).toBe(true);
  });

  it("keeps nothing for a plan without edits or with only home", () => {
    useApp.getState().set({ mission: [wp(0)], missionDirty: true });
    expect(planToKeep(1)).toBeNull();
    expect(parseSaved("{bad")).toBeNull();
    expect(parseSaved(JSON.stringify({ v: 1, at: 1, mission: [wp(0)], zones: [], rally: [], missionDirty: true }))).toBeNull();
  });
});

describe("historyKey", () => {
  const k = (key: string, o: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => historyKey({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o });
  it("reads Ctrl/Cmd Z and Y", () => {
    expect(k("z", { ctrlKey: true })).toBe("undo");
    expect(k("Z", { metaKey: true, shiftKey: true })).toBe("redo");
    expect(k("y", { ctrlKey: true })).toBe("redo");
    expect(k("z")).toBeNull();
    expect(k("z", { ctrlKey: true, altKey: true })).toBeNull();
  });
});

describe("keepsOwnUndo", () => {
  // Just enough of an element for closest(): a tag, an input type and a parent.
  type Fake = { tag: string; type?: string; editable?: string; parent?: Fake };
  const el = (f: Fake): Element =>
    ({
      type: f.type ?? "text",
      closest(sel: string) {
        for (let n: Fake | undefined = f; n; n = n.parent) {
          if (sel.includes(n.tag)) return el(n);
          if (n.editable !== undefined && sel.includes(`[contenteditable='${n.editable}']`)) return el(n);
        }
        return null;
      },
    }) as unknown as Element;
  it("leaves the keys to fields that edit text", () => {
    expect(keepsOwnUndo(el({ tag: "input" }))).toBe(true);
    expect(keepsOwnUndo(el({ tag: "input", type: "number" }))).toBe(true);
    expect(keepsOwnUndo(el({ tag: "textarea" }))).toBe(true);
    expect(keepsOwnUndo(el({ tag: "span", parent: { tag: "div", editable: "true" } }))).toBe(true);
  });
  it("undoes the plan after a select, checkbox or slider was changed", () => {
    expect(keepsOwnUndo(el({ tag: "select" }))).toBe(false);
    expect(keepsOwnUndo(el({ tag: "input", type: "checkbox" }))).toBe(false);
    expect(keepsOwnUndo(el({ tag: "input", type: "range" }))).toBe(false);
    expect(keepsOwnUndo(el({ tag: "button" }))).toBe(false);
    expect(keepsOwnUndo(null)).toBe(false);
  });
});
