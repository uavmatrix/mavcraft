import { describe, expect, it } from "vitest";
import { arcPath, directionKey, radarRange, rings, sectorLevel, stateTone, wedgePath } from "./proximity";

describe("proximity radar helpers", () => {
  it("colours a sector by the avoidance margin", () => {
    expect(sectorLevel({ known: true, distance: 1.5 }, 2)).toBe("bad");
    expect(sectorLevel({ known: true, distance: 2 }, 2)).toBe("bad");
    expect(sectorLevel({ known: true, distance: 3.9 }, 2)).toBe("warn");
    expect(sectorLevel({ known: true, distance: 6 }, 2)).toBe("ok");
    expect(sectorLevel({ known: true, distance: null }, 2)).toBe("clear");
    expect(sectorLevel({ known: false, distance: null }, 2)).toBe("unknown");
    // No margin from the vehicle: 2 m.
    expect(sectorLevel({ known: true, distance: 3 }, null)).toBe("warn");
  });

  it("fits the range to the sensor and zooms in on close obstacles", () => {
    expect(radarRange({ max_distance: 20, closest: null })).toBe(20);
    expect(radarRange({ max_distance: 12, closest: null })).toBe(15);
    expect(radarRange({ max_distance: 40, closest: { angle: 0, distance: 2 } })).toBe(10);
    expect(radarRange({ max_distance: 40, closest: { angle: 0, distance: 0.5 } })).toBe(5);
    expect(radarRange({ max_distance: 10, closest: { angle: 0, distance: 8 } })).toBe(10);
    expect(radarRange({ max_distance: 0, closest: null })).toBe(10);
    // The menu's fixed range wins.
    expect(radarRange({ max_distance: 40, closest: { angle: 0, distance: 2 } }, 30)).toBe(30);
  });

  it("puts three round range rings inside the outer one", () => {
    expect(rings(10)).toEqual([5, 10]);
    expect(rings(15)).toEqual([5, 10, 15]);
    expect(rings(20)).toEqual([10, 20]);
    expect(rings(30)).toEqual([10, 20, 30]);
  });

  it("names directions around the nose", () => {
    expect(directionKey(0)).toBe("ahead");
    expect(directionKey(44)).toBe("frontRight");
    expect(directionKey(90)).toBe("right");
    expect(directionKey(180)).toBe("behind");
    expect(directionKey(-90)).toBe("left");
    expect(directionKey(350)).toBe("ahead");
  });

  it("draws wedges and arcs clockwise from up", () => {
    // A quarter from up to right, radius 10 around (50, 50).
    expect(arcPath(50, 50, 10, 0, 90)).toBe("M50.00 40.00A10 10 0 0 1 60.00 50.00");
    expect(wedgePath(50, 50, 0, 10, 0, 90)).toBe("M50 50L50.00 40.00A10 10 0 0 1 60.00 50.00Z");
    expect(wedgePath(50, 50, 5, 10, 0, 90)).toContain("A5 5 0 0 0 50.00 45.00Z");
  });

  it("gives the state chip a tone", () => {
    expect(stateTone("holding")).toBe("bad");
    expect(stateTone("caution")).toBe("warn");
    expect(stateTone("no_data")).toBe("warn");
    expect(stateTone("clear")).toBe("ok");
    expect(stateTone("off")).toBe("dim");
  });
});
