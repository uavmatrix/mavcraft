import { describe, expect, it } from "vitest";
import { byDay, dayKey, fmtLen, isBench, matchesFilter, matchesSearch, trackPath } from "./logLibrary";

const at = (y: number, m: number, d: number, h: number) => new Date(y, m - 1, d, h).getTime() * 1000;

describe("log library", () => {
  it("filters recorded and downloaded logs", () => {
    expect(matchesFilter({ kind: "tlog" }, "recorded")).toBe(true);
    expect(matchesFilter({ kind: "bin" }, "recorded")).toBe(false);
    expect(matchesFilter({ kind: "ulg" }, "downloaded")).toBe(true);
    expect(matchesFilter({ kind: "tlog" }, "all")).toBe(true);
  });

  it("searches the name and the vehicle", () => {
    const s = { firmware: "ArduCopter V4.6.2", vehicle: "copter" } as never;
    expect(matchesSearch({ name: "00000042.BIN" }, s, "arducopter")).toBe(true);
    expect(matchesSearch({ name: "00000042.BIN" }, s, "0042")).toBe(true);
    expect(matchesSearch({ name: "00000042.BIN" }, undefined, "plane")).toBe(false);
    expect(matchesSearch({ name: "x" }, undefined, "  ")).toBe(true);
  });

  it("calls a tlog that never armed a bench session", () => {
    expect(isBench({ kind: "tlog" }, { flight_s: 0 } as never)).toBe(true);
    expect(isBench({ kind: "tlog" }, { flight_s: 12 } as never)).toBe(false);
    expect(isBench({ kind: "bin" }, { flight_s: 0 } as never)).toBe(false);
    expect(isBench({ kind: "tlog" }, null)).toBe(false);
  });

  it("groups by local day in order", () => {
    const files = [{ start_us: at(2026, 12, 11, 14) }, { start_us: at(2026, 12, 11, 9) }, { start_us: at(2026, 12, 9, 20) }];
    const g = byDay(files);
    expect(g.map((x) => x.files.length)).toEqual([2, 1]);
    expect(g[0].day).toBe(dayKey(at(2026, 12, 11, 0)));
  });

  it("formats lengths", () => {
    expect(fmtLen(0)).toBe("—");
    expect(fmtLen(65)).toBe("1:05");
    expect(fmtLen(3903)).toBe("1:05:03");
  });

  it("draws a track inside the box, north up", () => {
    const d = trackPath(
      [
        [60, 10],
        [60.001, 10],
        [60.001, 10.002],
      ],
      100,
      50,
    );
    const pts = [...d.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].map((m) => [+m[1], +m[2]]);
    expect(pts).toHaveLength(3);
    for (const [x, y] of pts) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(100);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(50);
    }
    // Going north moves up the picture.
    expect(pts[1][1]).toBeLessThan(pts[0][1]);
    expect(trackPath([[60, 10]], 100, 50)).toBe("");
  });
});
