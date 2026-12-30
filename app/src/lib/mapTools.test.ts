import { describe, expect, it } from "vitest";
import { fmtCoord } from "./coords";
import { addFootprint, distBearing, fenceRadius, fmtDms, footprint, parseLatLon, parsePois, useMapTools } from "./mapTools";

describe("coordinates", () => {
  it("reads decimal and DMS positions", () => {
    expect(parseLatLon("59.9118, 10.7509")).toEqual({ lat: 59.9118, lon: 10.7509 });
    expect(parseLatLon(" -33.86 151.21 ")).toEqual({ lat: -33.86, lon: 151.21 });
    const p = parseLatLon(`59°54'42.48"N 10°45'03.24"E`)!;
    expect(p.lat).toBeCloseTo(59.9118, 4);
    expect(p.lon).toBeCloseTo(10.7509, 4);
    const w = parseLatLon(`33°51'36"S 151°12'36"E`)!;
    expect(w.lat).toBeCloseTo(-33.86, 4);
    expect(parseLatLon("91, 10")).toBeNull();
    expect(parseLatLon("hello")).toBeNull();
  });

  it("formats DMS that reads back", () => {
    const s = fmtDms(59.9118, -10.7509);
    expect(s).toBe(`59°54'42.48"N 10°45'03.24"W`);
    const p = parseLatLon(s)!;
    expect(p.lon).toBeCloseTo(-10.7509, 5);
  });

  it("never writes 60 seconds: they go to the next minute", () => {
    expect(fmtDms(59.9166666, 10.9999999)).toBe(`59°55'00.00"N 11°00'00.00"E`);
    // The readout on the map says the same.
    expect(fmtDms(59.9166666, 10.9999999)).toBe(fmtCoord(59.9166666, 10.9999999, "dms"));
  });

  it("measures distance and bearing", () => {
    const { dist, brg } = distBearing([59.9, 10.7], [59.9 + 1 / 111.2, 10.7]);
    expect(dist).toBeGreaterThan(995);
    expect(dist).toBeLessThan(1005);
    expect(brg).toBeCloseTo(0, 1);
    expect(distBearing([59.9, 10.7], [59.9, 10.71]).brg).toBeCloseTo(90, 0);
  });
});

describe("camera footprint", () => {
  it("leaves one for a picture that two maps see", () => {
    const [a, b] = [footprint(59.9, 10.7, 100, 0, 90, 90), footprint(59.901, 10.7, 100, 0, 90, 90)];
    addFootprint(a);
    addFootprint([...a]);
    addFootprint(b);
    expect(useMapTools.getState().footprints).toEqual([a, b]);
  });

  it("is a rectangle whose size grows with altitude", () => {
    const f = footprint(59.9, 10.7, 100, 0, 90, 90);
    // 90° field of view at 100 m: 200 m across.
    const across = distBearing(f[0], f[1]).dist;
    const along = distBearing(f[1], f[2]).dist;
    expect(across).toBeCloseTo(200, 0);
    expect(along).toBeCloseTo(200, 0);
    // Heading north: the first edge is ahead of the vehicle.
    expect(f[0][0]).toBeGreaterThan(59.9);
    expect(footprint(59.9, 10.7, 0, 0, 90, 90).every(([la, lo]) => la === 59.9 && lo === 10.7)).toBe(true);
  });
});

describe("fence radius", () => {
  it("comes from ArduPilot or PX4 parameters", () => {
    expect(fenceRadius({ FENCE_RADIUS: { value: 300 }, FENCE_TYPE: { value: 7 }, FENCE_ENABLE: { value: 1 } })).toBe(300);
    expect(fenceRadius({ FENCE_RADIUS: { value: 300 }, FENCE_TYPE: { value: 1 } })).toBeNull();
    expect(fenceRadius({ FENCE_RADIUS: { value: 300 }, FENCE_ENABLE: { value: 0 } })).toBeNull();
    expect(fenceRadius({ GF_MAX_HOR_DIST: { value: 500 } })).toBe(500);
    expect(fenceRadius({})).toBeNull();
  });
});

describe("points of interest files", () => {
  it("reads this app's file and plain lists", () => {
    expect(parsePois(JSON.stringify({ type: "pois", pois: [{ lat: 1, lon: 2, name: "A" }] }))).toEqual([{ lat: 1, lon: 2, name: "A" }]);
    expect(parsePois(JSON.stringify([{ lat: 1, lng: 2, tag: "B" }, { lat: "x", lon: 0 }]))).toEqual([{ lat: 1, lon: 2, name: "B" }]);
    expect(parsePois("not json")).toBeNull();
  });
});
