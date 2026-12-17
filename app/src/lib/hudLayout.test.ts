import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import {
  headingTapeW,
  addValue,
  cleanLayout,
  defaultBoxes,
  hudVehicle,
  keepOn,
  layoutFor,
  layoutFromFile,
  layoutToFile,
  place,
  removeValue,
  saveLayout,
  setDraft,
  setHidden,
  snap,
  toggleHudHidden,
  withStyle,
  HUD_ELEMENTS,
  GRID_X,
  ladderAngles,
  ladderMajor,
  rollTicks, armGap, rungHits } from "./hudLayout";
import { DEFAULT_HUD, useApp } from "./store";

const empty = { els: {}, hidden: [], values: [] };

beforeEach(() => {
  setDraft(null);
  useApp.getState().setSettings({ hud: { ...DEFAULT_HUD }, hudLayouts: {} });
});

describe("vehicle types", () => {
  it("splits like the map icons", () => {
    expect(hudVehicle("copter", 2, "no")).toBe("copter");
    expect(hudVehicle("copter", 13, "no")).toBe("copter");
    expect(hudVehicle("copter", 4, "no")).toBe("heli");
    expect(hudVehicle("plane", 1, "no")).toBe("plane");
    expect(hudVehicle("plane", 1, "yes")).toBe("vtol");
    expect(hudVehicle("rover", 10, "no")).toBe("rover");
    expect(hudVehicle("boat", 11, "no")).toBe("boat");
    expect(hudVehicle("sub", 12, "no")).toBe("sub");
    expect(hudVehicle("other", 8, "no")).toBe("other");
    expect(hudVehicle(null, 0, undefined)).toBe("copter");
  });
});

describe("layouts", () => {
  it("defaults to the right-click hidden items until a type has its own", () => {
    useApp.getState().setSettings({ hud: { ...DEFAULT_HUD, hidden: ["clock"] } });
    expect(layoutFor(useApp.getState().settings, "plane").hidden).toEqual(["clock"]);
    saveLayout("plane", { els: {}, hidden: ["gps"], values: [] });
    expect(layoutFor(useApp.getState().settings, "plane").hidden).toEqual(["gps"]);
    expect(layoutFor(useApp.getState().settings, "copter").hidden).toEqual(["clock"]);
    saveLayout("plane", null);
    expect(layoutFor(useApp.getState().settings, "plane").hidden).toEqual(["clock"]);
  });

  it("right-click hiding goes to the vehicle's own layout when it has one", () => {
    toggleHudHidden("clock");
    expect(useApp.getState().settings.hud.hidden).toEqual(["clock"]);
    saveLayout("copter", { els: {}, hidden: [], values: [] });
    toggleHudHidden("gps");
    expect(useApp.getState().settings.hudLayouts?.copter?.hidden).toEqual(["gps"]);
    expect(useApp.getState().settings.hud.hidden).toEqual(["clock"]);
  });

  it("draws a draft for its vehicle type only", () => {
    const d = { els: { gps: { k: 2 } }, hidden: [], values: [] };
    setDraft({ vehicle: "plane", layout: d });
    expect(layoutFor(useApp.getState().settings, "plane")).toBe(d);
    expect(layoutFor(useApp.getState().settings, "copter").els).toEqual({});
    setDraft(null);
  });

  it("merges and clears element styles", () => {
    let l = withStyle(empty, "gps", { x: 0.5, y: 0.5, color: "#ff0000" });
    expect(l.els.gps).toEqual({ x: 0.5, y: 0.5, color: "#ff0000" });
    l = withStyle(l, "gps", { color: undefined, x: undefined, y: undefined });
    expect(l.els.gps).toBeUndefined();
  });

  it("adds, hides and removes placed values", () => {
    let l = addValue(empty, "throttle");
    l = withStyle(l, "val:throttle", { k: 2 });
    l = setHidden(l, "val:throttle", true);
    expect(addValue(l, "throttle").hidden).toEqual([]);
    l = removeValue(l, "throttle");
    expect(l).toEqual(empty);
  });
});

