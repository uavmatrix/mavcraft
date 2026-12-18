import { describe, expect, it } from "vitest";
import { aloftMax, assess, autoLevel, fromUv, hourAt, hourIndex, nexradFrames, sampleWind, validTileUrl, WEATHER_DEFAULTS, windColor, type Aloft, type Hour, type WindGrid } from "./weather";

const hour = (p: Partial<Hour> = {}): Hour => ({
  t: 1000,
  temp: 10,
  feels: 10,
  wind: 3,
  wind_from: 270,
  gust: 5,
  rain: 0,
  rain_prob: 0,
  thunder_prob: 0,
  cloud: 20,
  cloud_low: 0,
  fog: 0,
  humidity: 60,
  dew_point: 2,
  pressure: 1013,
  symbol: "clearsky_day",
  ...p,
});

describe("wind helpers", () => {
  it("turns u/v into speed and the direction it comes from", () => {
    const w = fromUv(10, 0); // blowing east: from the west
    expect(w.speed).toBeCloseTo(10);
    expect(w.from).toBeCloseTo(270);
    expect(fromUv(0, -5).from).toBeCloseTo(0);
  });

  it("samples a grid between points and hours", () => {
    const g: WindGrid = {
      bbox: [0, 0, 1, 1],
      cols: 2,
      rows: 2,
      level: "10m",
      times: [0, 3600],
      u: [
        [0, 10, 0, 10],
        [10, 10, 10, 10],
      ],
      v: [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ],
    };
    expect(sampleWind(g, 0.5, 0.5, 0)![0]).toBeCloseTo(5);
    expect(sampleWind(g, 0.5, 0, 0.5)![0]).toBeCloseTo(5);
    expect(sampleWind(g, 2, 0, 0)).toBeNull();
    expect(hourIndex([0, 3600, 7200], 5400)).toBeCloseTo(1.5);
    expect(hourIndex([0, 3600], -5)).toBe(0);
    expect(hourIndex([0, 3600], 99999)).toBe(1);
  });

  it("colours speeds and picks levels", () => {
    expect(windColor(0)).toBe("#7dd3fc");
    expect(windColor(100)).toBe("#d946ef");
    expect(windColor(6)).toMatch(/^rgb\(/);
    expect(autoLevel(null)).toBe("10m");
    expect(autoLevel(100)).toBe("80m");
    expect(autoLevel(130)).toBe("120m");
    expect(autoLevel(1200)).toBe("850hPa");
  });
});

describe("radar sources", () => {
  it("lists the US mosaic oldest first and checks custom URLs", () => {
    const f = nexradFrames(Date.UTC(2026, 11, 18, 10, 3));
    expect(f).toHaveLength(11);
    expect(f[0].url).toContain("-m50m/");
    expect(f[10].url).toContain("nexrad-n0q-900913/{z}");
    expect(f[10].t - f[0].t).toBe(3000);
    expect(validTileUrl("https://example.com/{z}/{x}/{y}.png")).toBe(true);
    expect(validTileUrl("http://example.com/{z}/{x}/{y}.png")).toBe(false);
    expect(validTileUrl("http://127.0.0.1:8080/{z}/{x}/{y}.png")).toBe(true);
    expect(validTileUrl("http://localhost.evil.com/{z}/{x}/{y}.png")).toBe(false);
    expect(validTileUrl("https://example.com/tiles.png")).toBe(false);
  });
});

describe("go / no-go", () => {
  const p = WEATHER_DEFAULTS;
  it("is go in calm weather", () => {
    expect(assess(hour(), p).verdict).toBe("go");
  });
  it("flags wind, gusts, rain, thunder and temperature", () => {
    expect(assess(hour({ wind: 8.5 }), p).verdict).toBe("caution");
    expect(assess(hour({ wind: 12 }), p).checks[0]).toMatchObject({ why: "wind", level: "nogo" });
    expect(assess(hour({ gust: 15 }), p).verdict).toBe("nogo");
    expect(assess(hour({ rain: 1 }), p).verdict).toBe("nogo");
    expect(assess(hour({ thunder_prob: 30 }), p).verdict).toBe("nogo");
    expect(assess(hour({ temp: -20 }), p).checks.some((c) => c.why === "cold")).toBe(true);
    expect(assess(hour({ temp: 0, humidity: 97 }), p).checks.some((c) => c.why === "icing")).toBe(true);
  });
  it("counts winds aloft below the check height and the Kp index", () => {
    const a: Aloft = {
      lat: 0,
      lon: 0,
      elevation: 300,
      times: [1000],
      levels: [
        { level: "120m", agl: true, height: [120], speed: [14], from: [200] },
        { level: "850hPa", agl: false, height: [1500], speed: [30], from: [200] },
      ],
      gust: [5],
    };
    expect(aloftMax(a, 0, 120)).toEqual({ speed: 14, level: "120m" });
    // 850 hPa is 1200 m above this ground: only counted with a high check height.
    expect(aloftMax(a, 0, 1300)?.level).toBe("850hPa");
    const r = assess(hour(), p, a, { now: 6, max24: 6, max24_t: 0, series: [] });
    expect(r.verdict).toBe("caution");
    expect(r.checks.map((c) => c.why).sort()).toEqual(["aloft", "kp"]);
  });
  it("finds the hour that holds a time", () => {
    const hs = [hour({ t: 0 }), hour({ t: 3600 }), hour({ t: 7200 })];
    expect(hourAt(hs, 4000)?.t).toBe(3600);
    expect(hourAt([], 0)).toBeNull();
  });
});
