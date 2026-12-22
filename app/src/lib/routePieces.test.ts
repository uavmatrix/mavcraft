import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { lowSamples } from "./clearance";
import { routePieces } from "./routePieces";
import { buildProfile, routeVertices, sampleRoute } from "./terrainProfile";

const wp = (seq: number, x: number, z: number, frame = 3): MissionItem => ({ seq, frame, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x, y: 7, z });
const items = [wp(0, 60, 100, 0), wp(1, 60.01, 100), wp(2, 60.02, 100), wp(3, 60.03, 100)];
const profile = (ground: (lat: number) => number | null) => {
  const v = routeVertices(items);
  const s = sampleRoute(v, 30);
  return buildProfile(v, s, s.map((x) => ground(x.lat)), v.map((x) => ground(x.lat)), 20);
};
const hill = (top: number) => (lat: number) => 100 + top * Math.exp(-(((lat - 60.015) / 0.0015) ** 2));
const kinds = (p: ReturnType<typeof profile>, progress: Parameters<typeof routePieces>[3] = null) => routePieces(p, lowSamples(p, null, 20), null, progress).map((x) => x.kind);

describe("routePieces", () => {
  it("is one piece when nothing is flown or low", () => {
    expect(kinds(profile(() => 100))).toEqual(["ahead"]);
  });
  it("marks the low stretch, and tells hitting the ground from coming close", () => {
    expect(kinds(profile(hill(85)))).toEqual(["ahead", "low", "ahead"]);
    expect(kinds(profile(hill(130)))).toContain("hit");
  });
  it("draws what is flown up to where the vehicle is, and leaves its low places orange", () => {
    const p = profile(hill(85));
    const d = p.vertices[2].d + 100;
    const pieces = routePieces(p, lowSamples(p, null, 20), null, { d, next: 3, flown: new Set([1, 2, 3]) } as never);
    expect(pieces.map((x) => x.kind)).toEqual(["flown", "ahead"]);
    // Cut right where the vehicle is, not at the nearest sample.
    const last = pieces[0].points[pieces[0].points.length - 1];
    expect(last).toEqual(pieces[1].points[0]);
    expect((last.lat - 60) * 111_195).toBeCloseTo(d, -1);
  });
  it("goes on where the ground isn't known", () => {
    const p = profile((lat) => (Math.abs(lat - 60.015) < 0.002 ? null : 100));
    expect(kinds(p)).toEqual(["ahead"]);
  });
  it("has no gaps under the ground, on any leg, and marks what is under", () => {
    // A mountain far over the whole route, from right after home.
    const p = profile((lat) => (lat < 60.004 ? 100 : 900));
    const pieces = routePieces(p, lowSamples(p, null, 20), null, null);
    expect(pieces.map((x) => x.kind)).toEqual(["ahead", "hit"]);
    expect(pieces[1].points[0]).toEqual(pieces[0].points[pieces[0].points.length - 1]);
    expect(pieces[1].points[pieces[1].points.length - 1].lat).toBeCloseTo(60.03, 5);
  });
});
