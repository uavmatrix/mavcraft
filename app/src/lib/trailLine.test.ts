import { describe, expect, it } from "vitest";
import { syncTrail, type TrailLine } from "./trailLine";

/** A stand-in for a Leaflet polyline that counts the full redraws it would do. */
function fakeLine() {
  const own: [number, number][] = [];
  const extended: [number, number][] = [];
  const line: TrailLine<[number, number]> & { redraws: number; rebuilds: number; own: [number, number][]; extended: typeof extended } = {
    redraws: 0,
    rebuilds: 0,
    own,
    extended,
    getLatLngs: () => own,
    getBounds: () => ({ extend: (p: [number, number]) => extended.push(p) }),
    setLatLngs: (pts) => {
      line.rebuilds++;
      own.splice(0, own.length, ...pts);
    },
    redraw: () => line.redraws++,
  };
  return line;
}

const pts = (n: number) => Array.from({ length: n }, (_, i) => [59 + i * 1e-5, 10] as [number, number]);

describe("syncTrail", () => {
  it("draws a long trail on a new map with one rebuild, not one redraw per point", () => {
    const line = fakeLine();
    const trail = pts(5000);
    expect(syncTrail(line, trail, 0, (p) => p)).toBe(5000);
    expect(line.rebuilds).toBe(1);
    expect(line.redraws).toBe(0);
    expect(line.own.length).toBe(5000);
  });

  it("appends new points with one redraw however many arrived", () => {
    const line = fakeLine();
    const trail = pts(4000);
    syncTrail(line, trail.slice(0, 1000), 0, (p) => p);
    expect(syncTrail(line, trail, 1000, (p) => p)).toBe(4000);
    expect(line.redraws).toBe(1);
    expect(line.own.length).toBe(4000);
    expect(line.own[3999]).toEqual(trail[3999]);
    expect(line.extended.length).toBe(3000);
  });

  it("rebuilds after the trail was trimmed or cleared, and does nothing when unchanged", () => {
    const line = fakeLine();
    syncTrail(line, pts(10), 0, (p) => p);
    expect(syncTrail(line, pts(10), 10, (p) => p)).toBe(10);
    expect(line.rebuilds).toBe(1);
    expect(syncTrail(line, pts(4), 10, (p) => p)).toBe(4);
    expect(line.rebuilds).toBe(2);
    expect(syncTrail(line, [], 4, (p) => p)).toBe(0);
    expect(line.own.length).toBe(0);
  });
});
