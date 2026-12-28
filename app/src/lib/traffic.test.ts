import { describe, expect, it, vi } from "vitest";
vi.mock("./core", () => ({ core: {}, subscribeTraffic: vi.fn() }));
vi.mock("../i18n", () => ({ default: { t: (k: string) => k, language: "en" } }));
import { activeNetProvider, ageAlpha, altBoth, altColor, emitterKey, fadeStops, fmtRelAlt, netConfig, netErrorText, netStatusText, shownAlt, targetDetail, trailRuns, trails, updateTrails, worstThreat, trafficColor, trafficLeader, type TrailPt } from "./traffic";
import type { TrafficTarget } from "./core";
import { bearingDeg, distanceM } from "./geo";
import { UNIT_PRESETS } from "./units";
import type { TFunction } from "i18next";

const tgt = (p: Partial<TrafficTarget>): TrafficTarget => ({
  icao: "ABCDEF",
  callsign: "",
  lat: 0,
  lon: 0,
  alt: 1000,
  alt_baro: null,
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

  it("shows metres and feet, and age once a target is getting old", () => {
    expect(targetDetail(tgt({}))).toBe("1000 m · 3,281 ft");
    expect(targetDetail(tgt({ age_ms: 12_400 }))).toBe("1000 m · 3,281 ft · 12 s");
    expect(targetDetail(tgt({ alt: null }))).toBe("—");
    expect(altBoth(1000, UNIT_PRESETS.aviation)).toEqual(["3,281 ft", "1000 m"]);
    expect(altBoth(7780, UNIT_PRESETS.metric, 9601)).toEqual(["7780–9601 m", "25,525–31,499 ft"]);
  });

  it("names high aircraft by pressure altitude and low ones by their real height", () => {
    expect(shownAlt({ alt: 13_068, alt_baro: 12_497 })).toEqual({ m: 12_497, baro: true });
    expect(shownAlt({ alt: 300, alt_baro: 80 })).toEqual({ m: 300, baro: false });
    // All there is.
    expect(shownAlt({ alt: 80, alt_baro: 80 })).toEqual({ m: 80, baro: true });
    expect(shownAlt({ alt: null, alt_baro: null })).toBeNull();
  });

  it("picks the highest threat, then the nearest", () => {
    const a = tgt({ icao: "A", threat: "advisory", dist: 500 });
    const b = tgt({ icao: "B", threat: "warning", dist: 900 });
    const c = tgt({ icao: "C", threat: "warning", dist: 700 });
    expect(worstThreat([a, b, c])?.icao).toBe("C");
    expect(worstThreat([tgt({})])).toBeNull();
  });
});