describe("cleaning", () => {
  it("drops unknown elements, bad values and styles of missing values", () => {
    const l = cleanLayout({
      els: {
        gps: { x: 9, y: 0.2, k: 99, color: "red", alpha: 0.5, bg: 0.3, junk: 1 },
        horizon: { x: 0.1, y: 0.1, k: 2, color: "#ABCDEF" },
        nope: { x: 0.5, y: 0.5 },
        "val:gone": { k: 2 },
        "val:throttle": { k: 1.5 },
      },
      hidden: ["clock", "clock", 3],
      values: ["throttle", "throttle", ""],
    });
    expect(l).toEqual({
      els: { gps: { x: 1.5, y: 0.2, k: 3, alpha: 0.5, bg: 0.3 }, horizon: { color: "#abcdef" }, "val:throttle": { k: 1.5 } },
      hidden: ["clock"],
      values: ["throttle"],
    });
    expect(cleanLayout(null)).toBeNull();
    expect(cleanLayout([1])).toBeNull();
  });

  it("round-trips a file", () => {
    const l = { els: { mode: { x: 0.2, y: 0.3, k: 1.5, color: "#facc15" } }, hidden: ["clock"], values: ["throttle"] };
    const back = layoutFromFile(layoutToFile("plane", l));
    expect(back).toEqual({ vehicle: "plane", layout: l });
    expect(() => layoutFromFile("{")).toThrow("notJson");
    expect(() => layoutFromFile('{"kind":"other"}')).toThrow("notLayout");
  });
});

describe("geometry", () => {
  it("has a box for every element and placed value", () => {
    const b = defaultBoxes(560, 360, { infoLines: 4, values: ["throttle"] });
    for (const id of HUD_ELEMENTS) expect(b[id], id).toBeDefined();
    expect(b["val:throttle"]).toBeDefined();
    for (const box of Object.values(b)) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w).toBeLessThanOrEqual(560.01);
      expect(box.y + box.h).toBeLessThanOrEqual(360.01);
    }
  });

  it("maps the default drawing onto the placed box", () => {
    const def = { x: 10, y: 20, w: 100, h: 40 };
    expect(place(def, undefined, 500, 400)).toEqual({ box: def, k: 1, dx: 0, dy: 0 });
    const p = place(def, { x: 0.5, y: 0.5, k: 2 }, 500, 400);
    expect(p.box).toEqual({ x: 150, y: 160, w: 200, h: 80 });
    // A corner of the default box lands on the same corner of the placed one.
    expect(def.x * p.k + p.dx).toBeCloseTo(p.box.x);
    expect((def.y + def.h) * p.k + p.dy).toBeCloseTo(p.box.y + p.box.h);
  });

  it("snaps an edge or the centre to the grid", () => {
    const step = 480 / GRID_X;
    const [fx] = snap((3 * step + 2) / 480, 0.5, 4 * step, 10, 480, 300);
    // centre was 2 px off a grid line
    expect(fx * 480).toBeCloseTo(3 * step);
    const [gx] = snap((3 * step + step / 2 - 1 + 15) / 480, 0.5, 30, 10, 480, 300);
    // left edge (centre - 15) was 1 px off half way: snaps the nearest of edges and centre
    expect(Math.min(...[gx * 480 - 15, gx * 480, gx * 480 + 15].map((v) => Math.abs(v / step - Math.round(v / step))))).toBeCloseTo(0);
  });

  it("keeps part of a box on the HUD", () => {
    const [x, y] = keepOn(5, -5, 90, 30, 300, 200);
    expect(x * 300 - 45).toBeLessThanOrEqual(300 - 30);
    expect(y * 200 + 15).toBeGreaterThanOrEqual(10);
  });
});

describe("values", () => {
  it("drops value keys the HUD cannot show", () => {
    const l = cleanLayout({ els: { "val:bogus": { k: 2 }, "val:mav:VFR_HUD.throttle": { k: 2 } }, hidden: [], values: ["bogus", "throttle", "mav:VFR_HUD.throttle"] });
    expect(l?.values).toEqual(["throttle", "mav:VFR_HUD.throttle"]);
    expect(Object.keys(l?.els ?? {})).toEqual(["val:mav:VFR_HUD.throttle"]);
  });

  it("keeps the default layout object while nothing changes", () => {
    const s = useApp.getState().settings;
    expect(layoutFor(s, "rover")).toBe(layoutFor(s, "rover"));
  });
});

