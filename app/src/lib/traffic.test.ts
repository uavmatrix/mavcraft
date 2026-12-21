import { describe, expect, it, vi } from "vitest";
vi.mock("./core", () => ({ core: {}, subscribeTraffic: vi.fn() }));
vi.mock("../i18n", () => ({ default: { t: (k: string) => k } }));
import { activeNetProvider, ageAlpha, emitterKey, fmtRelAlt, netConfig, netErrorText, netStatusText, targetDetail, worstThreat } from "./traffic";
import type { TrafficTarget } from "./core";
import type { TFunction } from "i18next";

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
