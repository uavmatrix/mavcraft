import { describe, expect, it } from "vitest";
import {
  checks,
  chipState,
  cleanSelfId,
  effectiveLocation,
  luhn36,
  operatorIdBroadcast,
  operatorIdProblem,
  regionFromTimeZone,
  settingsFrom,
  typedPoint,
  uasIdProblem,
  useRidPrefs,
  withBasicId,
  type RemoteIdView,
} from "./remoteId";
import { askFor } from "./safety";

describe("operator ids", () => {
  it("checks EU numbers with their secret part (the EASA example)", () => {
    expect(luhn36("87astrdge12kxyz")).toBe("8");
    expect(operatorIdProblem("eu", "FIN87astrdge12k8-xyz")).toBeNull();
    expect(operatorIdBroadcast("eu", " FIN87astrdge12k8-xyz ")).toBe("FIN87astrdge12k8");
    expect(operatorIdProblem("eu", "FIN87astrdge12k9-xyz")).toBe("checksum");
    expect(operatorIdProblem("eu", "FIN87astrdge12k8-xya")).toBe("checksum");
    expect(operatorIdProblem("eu", "FIN87astrdge12k8")).toBe("format");
    expect(operatorIdBroadcast("eu", "fin87ASTRDGE12K8-XYZ")).toBe("FIN87astrdge12k8");
    expect(operatorIdBroadcast("eu", "FIN87astrdge12k9-xyz")).toBeNull();
  });

  it("never broadcasts the secret part, whatever the region or how it was typed", () => {
    const uk = "GBR87astrdge12k" + luhn36("87astrdge12kabc");
    for (const region of ["eu", "faa", "other"] as const) {
      for (const typed of ["FIN87astrdge12k8-xyz", "FIN87astrdge12k8xyz", "FIN87astrdge12k8 xyz"]) {
        expect(operatorIdBroadcast(region, typed)).toBe("FIN87astrdge12k8");
      }
      expect(operatorIdBroadcast(region, uk + "-abc")).toBe(uk);
      expect(operatorIdBroadcast(region, uk + "abc")).toBe(uk);
      expect(operatorIdProblem(region, "FIN87astrdge12k8xya")).toBe("checksum");
      expect(operatorIdBroadcast(region, "FIN87astrdge12k8xya")).toBeNull();
    }
    for (const region of ["eu", "faa", "other"] as const) {
      for (const typed of ["FIN87astrdge12k!-xyz", "FIN87astrdge12k8-xy", "FIN87astrdge12k8-xyzw", "FIN87astrdge12k8xy", "FIN87astrdge12k8x", "FIN87astrdge12k-xyz", "FIN87astrdge12k8 xy"]) {
        expect(operatorIdProblem(region, typed)).toBe("format");
        expect(operatorIdBroadcast(region, typed)).toBeNull();
      }
    }
    expect(operatorIdBroadcast("other", "GBR87astrdge12k8")).toBe("GBR87astrdge12k8");
  });

  it("sends other ids as typed, up to 20 printable characters", () => {
    expect(operatorIdProblem("faa", "")).toBeNull();
    expect(operatorIdBroadcast("faa", "FA3XYZ1234")).toBe("FA3XYZ1234");
    expect(operatorIdProblem("other", "ABCDEFGHIJKLMNOPQRSTU")).toBe("too_long");
    expect(operatorIdProblem("other", "ÆØÅ")).toBe("bad_chars");
  });
});

describe("aircraft ids", () => {
  it("checks ANSI/CTA-2063 serial numbers", () => {
    expect(uasIdProblem(1, "1596F3A9B2K7XYZ12345")).toBeNull();
    expect(uasIdProblem(1, "15963ABC")).toBeNull();
    expect(uasIdProblem(1, "15964ABC")).toBe("format");
    expect(uasIdProblem(1, "1596300O")).toBe("format");
    expect(uasIdProblem(1, "1596")).toBe("format");
  });

  it("takes other id types as up to 20 characters", () => {
    expect(uasIdProblem(2, "FIN-OP-1234")).toBeNull();
    expect(uasIdProblem(2, "")).toBe("format");
    expect(uasIdProblem(5, "X")).toBe("format");
    expect(uasIdProblem(2, "ABCDEFGHIJKLMNOPQRSTU")).toBe("too_long");
  });

  it("keeps one id per vehicle, and an empty id removes it", () => {
    let l = withBasicId([], { sysid: 2, id_type: 1, ua_type: 2, uas_id: " 15963ABC " });
    l = withBasicId(l, { sysid: 1, id_type: 2, ua_type: 8, uas_id: "BALLOON1" });
    expect(l.map((b) => [b.sysid, b.uas_id])).toEqual([
      [1, "BALLOON1"],
      [2, "15963ABC"],
    ]);
    l = withBasicId(l, { sysid: 2, id_type: 1, ua_type: 2, uas_id: "" });
    expect(l.map((b) => b.sysid)).toEqual([1]);
  });

  it("cleans the description", () => {
    expect(cleanSelfId("  Survey, field 4 — north and further  ")).toBe("Survey, field 4  north ");
  });
});

