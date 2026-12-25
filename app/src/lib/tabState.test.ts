import { describe, expect, it } from "vitest";
import { failingSensors, formatBytes, packStates, tabStates, unpackStates, type TabInputs } from "./tabState";

const prefs = { battLowPct: 25, battCritPct: 10, battLowV: 0, battCritV: 0 };
const ALL = 0x7fffffff;
const tel = { armed: false, link_loss_pct: 0, battery_remaining: 80, battery_voltage: 16, sensors_present: 0b111, sensors_enabled: 0b111, sensors_health: 0b111 };
const base: TabInputs = {
  connected: true,
  vehicleLost: false,
  t: tel,
  preflight: null,
  prearmText: null,
  crashed: false,
  video: { state: "video.playing", detail: null, recordFailed: false },
  logs: { enabled: true, error: null, freeBytes: 50e9 },
  alertPrefs: prefs,
};

describe("tabStates", () => {
  it("is empty when all is well", () => {
    expect(tabStates(base)).toEqual({});
  });
  it("warns when not connected and errors when the vehicle is lost", () => {
    expect(tabStates({ ...base, connected: false, t: null }).link).toEqual({ level: "warn", issues: [{ level: "warn", key: "notConnected" }] });
    expect(tabStates({ ...base, vehicleLost: true }).link?.level).toBe("error");
  });
  it("grades packet loss and says how much", () => {
    expect(tabStates({ ...base, t: { ...tel, link_loss_pct: 8 } }).link?.issues[0]).toEqual({ level: "warn", key: "linkLossy", vars: { pct: 8 } });
    expect(tabStates({ ...base, t: { ...tel, link_loss_pct: 40 } }).link?.level).toBe("error");
  });
  it("names the vehicle with packet loss, and lists every other one with trouble", () => {
    const others = [
      { name: "Acme 2", lost: false, loss: 7 },
      { name: "Acme 3", lost: true, loss: 0 },
      { name: "Acme 4", lost: false, loss: 12 },
      { name: "Acme 5", lost: false, loss: 2 },
    ];
    const link = tabStates({ ...base, who: "Acme 1", others, t: { ...tel, link_loss_pct: 6 } }).link!;
    expect(link.issues.map((i) => [i.who, i.key, i.vars?.pct])).toEqual([
      ["Acme 3", "linkLost", undefined],
      ["Acme 4", "linkLossy", 12],
      ["Acme 2", "linkLossy", 7],
      ["Acme 1", "linkLossy", 6],
    ]);
    // The active vehicle is fine: the others still count.
    expect(tabStates({ ...base, who: "Acme 1", others: [others[0]] }).link?.level).toBe("warn");
  });
  it("names the active vehicle on its other warnings", () => {
    const s = tabStates({ ...base, who: "Acme 1", t: { ...tel, battery_remaining: 5, sensors_health: 0b011 }, crashed: true });
    expect(s.alerts?.issues[0].who).toBe("Acme 1");
    expect(s.safety?.issues[0].who).toBe("Acme 1");
    // The app's own trouble is nobody's.
    expect(s.help?.issues[0].who).toBeUndefined();
  });
  it("names each unhealthy sensor on Safety", () => {
    const s = tabStates({ ...base, t: { ...tel, sensors_health: 0b001 } }).safety;
    expect(s?.level).toBe("error");
    expect(s?.issues.map((i) => i.vars?.sensor)).toEqual(["accel", "mag"]);
    // A sensor that is not enabled does not count.
    expect(tabStates({ ...base, t: { ...tel, sensors_enabled: 0b101, sensors_health: 0b101 } }).safety).toBeUndefined();
  });
  it("ranks errors above warnings", () => {
    const t = { ...tel, sensors_present: 0x10004, sensors_enabled: 0x10004, sensors_health: 0 };
    expect(tabStates({ ...base, t }).safety?.issues.map((i) => i.level)).toEqual(["error", "warn"]);
  });
  it("shows failing pre-arm checks with the vehicle's message", () => {
    const t = { ...tel, sensors_present: ALL, sensors_enabled: ALL, sensors_health: ALL & ~0x10000000 };
    expect(tabStates({ ...base, t }).safety).toEqual({ level: "warn", issues: [{ level: "warn", key: "prearm" }] });
    expect(tabStates({ ...base, t, prearmText: "PreArm: Compass not calibrated" }).safety?.issues[0]).toEqual({
      level: "warn",
      key: "prearmMsg",
      vars: { detail: "Compass not calibrated" },
    });
    expect(tabStates({ ...base, t: { ...t, armed: true } }).safety).toBeUndefined();
  });
  it("grades the battery on Alerts with its reading", () => {
    expect(tabStates({ ...base, t: { ...tel, battery_remaining: 20 } }).alerts?.issues[0]).toEqual({ level: "warn", key: "battLow", vars: { pct: "20%", volt: "16.0" } });
    expect(tabStates({ ...base, t: { ...tel, battery_remaining: 5 } }).alerts?.level).toBe("error");
  });
  it("lists the open checklist items and flags crashes", () => {
    const s = tabStates({ ...base, preflight: { complete: false, failing: ["GPS", "Sats", "HDOP", "EKF"] } }).preflight;
    expect(s?.issues[0]).toEqual({ level: "warn", key: "preflightTodo", vars: { count: 4, items: "GPS, Sats, HDOP, …" } });
    expect(tabStates({ ...base, preflight: { complete: true, failing: [] } }).preflight?.level).toBe("ok");
    expect(tabStates({ ...base, crashed: true }).help?.level).toBe("error");
  });
  it("flags video errors, stalls and failed recordings", () => {
    expect(tabStates({ ...base, video: { state: "video.decodeError", detail: "h265", recordFailed: false } }).video?.issues[0].vars).toEqual({ detail: "h265" });
    expect(tabStates({ ...base, video: { state: "video.playing", detail: null, recordFailed: true } }).video?.issues[0].key).toBe("recordFailed");
    expect(tabStates({ ...base, video: { state: "video.stalled", detail: null, recordFailed: false } }).video?.level).toBe("warn");
    expect(tabStates({ ...base, video: { state: "video.off", detail: null, recordFailed: false } }).video).toBeUndefined();
  });
  it("flags log errors and a filling disk", () => {
    expect(tabStates({ ...base, logs: { enabled: false, error: "disk full", freeBytes: 0 } }).logs?.issues[0]).toEqual({ level: "error", key: "logError", vars: { detail: "disk full" } });
    expect(tabStates({ ...base, logs: { enabled: true, error: null, freeBytes: 1e9 } }).logs?.issues[0].vars).toEqual({ free: "954 MB" });
    expect(tabStates({ ...base, logs: { enabled: true, error: null, freeBytes: 1e8 } }).logs?.level).toBe("error");
    expect(tabStates({ ...base, logs: { enabled: false, error: null, freeBytes: 1e8 } }).logs).toBeUndefined();
    expect(tabStates({ ...base, logs: null }).logs).toBeUndefined();
  });
  it("round-trips through the packed form", () => {
    const s = tabStates({ ...base, connected: false, t: null, crashed: true });
    expect(unpackStates(packStates(s))).toEqual(s);
    expect(unpackStates(packStates({}))).toEqual({});
  });
});

describe("helpers", () => {
  it("lists failing sensors", () => {
    expect(failingSensors({ sensors_present: 0x80004, sensors_enabled: 0x80004, sensors_health: 0x4 }).map((s) => s[1])).toEqual(["mag2"]);
  });
  it("formats bytes", () => {
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GB");
    expect(formatBytes(5 * 1024 ** 2)).toBe("5 MB");
  });
});
