import { describe, expect, it } from "vitest";
import { packStates, tabStates, unpackStates, type TabInputs } from "./tabState";

const prefs = { battLowPct: 25, battCritPct: 10, battLowV: 0, battCritV: 0 };
const tel = { armed: false, link_loss_pct: 0, battery_remaining: 80, battery_voltage: 16, sensors_present: 0b111, sensors_enabled: 0b111, sensors_health: 0b111 };
const base: TabInputs = { connected: true, vehicleLost: false, t: tel, preflightDone: null, crashed: false, video: { state: "video.playing", recordFailed: false }, logs: { enabled: true, error: null, freeBytes: 50e9 }, alertPrefs: prefs };

describe("tabStates", () => {
  it("is empty when all is well", () => {
    expect(tabStates(base)).toEqual({});
  });
  it("warns when not connected and errors when the vehicle is lost", () => {
    expect(tabStates({ ...base, connected: false, t: null }).link).toEqual({ level: "warn", reason: "notConnected" });
    expect(tabStates({ ...base, vehicleLost: true }).link?.level).toBe("error");
  });
  it("grades packet loss", () => {
    expect(tabStates({ ...base, t: { ...tel, link_loss_pct: 8 } }).link?.level).toBe("warn");
    expect(tabStates({ ...base, t: { ...tel, link_loss_pct: 40 } }).link?.level).toBe("error");
  });
  it("flags an unhealthy sensor on Safety", () => {
    expect(tabStates({ ...base, t: { ...tel, sensors_health: 0b101 } }).safety).toEqual({ level: "error", reason: "sensorFault" });
    // A sensor that is not enabled does not count.
    expect(tabStates({ ...base, t: { ...tel, sensors_enabled: 0b101, sensors_health: 0b101 } }).safety).toBeUndefined();
  });
  it("grades the battery on Alerts", () => {
    expect(tabStates({ ...base, t: { ...tel, battery_remaining: 20 } }).alerts?.level).toBe("warn");
    expect(tabStates({ ...base, t: { ...tel, battery_remaining: 5 } }).alerts?.level).toBe("error");
  });
  it("shows preflight progress and crashes", () => {
    expect(tabStates({ ...base, preflightDone: false }).preflight?.level).toBe("warn");
    expect(tabStates({ ...base, preflightDone: true }).preflight?.level).toBe("ok");
    expect(tabStates({ ...base, crashed: true }).help?.level).toBe("error");
  });
  it("flags video errors, stalls and failed recordings", () => {
    expect(tabStates({ ...base, video: { state: "video.decodeError", recordFailed: false } }).video?.level).toBe("error");
    expect(tabStates({ ...base, video: { state: "video.playing", recordFailed: true } }).video?.reason).toBe("recordFailed");
    expect(tabStates({ ...base, video: { state: "video.stalled", recordFailed: false } }).video?.level).toBe("warn");
    expect(tabStates({ ...base, video: { state: "video.off", recordFailed: false } }).video).toBeUndefined();
  });
  it("flags log errors and a filling disk", () => {
    expect(tabStates({ ...base, logs: { enabled: false, error: "disk full", freeBytes: 0 } }).logs).toEqual({ level: "error", reason: "logError" });
    expect(tabStates({ ...base, logs: { enabled: true, error: null, freeBytes: 1e9 } }).logs?.level).toBe("warn");
    expect(tabStates({ ...base, logs: { enabled: true, error: null, freeBytes: 1e8 } }).logs?.level).toBe("error");
    // Logging off: free space does not matter.
    expect(tabStates({ ...base, logs: { enabled: false, error: null, freeBytes: 1e8 } }).logs).toBeUndefined();
    expect(tabStates({ ...base, logs: null }).logs).toBeUndefined();
  });
  it("round-trips through the packed form", () => {
    const s = tabStates({ ...base, connected: false, t: null, crashed: true });
    expect(unpackStates(packStates(s))).toEqual(s);
    expect(unpackStates("")).toEqual({});
  });
});