describe("settings", () => {
  it("guesses the rules from the time zone", () => {
    expect(regionFromTimeZone("Europe/Oslo")).toBe("eu");
    expect(regionFromTimeZone("America/Denver")).toBe("faa");
    expect(regionFromTimeZone("America/Sao_Paulo")).toBe("other");
    expect(regionFromTimeZone(undefined)).toBe("other");
  });

  it("uses live location under FAA rules whatever was picked", () => {
    expect(effectiveLocation("faa", "fixed")).toBe("live");
    expect(effectiveLocation("eu", "takeoff")).toBe("takeoff");
  });

  it("reads a point typed with a decimal comma, and says which part is wrong", () => {
    expect(typedPoint("59,9139", "10,7522", "12,5")).toEqual({ fixedLat: 59.9139, fixedLon: 10.7522, fixedAlt: 12.5 });
    expect(typedPoint("59.9139", "10.7522", " ")).toEqual({ fixedLat: 59.9139, fixedLon: 10.7522, fixedAlt: NaN });
    expect(typedPoint("59.9139", "", "")).toBe("point");
    expect(typedPoint("95", "10", "")).toBe("point");
    // Never saved as "no altitude" while the field shows one.
    expect(typedPoint("59.9139", "10.7522", "12 m")).toBe("alt");
    // One and a half, or fifteen hundred?
    expect(typedPoint("59.9139", "10.7522", "1,500")).toBe("alt");
  });

  it("builds the core's settings, leaving out a fixed point that isn't set", () => {
    const base = { ...useRidPrefs.defaults };
    expect(settingsFrom(base).fixed).toBeNull();
    const s = settingsFrom({ ...base, region: "eu", location: "fixed", fixedLat: 59.9, fixedLon: 10.7, fixedAlt: NaN, operatorId: "X" });
    expect(s.fixed).toEqual({ lat: 59.9, lon: 10.7, alt: null });
    expect(s.region).toBe("eu");
    expect(s.operator_id).toBe("X");
    expect(settingsFrom({ ...base, fixedLat: 95, fixedLon: 10 }).fixed).toBeNull();
  });
});

const view = (over: Partial<RemoteIdView> = {}): RemoteIdView => ({
  sysid: 1,
  level: "ok",
  fitted: true,
  enabled: true,
  params: { enable: 1, mav_port: 1, can_driver: 0, enforce: true, px4_arm: null },
  arm_status: { good: true, error: "", age_ms: 300, stale: false },
  location: { source: "live", lat: 1, lon: 2, alt: null, problem: null },
  operator_id: "FIN87astrdge12k8",
  operator_id_problem: null,
  basic_id: { sysid: 1, id_type: 1, ua_type: 2, uas_id: "15963ABC" },
  basic_id_problem: null,
  self_id: "",
  sent_age_ms: 400,
  vehicle_says: null,
  suggested_ua_type: 2,
  ...over,
});

describe("chip and checklist", () => {
  it("is hidden without Remote ID", () => {
    expect(chipState(null).show).toBe(false);
    expect(chipState(view({ fitted: false, level: "off" })).show).toBe(false);
  });

  it("is green when everything is in place", () => {
    const c = chipState(view());
    expect(c).toMatchObject({ show: true, tone: "ok", first: null });
    expect(checks(view()).every((x) => x.tone === "ok")).toBe(true);
  });

  it("names the transmitter's own reason first", () => {
    const v = view({ level: "error", arm_status: { good: false, error: "TX self-test failed", age_ms: 200, stale: false } });
    const c = chipState(v);
    expect(c.tone).toBe("bad");
    expect(c.first).toMatchObject({ id: "transmitter", why: "transmitterSays", vars: { error: "TX self-test failed" } });
  });

  it("reports a lost operator location and a missing aircraft id", () => {
    const v = view({ level: "error", location: { source: "live", lat: null, lon: null, alt: null, problem: "stale" }, sent_age_ms: 9000, basic_id: null });
    const c = checks(v);
    expect(c.find((x) => x.id === "location")).toMatchObject({ tone: "bad", why: "stale" });
    expect(c.find((x) => x.id === "sending")).toMatchObject({ tone: "bad", why: "notSending" });
    expect(c.find((x) => x.id === "aircraft")).toMatchObject({ tone: "warn", why: "fromTransmitter" });
  });

  it("is amber when only ids are missing", () => {
    expect(chipState(view({ level: "warn", operator_id: null })).tone).toBe("warn");
  });
});

describe("safety", () => {
  it("asks before stopping Remote ID on an armed vehicle", () => {
    expect(askFor({ kind: "remoteIdOff" }, true)).toMatchObject({ key: "remoteIdOffArmed", danger: true });
    expect(askFor({ kind: "remoteIdOff" }, false)).toBeNull();
  });
});