describe("trail colours", () => {
  const pt = (alt: number | null, ageS: number, ground = false): TrailPt => ({ lat: ageS / 1000, lon: 0, alt, level: alt, ground, t: 1_000_000 - ageS * 1000 });

  it("fades along a steady climb, through each step's own colour in its middle", () => {
    // 100 m of climb per step from 200 to 400 m: yellow, lime, then greener.
    const stops = fadeStops([{ level: 200, ground: false }, { level: 400, ground: false }], [0, 200]);
    expect(stops).toEqual([
      { at: 0, color: "#ffea00" },
      { at: 50, color: "#ffea00" },
      { at: 100, color: "#f8f500" },
      { at: 150, color: "#f0ff00" },
      { at: 200, color: "#f0ff00" },
    ]);
  });

  it("keeps cruise in its step's exact colour and blends only beside the climb", () => {
    // 10 km of climb over two steps, then 100 km level at FL410.
    const p = [11_000, 12_497, 12_497].map((level) => ({ level, ground: false }));
    const stops = fadeStops(p, [0, 10, 110]);
    const cruise = stops.filter((s) => s.color === "#d800ff");
    expect(cruise[0].at).toBeLessThan(10);
    expect(cruise[cruise.length - 1].at).toBe(110);
  });

  it("cuts the trail into close shades, each run starting where the last one ended", () => {
    const runs = trailRuns([pt(4000, 300), pt(900, 100)], tgt({ alt: 420 }), true, 1_000_000);
    expect(runs.length).toBeGreaterThan(20);
    const ch = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
    runs.slice(1).forEach((r, i) => {
      expect(r.pts[0]).toBe(runs[i].pts[runs[i].pts.length - 1]);
      expect(Math.max(...ch(r.color).map((v, k) => Math.abs(v - ch(runs[i].color)[k])))).toBeLessThanOrEqual(12);
    });
    const back = (r: (typeof runs)[number]) => r.pts[r.pts.length - 1];
    expect(back(runs[runs.length - 1])).toMatchObject({ lat: 0, lon: 0, alt: 420 });
    // Heights are cut with the line, for 3D.
    expect(back(runs[0]).alt).toBeLessThan(4000);
  });

  it("is one white run on the ground and keeps level flight in one run", () => {
    expect(trailRuns([pt(null, 300, true), pt(1500, 200, true)], tgt({ alt: 1500, on_ground: true }), true, 1_000_000)).toMatchObject([{ color: "#ffffff" }]);
    expect(trailRuns([pt(9040, 300), pt(9050, 200)], tgt({ alt: 9060 }), true, 1_000_000)).toHaveLength(1);
  });

  it("draws only the recent part of an unselected aircraft's trail, fading to its tail", () => {
    const runs = trailRuns([pt(1000, 300), pt(1000, 35), pt(1000, 20), pt(1000, 5)], tgt({}), false, 1_000_000);
    expect(runs.map((r) => r.alpha)).toEqual([0.2, 0.45, 0.75]);
    expect(runs[0].pts[0].lat).toBe(0.035);
  });

  it("draws nothing for an aircraft that hasn't moved since its last point", () => {
    expect(trailRuns([{ ...pt(1000, 0), lat: 0 }], tgt({ alt: 1300 }), true, 1_000_000)).toEqual([]);
  });

  it("steps from white near the ground to red, grey when the altitude isn't known", () => {
    expect(altColor(-20)).toBe("#ffffff");
    expect(altColor(99)).toBe("#ffffff");
    expect(altColor(100)).toBe("#ffe062");
    expect(altColor(1000)).toBe("#00ff0c");
    expect(altColor(6499)).toBe("#0054ff");
    expect(altColor(14_000)).toBe("#ff0000");
    expect(altColor(null)).toBe(altColor(Number.NaN));
    expect(altColor(null)).not.toBe(altColor(0));
  });

  it("colours by pressure altitude, as flight trackers do, and keeps the GPS height for 3D", () => {
    // Cruising at FL410 (12 497 m) while GPS says 13 100 m: purple, not red.
    const now = 1_000_000;
    trails.clear();
    updateTrails([tgt({ alt: 13_100, alt_baro: 12_497 })], now - 5000);
    const runs = trailRuns(trails.get("ABCDEF")!, tgt({ alt: 13_090, alt_baro: 12_497, lat: 0.1 }), true, now);
    expect(runs.map((r) => r.color)).toEqual(["#d800ff"]);
    expect(runs[0].pts.map((p) => p.alt)).toEqual([13_100, 13_090]);
    trails.clear();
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

describe("internet source status", () => {
  const t = ((k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k)) as unknown as TFunction;
  const refusal = { provider: "airplanesLive" as const, code: 403, needs_key: true, key_sent: false, message: "Missing or invalid API key." };

  it("says airplanes.live needs a key and credits the fallback", () => {
    const net = { state: "ok" as const, provider: "adsbFi" as const, aircraft: 4, requests: 2, fallback_from: refusal };
    expect(activeNetProvider("airplanesLive", net)).toBe("adsbFi");
    expect(activeNetProvider("adsbLol", { state: "off", requests: 0, fallback_from: null })).toBe("adsbLol");
    expect(activeNetProvider("sbs", net)).toBeNull();
    const s = netStatusText(t, net);
    expect(s.tone).toBe("ok");
    expect(s.note).toBe('adsbNet.fallbackKey{"from":"airplanes.live","to":"adsb.fi","code":403}');
    expect(netStatusText(t, { ...net, fallback_from: { ...refusal, key_sent: true } }).note).toContain("adsbNet.fallbackBadKey");
  });

  it("explains refusals and HTTP errors instead of a bare code", () => {
    const refused = { state: "refused" as const, ...refusal, provider: "adsbFi" as const, needs_key: false, retry_s: 600, requests: 3, fallback_from: null };
    expect(netStatusText(t, refused)).toEqual({ text: 'adsbNet.refused{"name":"adsb.fi","code":403} · adsbNet.retryMin{"min":10}', tone: "error", note: null });
    expect(netErrorText(t, "adsbLol", "HTTP 503")).toBe('adsbNet.serverError{"name":"adsb.lol","code":503}');
    expect(netErrorText(t, "adsbLol", "HTTP 404")).toBe('adsbNet.notFound{"name":"adsb.lol"}');
    expect(netErrorText(t, "adsbLol", "HTTP 418")).toBe('adsbNet.httpError{"name":"adsb.lol","code":418}');
    expect(netErrorText(t, "adsbLol", "connection refused")).toBe("connection refused");
  });
});

describe("aircraft on the maps", () => {
  const a = { ...tgt({}), lat: 47, lon: 11, track: 90, speed: 50 };

  it("has one colour per warning level, and grey on the ground", () => {
    const colors = (["none", "advisory", "warning"] as const).map((threat) => trafficColor({ threat, on_ground: false }));
    expect(new Set(colors).size).toBe(3);
    expect(trafficColor({ threat: "none", on_ground: true })).not.toBe(colors[0]);
  });

  it("points 30 s ahead of an aircraft that is too close, and of no other", () => {
    const to = trafficLeader({ ...a, threat: "warning" })!;
    expect(distanceM(a.lat, a.lon, to.lat, to.lon)).toBeCloseTo(1500, 0);
    expect(bearingDeg(a.lat, a.lon, to.lat, to.lon)).toBeCloseTo(90, 1);
    expect(trafficLeader({ ...a, threat: "none" })).toBeNull();
    expect(trafficLeader({ ...a, threat: "warning", track: null })).toBeNull();
    expect(trafficLeader({ ...a, threat: "warning", speed: 0 })).toBeNull();
  });
});
