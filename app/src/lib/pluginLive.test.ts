import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {}, convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { MissionItem } from "./core";
import { cleanFindings, cleanPreflight, findingsFor, keepOnly, liveShapes, liveVersion, setFindings, setLiveLayer, setPreflight, usePluginLive } from "./pluginLive";
import { currentFindings, mapLimit, planEvent, planInputs, planKey, thin } from "./pluginPlan";
import { computeChecklist, pluginRows } from "./preflight";
import { useApp } from "./store";
import { useSurveyPrefs } from "./surveyState";

const item = (command: number, p: Partial<MissionItem> = {}): MissionItem => ({ seq: 0, frame: 3, command, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 0, ...p });
const plan = [item(16, { frame: 0, x: 59.9, y: 10.7, z: 100 }), item(22, { x: 59.9, y: 10.7, z: 30 }), item(16, { x: 59.91, y: 10.71, z: 30 }), item(20)];

beforeEach(() => {
  usePluginLive.setState({ layers: {}, findings: {}, preflight: {}, planKey: "" });
  useApp.setState({ mission: plan } as never);
});

describe("plugin live data", () => {
  it("keeps each live layer's shapes with a version that changes", () => {
    setLiveLayer("p.x/notams", []);
    const v = liveVersion("p.x/notams");
    setLiveLayer("p.x/notams", [{ kind: "poly", points: [[1, 1], [1, 2], [2, 2]], name: "R1" } as never]);
    expect(liveShapes("p.x/notams")).toHaveLength(1);
    expect(liveVersion("p.x/notams")).toBeGreaterThan(v);
    expect(liveShapes("other/x")).toEqual([]);
  });

  it("checks findings: known levels, one line, a real position, at most 50", () => {
    const f = cleanFindings([
      { level: "block", text: "  R-102\n active ", at: { lat: 59.9, lon: 10.7 } },
      { level: "fatal", text: "nope" },
      { level: "info", text: "" },
      { level: "caution", text: "x".repeat(500), detail: "d", at: { lat: 91, lon: 0 } },
      "junk",
    ]);
    expect(f).toEqual([
      { level: "block", text: "R-102 active", at: { lat: 59.9, lon: 10.7 } },
      { level: "caution", text: "x".repeat(200), detail: "d", at: null },
    ]);
    expect(cleanFindings(Array.from({ length: 80 }, () => ({ level: "info", text: "a" })))).toHaveLength(50);
    expect(cleanFindings("x")).toEqual([]);
  });

  it("checks a preflight item and clears it with null", () => {
    expect(cleanPreflight({ level: "bad", value: "1 on the route", detail: "ICAO" }, 5)).toEqual({ level: "bad", value: "1 on the route", detail: "ICAO", at: 5 });
    expect(cleanPreflight({ level: "red", value: "x" })).toBeNull();
    expect(cleanPreflight(null)).toBeNull();
  });

  it("drops everything of a plugin that stops", () => {
    setLiveLayer("a.b/l", []);
    setLiveLayer("c.d/l", []);
    setFindings("a.b", "k", []);
    setPreflight("a.b", { level: "ok", value: "", at: 0 });
    setPreflight("c.d", { level: "ok", value: "", at: 0 });
    keepOnly(new Set(["c.d"]));
    const s = usePluginLive.getState();
    expect(Object.keys(s.layers)).toEqual(["c.d/l"]);
    expect(s.findings).toEqual({});
    expect(Object.keys(s.preflight)).toEqual(["c.d"]);
  });

  it("lists findings worst first, only for the plan they were made for", () => {
    setFindings("a.b", "k1", [{ level: "info", text: "i" }, { level: "block", text: "b" }]);
    setFindings("c.d", "k0", [{ level: "caution", text: "old" }]);
    expect(findingsFor("k1").map((f) => [f.plugin, f.text])).toEqual([["a.b", "b"], ["a.b", "i"]]);
  });
});