describe("line, text and ladder styles", () => {
  it("keeps only non-default style keys an element can use", () => {
    const l = cleanLayout({
      els: {
        horizon: { lw: 3, outline: 0.8, fs: 1.5, fw: 700 },
        rollpitch: { lw: 1, step: 10, range: 40, arc: 60, ticks: "dense" },
        clock: { lw: 2, fs: 1.4, fw: 800 },
        speed: { fw: 650, step: 10, ticks: "lots" },
      },
    })!;
    // Horizon has no text; rollpitch's default thickness and arc are dropped.
    expect(l.els.horizon).toEqual({ lw: 3, outline: 0.8 });
    expect(l.els.rollpitch).toEqual({ step: 10, range: 40, ticks: "dense" });
    // The clock has no lines; ladder keys only on the ladder; unknown weights dropped.
    expect(l.els.clock).toEqual({ fs: 1.4, fw: 800 });
    expect(l.els.speed).toBeUndefined();
  });

  it("clamps style values", () => {
    const l = cleanLayout({ els: { aircraft: { lw: 20, outline: -1 }, rollpitch: { range: 500, arc: 5 } } })!;
    expect(l.els.aircraft).toEqual({ lw: 4, outline: 0 });
    expect(l.els.rollpitch).toEqual({ range: 45, arc: 20 });
  });

  it("draws the old roll ticks and ladder by default", () => {
    expect(rollTicks()).toEqual([-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]);
    expect(rollTicks(30, "sparse")).toEqual([-30, 0, 30]);
    expect(rollTicks(50)).toEqual([-50, -45, -30, -20, -10, 0, 10, 20, 30, 45, 50]);
    expect(rollTicks(20, "dense")).toEqual([-20, -15, -10, -5, 0, 5, 10, 15, 20]);
    const a = ladderAngles();
    expect(a).toContain(-90);
    expect(a).toContain(5);
    expect(a).not.toContain(0);
    expect(ladderAngles(2.5)).toContain(-2.5);
    expect(ladderMajor(10)).toBe(true);
    expect(ladderMajor(5)).toBe(false);
    expect(ladderMajor(15, 15)).toBe(true);
  });

  it("clears every style key with Back to default", () => {
    const l = withStyle({ els: { heading: { lw: 2, fs: 1.2 } }, hidden: [], values: [] }, "heading", { lw: undefined, fs: undefined });
    expect(l.els.heading).toBeUndefined();
  });
});

describe("arm state gap in the pitch ladder", () => {
  const def = defaultBoxes(560, 360, { infoLines: 4, values: [] }).arm;
  it("covers the arm text, wider when the text is", () => {
    const g = armGap(def, undefined, 560, 360, 60, true, 1);
    expect(g.x).toBe(def.x);
    expect(g.w).toBe(def.w);
    expect(g.y).toBeLessThanOrEqual(def.y);
    expect(g.y + g.h).toBeGreaterThanOrEqual(def.y + def.h);
    const wide = armGap(def, undefined, 560, 360, 200, true, 1);
    expect(wide.w).toBe(212);
    expect(wide.x + wide.w / 2).toBeCloseTo(def.x + def.w / 2);
    // Only "Armed": one line high.
    expect(armGap(def, undefined, 560, 360, 60, false, 1).h).toBeLessThan(20);
  });
  it("grows upwards with a bigger text size (the baselines stay)", () => {
    const big = armGap(def, undefined, 560, 360, 60, true, 1, 2);
    // The 24 px line's top, above its baseline at 11 px under the box's top.
    expect(big.y).toBeLessThanOrEqual(def.y + 11 - 24 * 0.85 + 0.01);
  });
  it("follows the arm text where the layout moved it", () => {
    const g = armGap(def, { x: 0.5, y: 0.2, k: 2 }, 560, 360, 60, true, 1);
    expect(g.w).toBe(def.w * 2);
    expect(g.y + g.h / 2).toBeCloseTo(72, 0);
  });
  it("leaves out the rungs that cross the text", () => {
    // The default HUD: centre (280, 188); the -10 rung at level flight is 52 px below it.
    const cx = 280;
    const cy = 188;
    expect(rungHits(cx, cy, 0, 52, 56, 7, def)).toBe(true);
    expect(rungHits(cx, cy, 0, -52, 56, 7, def)).toBe(false);
    expect(rungHits(cx, cy, 0, 104, 56, 7, def)).toBe(false);
    // Just above the box, only its ticks and numbers reach in.
    expect(rungHits(cx, cy, 0, def.y - cy - 4, 56, 0, def)).toBe(false);
    expect(rungHits(cx, cy, 0, def.y - cy - 4, 56, 7, def)).toBe(true);
    // Upside down the same rung turns above the centre, clear of the text.
    expect(rungHits(cx, cy, Math.PI, 52, 56, 7, def)).toBe(false);
  });
  it("catches a long rung crossing a small gap at any roll", () => {
    const small = { x: 300, y: 250, w: 4, h: 4 };
    // A long thin rung through the small box, turned 30 degrees: no sample points needed.
    const roll = Math.PI / 6;
    const y = 252 - 188;
    const xAt = 302 - 280;
    // Pick the rung's y so its line passes through the box centre when turned.
    const yy = xAt * Math.sin(roll) + y * Math.cos(roll);
    expect(rungHits(280, 188, roll, yy, 400, 0.5, small)).toBe(true);
  });
});

describe("heading tape width", () => {
  it("leaves room for the mode and clock lines in a narrow HUD", () => {
    // 560 x 360 design: 150 px kept on each side.
    expect(headingTapeW(560, 1)).toBe(260);
    // A wide HUD keeps the full tape.
    expect(headingTapeW(1000, 1)).toBe(360);
    expect(headingTapeW(1120, 2)).toBe(520);
    // Never shorter than 120 px.
    expect(headingTapeW(300, 1)).toBe(120);
  });
});
