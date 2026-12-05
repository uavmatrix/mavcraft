import { describe, expect, it, vi } from "vitest";
vi.mock("./core", () => ({ core: {}, subscribeTraffic: vi.fn() }));
vi.mock("../i18n", () => ({ default: { t: (k: string) => k } }));
import { ageAlpha, emitterKey, fmtRelAlt, netConfig, targetDetail, worstThreat } from "./traffic";
import type { TrafficTarget } from "./core";

const tgt = (p: Partial<TrafficTarget>): TrafficTarget => ({
  icao: "ABCDEF",
  callsign: "",
  lat: 0,
  lon: 0,
  alt: 1000,
  track: 90,
  speed: 100,
  climb: 0,
  squawk: null,
  on_ground: false,
  emitter: 0,
  source: "sbs",
  age_ms: 500,
  dist: 5000,
  dalt: 0,
  bearing: 0,
  tcpa: null,
  threat: "none",
  ...p,
});

describe("traffic helpers", () => {
  it("fades targets only after ten seconds", () => {
    expect(ageAlpha(0)).toBe(1);
    expect(ageAlpha(10_000)).toBe(1);
    expect(ageAlpha(35_000)).toBeLessThan(1);
    expect(ageAlpha(60_000)).toBeCloseTo(0.18);
    expect(ageAlpha(600_000)).toBeCloseTo(0.18);
  });

  it("formats relative altitude with a sign", () => {
    expect(fmtRelAlt(120.4)).toBe("+120 m");
    expect(fmtRelAlt(-40)).toBe("−40 m");
    expect(fmtRelAlt(0.2)).toBe("±0 m");
    expect(fmtRelAlt(null)).toBe("—");
  });

  it("shows age in the label once a target is getting old", () => {
    expect(targetDetail(tgt({}))).toBe("1000 m · 90°");
    expect(targetDetail(tgt({ age_ms: 12_400, track: null }))).toBe("1000 m · 12 s");
  });

  it("picks the highest threat, then the nearest", () => {
    const a = tgt({ icao: "A", threat: "advisory", dist: 500 });
    const b = tgt({ icao: "B", threat: "warning", dist: 900 });
    const c = tgt({ icao: "C", threat: "warning", dist: 700 });
    expect(worstThreat([a, b, c])?.icao).toBe("C");
    expect(worstThreat([tgt({})])).toBeNull();
  });
});

describe("internet traffic source", () => {
  it("is off for the vehicle-only and SBS sources", () => {
    expect(netConfig({ adsbSource: "off", adsbRadiusKm: 50 })).toBeNull();
    expect(netConfig({ adsbSource: "sbs", adsbRadiusKm: 50 })).toBeNull();
  });
  it("converts the radius to nautical miles within the providers' 250 NM", () => {
    expect(netConfig({ adsbSource: "airplanesLive", adsbRadiusKm: 50 })).toEqual({ provider: "airplanesLive", radius_nm: 27, interval_s: 5 });
    expect(netConfig({ adsbSource: "adsbFi", adsbRadiusKm: 2000 })?.radius_nm).toBe(250);
    expect(netConfig({ adsbSource: "adsbFi", adsbRadiusKm: 0 })?.radius_nm).toBe(1);
  });
  it("polls adsb.lol once a minute (500 requests a day without a key)", () => {
    expect(netConfig({ adsbSource: "adsbLol", adsbRadiusKm: 50 })?.interval_s).toBe(60);
  });
  it("names MAVLink emitter types, skipping unassigned ones", () => {
    expect(emitterKey(16)).toBeNull();
    expect(emitterKey(17)).toBe("adsb.emitter.17");
  });
});