describe("the plan as plugins get it", () => {
  it("has a key that follows the rows", () => {
    const k = planKey(plan);
    expect(planKey([...plan])).toBe(k);
    expect(planKey([plan[0], { ...plan[1], z: 40 }, plan[2], plan[3]])).not.toBe(k);
  });

  it("thins long paths, keeping both ends", () => {
    const a = Array.from({ length: 1000 }, (_, i) => i);
    const t = thin(a, 10);
    expect(t).toHaveLength(10);
    expect([t[0], t[9]]).toEqual([0, 999]);
    expect(thin([1, 2])).toEqual([1, 2]);
  });

  it("times the route for the vehicle picked to plan for while none is connected", async () => {
    const top = async () => Math.max(...(await planEvent(plan, 0, async () => 80))!.path.map((p) => p.amsl ?? 0));
    const copter = planInputs();
    expect(await top()).toBeCloseTo(130, 0);
    try {
      useSurveyPrefs.getState().set({ planFor: "ap-plane" });
      expect(planInputs()).not.toBe(copter);
      // It comes home at ArduPlane's RTL_ALTITUDE, 100 m over home.
      expect(await top()).toBeCloseTo(200, 0);
    } finally {
      useSurveyPrefs.getState().set({ planFor: "ap-copter" });
    }
  });

  it("sends rows with a position and the route over the ground", async () => {
    const ev = await planEvent(plan, 1234, async () => 80);
    expect(ev).not.toBeNull();
    expect(ev!.key).toBe(planKey(plan));
    expect(ev!.start).toBe(1234);
    expect(ev!.items.map((i) => i.command)).toEqual([16, 16]); // take-off flies from where the drone is
    expect(ev!.path.length).toBeGreaterThan(1);
    const top = Math.max(...ev!.path.map((p) => p.amsl ?? 0));
    expect(top).toBeCloseTo(130, 0);
    // Height over the ground under each point: 100 m home + 30 m - 80 m ground.
    expect(Math.max(...ev!.path.map((p) => p.agl ?? 0))).toBeCloseTo(50, 0);
    expect(await planEvent([plan[0]], 0, async () => null)).toBeNull();
  });

  it("flies terrain-frame rows over the ground under them, and gives no heights it can't tell", async () => {
    const tf = [item(16, { seq: 0, frame: 0, x: 59.9, y: 10.7, z: 100 }), item(22, { seq: 1, x: 59.9, y: 10.7, z: 30 }), item(16, { seq: 2, frame: 10, x: 59.91, y: 10.71, z: 30 }), item(20, { seq: 3 })];
    const ground = async (lat: number) => (lat > 59.905 ? 180 : 100);
    const ev = await planEvent(tf, 0, ground);
    // 30 m over ground 80 m above home's: 210 m above sea level, 30 m over the ground there.
    expect(Math.max(...ev!.path.map((p) => p.amsl ?? 0))).toBeCloseTo(210, 0);
    const atWp = ev!.path.find((p) => p.lat > 59.909)!;
    expect(atWp.agl).toBeCloseTo(30, 0);
    const blind = await planEvent(tf, 0, async (lat) => (lat > 59.905 ? null : 100));
    expect(blind!.path.every((p) => p.amsl === null && p.agl === null)).toBe(true);
  });

  it("looks up at most a few places at a time", async () => {
    let now = 0;
    let most = 0;
    const out = await mapLimit(Array.from({ length: 40 }, (_, i) => i), 6, async (i) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 1));
      now--;
      return i * 2;
    });
    expect(most).toBe(6);
    expect(out[39]).toBe(78);
  });

  it("shows findings only while the plan is the one they were made for", () => {
    const k = planKey(plan);
    usePluginLive.setState({ planKey: k });
    setFindings("a.b", k, [{ level: "block", text: "b" }]);
    expect(currentFindings(plan)).toHaveLength(1);
    expect(currentFindings([plan[0], plan[1]])).toEqual([]);
  });
});

describe("plugin preflight items", () => {
  it("join the automatic items, and a bad one is not passed", () => {
    const rows = pluginRows({ "a.b": { level: "bad", value: "1 on the route", at: 0 }, "x.y": { level: "ok", value: "", at: 0 } }, new Set(["a.b"]));
    expect(rows.map((r) => r.id)).toEqual(["a.b"]);
    const c = computeChecklist("copter", [], null, {}, { params: {}, linkAgeOk: true, plugins: rows });
    expect(c.total).toBe(1);
    expect(c.rows[0]).toMatchObject({ plugin: "a.b", passed: false, result: { level: "bad", value: "1 on the route" } });
    expect(c.complete).toBe(false);
  });
});
