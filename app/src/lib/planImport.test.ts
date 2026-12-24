import { describe, expect, it } from "vitest";
import type { GeoFeature } from "./core";
import { distanceM } from "./geo";
import { appendWaypoints, featuresToWaypoints, registerImportTarget, simplify, overlaysThatFit, summarize, useImportTargets, waypointPoints } from "./planImport";

const P = (lat: number, lon: number, alt: number | null = null) => ({ lat, lon, alt });

describe("simplify", () => {
  it("drops points on a straight line and keeps corners", () => {
    // 11 points along a line, then a corner.
    const pts = [...Array.from({ length: 11 }, (_, i) => P(60, 10 + i * 0.0001)), P(60.001, 10.001)];
    const out = simplify(pts, 1);
    expect(out).toHaveLength(3);
    expect(out[1]).toEqual(P(60, 10.001));
  });
  it("keeps everything with tolerance 0 and copes with long tracks", () => {
    const pts = Array.from({ length: 50_000 }, (_, i) => P(60 + Math.sin(i / 50) * 0.001, 10 + i * 0.00001));
    expect(simplify(pts, 0)).toHaveLength(pts.length);
    const s = simplify(pts, 2);
    expect(s.length).toBeGreaterThan(10);
    expect(s.length).toBeLessThan(2000);
  });
});

describe("waypoints from shapes", () => {
  const square: GeoFeature = { name: "Field", shape: "polygon", points: [P(60, 10, 100), P(60, 10.001, 101), P(60.001, 10.001, 102), P(60.001, 10, 103)] };
  const spot: GeoFeature = { name: "Spot", shape: "point", points: [P(60.002, 10)] };

  it("walks a polygon and closes it", () => {
    const pts = waypointPoints([square], 0);
    expect(pts).toHaveLength(5);
    expect(pts[4]).toEqual(pts[0]);
  });

  it("joins features in order and skips duplicates", () => {
    const pts = waypointPoints([spot, { ...spot, name: "again" }, square], 0);
    expect(pts).toHaveLength(6);
  });

  it("makes waypoints with the chosen or file altitude", () => {
    const wps = featuresToWaypoints([square], { alt: 40, frame: 3, tolerance: 0, fileAlt: false });
    expect(wps.map((w) => w.z)).toEqual([40, 40, 40, 40, 40]);
    expect(wps[0].command).toBe(16);
    const amsl = featuresToWaypoints([square], { alt: 40, frame: 0, tolerance: 0, fileAlt: true });
    expect(amsl[1].z).toBe(101);
    expect(amsl[1].frame).toBe(0);
  });

  it("appends after the mission, or starts one with a home slot", () => {
    const wps = featuresToWaypoints([spot], { alt: 30, frame: 3, tolerance: 0, fileAlt: false });
    const home = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 59.9, y: 10.7, z: 112 };
    const m = appendWaypoints([], wps, home);
    expect(m).toHaveLength(2);
    expect(m[0].frame).toBe(0);
    expect(m[0].x).toBe(59.9);
    expect(m[0].z).toBe(112);
    expect(m[1].seq).toBe(1);
    expect(appendWaypoints(m, wps)).toHaveLength(3);
  });

  it("counts shapes", () => {
    expect(summarize([square, spot, spot])).toEqual({ point: 2, line: 0, polygon: 1, vertices: 6 });
    expect(distanceM(60, 10, 60, 10.001)).toBeGreaterThan(50);
  });
});

describe("import targets", () => {
  it("registers, replaces by id and unregisters", () => {
    const got: number[] = [];
    const off = registerImportTarget({ id: "survey", labelKey: "x", accepts: "polygon", use: (p) => got.push(p.length) });
    registerImportTarget({ id: "fence", labelKey: "y", accepts: "polygon", use: () => {} });
    expect(useImportTargets.getState().targets.map((t) => t.id)).toEqual(["survey", "fence"]);
    useImportTargets.getState().targets[0].use([P(1, 2)]);
    expect(got).toEqual([1]);
    off();
    expect(useImportTargets.getState().targets.map((t) => t.id)).toEqual(["fence"]);
  });
});

describe("overlays kept for next time", () => {
  const overlay = (id: number, vertices: number) => ({ id, name: `o${id}`, visible: true, features: [{ name: "a", shape: "line" as const, points: Array.from({ length: vertices }, () => P(60, 10)) }] });

  it("leaves out only the one that is too big", () => {
    const list = [overlay(1, 5), overlay(2, 40_000), overlay(3, 5)];
    expect(JSON.stringify(list).length).toBeGreaterThan(1_000_000);
    expect(overlaysThatFit(list).map((o) => o.id)).toEqual([1, 3]);
  });
  it("never goes over the room there is", () => {
    const list = [1, 2, 3, 4].map((i) => overlay(i, 10));
    const all = JSON.stringify(list).length;
    expect(overlaysThatFit(list, all)).toHaveLength(4);
    expect(overlaysThatFit(list, all - 1)).toHaveLength(3);
  });
});
