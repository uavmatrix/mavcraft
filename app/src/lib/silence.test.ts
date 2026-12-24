import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./speech", () => ({ beep: vi.fn(), say: vi.fn(), sayAlert: vi.fn(), sayLine: vi.fn() }));
vi.mock("./windowBridge", () => ({ shareToast: vi.fn() }));

import i18n from "../i18n";
import { LANGUAGES } from "./language";
import { useMessageLog, useMessagePrefs } from "./messageLog";
import { useApp } from "./store";
import { emit } from "./alertsBridge";
import { fire } from "./warnRulesBridge";
import { newRule } from "./warnRules";
import { beep, say, sayAlert } from "./speech";
import { maxMinutes, mayMute, dropFlightSilences, noteArmed, activeSilences, allowed, choices, endFlight, findSilence, isSafety, leftText, silence, silenceKey, unsilence, unsilenceText, SAFETY_MAX_MIN } from "./silence";

const T0 = 1_800_000_000_000;

beforeEach(() => {
  useMessagePrefs.getState().set({ silenced: [], muted: [] });
  useMessageLog.setState({ app: [] });
  useApp.setState({ toasts: [], t: null });
  vi.mocked(beep).mockClear();
  vi.mocked(say).mockClear();
  vi.mocked(sayAlert).mockClear();
});

describe("silenceKey", () => {
  it("ignores numbers, case and spacing", () => {
    expect(silenceKey("Battery critical, 9 percent")).toBe(silenceKey("battery  critical, 8 percent"));
    expect(silenceKey("PreArm: Compass offsets too high 612.5")).toBe(silenceKey("PreArm: Compass offsets too high 640"));
    expect(silenceKey("Abnormal heading, check yaw angle!")).not.toBe(silenceKey("Abnormal heading"));
  });
});

describe("safety alarms", () => {
  it("include MavCraft's own low battery alert in every language", async () => {
    const lng = i18n.language;
    for (const { code } of LANGUAGES) {
      await i18n.changeLanguage(code);
      expect(isSafety(4, i18n.t("alerts.say.batteryLowPct", { pct: 28 })), code).toBe(true);
      expect(isSafety(4, i18n.t("alerts.say.batteryLowVolts", { volts: "21.3" })), code).toBe(true);
      expect(isSafety(4, i18n.t("alerts.say.gpsLost")), code).toBe(false);
    }
    // In flight it pops up in Norwegian too when only critical messages do.
    await i18n.changeLanguage("nb");
    useMessagePrefs.getState().set({ popupFrom: "critical" });
    noteArmed(new Map(), [{ sysid: 1, armed: true }] as never);
    useApp.setState({ t: { sysid: 1, armed: true } as never });
    emit({ id: "battery", level: "warn", key: "batteryLowPct", vars: { pct: 28 }, toast: true });
    expect(useApp.getState().toasts.map((x) => x.text)).toEqual(["Lavt batteri, 28 prosent"]);
    useMessagePrefs.getState().set({ popupFrom: "info" });
    noteArmed(new Map([[1, true]]), []);
    await i18n.changeLanguage(lng);
  });

  it("are emergency/alert severity or failsafe-like texts", () => {
    expect(isSafety(1, "Something")).toBe(true);
    expect(isSafety(2, "Something")).toBe(false);
    expect(isSafety(4, "Radio Failsafe")).toBe(true);
    expect(isSafety(3, "Battery critical, 0 percent")).toBe(true);
    expect(isSafety(6, "Fence breached")).toBe(true);
    expect(isSafety(4, "PreArm: RC not calibrated")).toBe(false);
  });

  it("treat the yaw-check bench nag as an ordinary warning, whatever its severity", () => {
    expect(isSafety(0, "Abnormal heading, check yaw angle!")).toBe(false);
    expect(isSafety(1, "Abnormal heading, check yaw angle!")).toBe(false);
    expect(maxMinutes(0, "Abnormal heading, check yaw angle!", true)).toBe(Infinity);
  });

  it("offer 1 to 60 minutes and this flight to every message while disarmed", () => {
    const opts = (max: number) => choices(max).map((c) => ("flight" in c ? "flight" : c.min));
    const all = [1, 5, 15, 30, 60, "flight"];
    expect(opts(maxMinutes(4, "PreArm: RC not calibrated"))).toEqual(all);
    expect(opts(maxMinutes(1, "Something", false))).toEqual(all);
    expect(opts(maxMinutes(4, "Radio Failsafe", false))).toEqual(all);
    expect(opts(maxMinutes(2, "Gyro inconsistent", true))).toEqual(all);
  });

  it("only get short silences while armed, never 'this flight'", () => {
    const opts = (max: number) => choices(max).map((c) => ("flight" in c ? "flight" : c.min));
    expect(opts(maxMinutes(1, "Something", true))).toEqual([1, SAFETY_MAX_MIN]);
    expect(opts(maxMinutes(4, "Radio Failsafe", true))).toEqual([1, SAFETY_MAX_MIN]);
    expect(allowed({ min: 60 }, SAFETY_MAX_MIN)).toBe(false);
    expect(allowed({ flight: true }, SAFETY_MAX_MIN)).toBe(false);
    expect(silence("Radio Failsafe", 1, 4, { min: 60 }, T0, true)).toBeNull();
    expect(silence("Radio Failsafe", 1, 4, { min: 5 }, T0, true)?.safety).toBe(true);
    expect(silence("Radio Failsafe", 1, 4, { min: 5 }, T0, true)?.untilArmed).toBeUndefined();
  });

  it("silenced on the bench come back when that vehicle arms", () => {
    const s = silence("Radio Failsafe", 1, 4, { min: 60 }, T0, false);
    expect(s?.untilArmed).toBe(true);
    silence("Radio Failsafe", 2, 4, { min: 60 }, T0, false);
    silence("PreArm: RC not calibrated", 1, 4, { min: 60 }, T0, false);
    let m = noteArmed(new Map(), [{ sysid: 1, armed: false }, { sysid: 2, armed: false }], T0);
    expect(activeSilences(T0 + 1000)).toHaveLength(3);
    m = noteArmed(m, [{ sysid: 1, armed: true }, { sysid: 2, armed: false }], T0 + 1000);
    expect(findSilence("Radio Failsafe", 1, T0 + 2000)).toBeUndefined();
    expect(findSilence("Radio Failsafe", 2, T0 + 2000)).toBeTruthy();
    expect(findSilence("PreArm: RC not calibrated", 1, T0 + 2000)).toBeTruthy();
    noteArmed(m, [{ sysid: 1, armed: false }, { sysid: 2, armed: false }], T0 + 3000);
  });
});

describe("pop-ups turned off", () => {
  it("still show a safety alarm from an armed vehicle", () => {
    useMessagePrefs.getState().set({ autopilotPopupFrom: "off", popupFrom: "off" });
    noteArmed(new Map(), [{ sysid: 7, armed: false }], T0);
    useApp.getState().toast("error", "Abnormal heading, check yaw angle!", { source: "autopilot", popupFrom: "off", sysid: 7, severity: 1 });
    useApp.getState().toast("error", "Radio Failsafe", { source: "autopilot", popupFrom: "off", sysid: 7, severity: 2 });
    expect(useApp.getState().toasts).toHaveLength(0);
    noteArmed(new Map(), [{ sysid: 7, armed: true }], T0);
    useApp.getState().toast("error", "Abnormal heading, check yaw angle!", { source: "autopilot", popupFrom: "off", sysid: 7, severity: 1 });
    useApp.getState().toast("error", "Radio Failsafe", { source: "autopilot", popupFrom: "off", sysid: 7, severity: 2 });
    expect(useApp.getState().toasts.map((x) => x.raw)).toEqual(["Radio Failsafe"]);
    expect(useApp.getState().toasts[0].autopilot).toBe(true);
    noteArmed(new Map(), [{ sysid: 7, armed: false }], T0);
    useMessagePrefs.getState().set({ autopilotPopupFrom: "critical", popupFrom: "info" });
  });
});

describe("silence", () => {
  it("covers that text from that vehicle until the time is up", () => {
    silence("Abnormal heading, check yaw angle!", 3, 3, { min: 5 }, T0);
    expect(findSilence("Abnormal heading, check yaw angle!", 3, T0 + 60_000)).toBeTruthy();
    expect(findSilence("Abnormal heading, check yaw angle!", 4, T0 + 60_000)).toBeUndefined();
    expect(findSilence("Abnormal heading, check yaw angle!", 3, T0 + 5 * 60_000 + 1)).toBeUndefined();
  });

  it("from no vehicle covers every vehicle", () => {
    silence("Timed out: log list", null, 3, { min: 1 }, T0);
    expect(findSilence("Timed out: log list", 7, T0 + 1000)).toBeTruthy();
  });

  it("replaces an earlier silence of the same text, and unsilence ends it", () => {
    silence("PreArm: Gyros inconsistent", 1, 4, { min: 1 }, T0);
    silence("PreArm: Gyros inconsistent", 1, 4, { min: 15 }, T0);
    expect(activeSilences(T0)).toHaveLength(1);
    expect(activeSilences(T0)[0].until).toBe(T0 + 15 * 60_000);
    unsilence({ text: "PreArm: Gyros inconsistent", sysid: 1 }, T0);
    expect(activeSilences(T0)).toHaveLength(0);
  });

  it("a row's Unsilence also ends an all-vehicles silence", () => {
    silence("EKF3 IMU0 is using GPS", null, 6, { min: 15 }, T0);
    unsilenceText("EKF3 IMU0 is using GPS", 2, T0);
    expect(activeSilences(T0)).toHaveLength(0);
  });

  it("'this flight' ends when that vehicle disarms", () => {
    silence("Vibration high", 2, 4, { flight: true }, T0);
    silence("GPS 2: detected", 2, 6, { min: 15 }, T0);
    endFlight(3, T0 + 1000);
    expect(activeSilences(T0 + 1000)).toHaveLength(2);
    endFlight(2, T0 + 1000);
    expect(activeSilences(T0 + 1000).map((s) => s.text)).toEqual(["GPS 2: detected"]);
  });

  it("'this flight' ends when any fleet vehicle disarms, not only the active one", () => {
    silence("Vibration high", 5, 4, { flight: true }, T0);
    let m = noteArmed(new Map(), [{ sysid: 1, armed: true }, { sysid: 5, armed: true }], T0);
    m = noteArmed(m, [{ sysid: 1, armed: true }, { sysid: 5, armed: true }], T0);
    expect(activeSilences(T0)).toHaveLength(1);
    noteArmed(m, [{ sysid: 1, armed: true }, { sysid: 5, armed: false }], T0);
    expect(activeSilences(T0)).toHaveLength(0);
  });

  it("'this flight' ends when a vehicle comes back disarmed after dropping out", () => {
    silence("Vibration high", 5, 4, { flight: true }, T0);
    let m = noteArmed(new Map(), [{ sysid: 5, armed: true }], T0);
    m = noteArmed(m, [], T0);
    expect(activeSilences(T0)).toHaveLength(1);
    noteArmed(m, [{ sysid: 5, armed: false }], T0);
    expect(activeSilences(T0)).toHaveLength(0);
  });

  it("'this flight' silences don't carry over a restart", () => {
    silence("Vibration high", 5, 4, { flight: true }, T0);
    silence("GPS 2: detected", 5, 6, { min: 15 }, T0);
    dropFlightSilences(T0);
    expect(activeSilences(T0).map((s) => s.text)).toEqual(["GPS 2: detected"]);
  });

  it("shows time left", () => {
    expect(leftText(42_000)).toBe("42 s");
    expect(leftText(4 * 60_000 + 1)).toBe("5 min");
    expect(leftText(65 * 60_000)).toBe("1 h 5 min");
  });
});

describe("silenced messages", () => {
  it("don't pop up but are still listed", () => {
    silence("Abnormal heading, check yaw angle!", 3, 3, { min: 5 });
    useApp.getState().toast("error", "DF3: Abnormal heading, check yaw angle!", { raw: "Abnormal heading, check yaw angle!", sysid: 3, source: "autopilot" });
    expect(useApp.getState().toasts).toHaveLength(0);
    // Another vehicle's copy still pops up.
    useApp.getState().toast("error", "DF4: Abnormal heading, check yaw angle!", { raw: "Abnormal heading, check yaw angle!", sysid: 4 });
    expect(useApp.getState().toasts).toHaveLength(1);
    expect(useApp.getState().toasts[0]).toMatchObject({ raw: "Abnormal heading, check yaw angle!", sysid: 4, severity: 3 });
  });

  it("app errors are logged while silenced", () => {
    silence("Timed out: log list", null, 3, { min: 1 });
    useApp.getState().toast("error", "Timed out: log list");
    expect(useApp.getState().toasts).toHaveLength(0);
    expect(useMessageLog.getState().app.map((i) => i.text)).toEqual(["Timed out: log list"]);
  });

  it("alerts don't beep or speak or pop up, and stay silenced as the number changes", () => {
    silence("Battery critical, 9 percent", null, 3, { min: 5 });
    emit({ id: "battery", level: "crit", key: "batteryCritPct", vars: { pct: 8 }, toast: true } as never);
    expect(beep).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    expect(sayAlert).not.toHaveBeenCalled();
    expect(useApp.getState().toasts).toHaveLength(0);
    expect(useMessageLog.getState().app.map((i) => i.text)).toEqual(["Battery critical, 8 percent"]);
  });

  it("a muted alert isn't spoken either, but still listed", () => {
    useMessagePrefs.getState().set({ muted: ["GPS fix lost"] });
    emit({ id: "gps", level: "warn", key: "gpsLost", toast: true });
    expect(beep).not.toHaveBeenCalled();
    expect(sayAlert).not.toHaveBeenCalled();
    expect(useApp.getState().toasts).toHaveLength(0);
    expect(useMessageLog.getState().app.map((i) => i.text)).toEqual(["GPS fix lost"]);
  });

  it("critical alerts are safety alarms in any language (severity 1)", () => {
    emit({ id: "battery", level: "crit", key: "batteryCritPct", vars: { pct: 8 }, toast: true } as never);
    expect(useMessageLog.getState().app[0].severity).toBe(1);
    expect(useApp.getState().toasts[0].severity).toBe(1);
    expect(maxMinutes(1, "Akku kritisch, 8 Prozent", true)).toBe(SAFETY_MAX_MIN);
  });

  it("critical warning rules keep their severity, and match without the vehicle name", () => {
    const rule = newRule({ key: "battery_current", cmp: "gt", value: 60, text: "Current high", severity: "crit", vehicle: 7 } as never);
    fire({ rule, sysid: 7, value: 70, repeat: false });
    const it = useMessageLog.getState().app[0];
    expect(it.severity).toBe(2);
    expect(it.raw).toBe("Current high");
    expect(useApp.getState().toasts[0]).toMatchObject({ raw: "Current high", sysid: 7, severity: 2 });
    silence("Current high", 7, 2, { min: 5 });
    useApp.setState({ toasts: [] });
    fire({ rule, sysid: 7, value: 71, repeat: true });
    expect(useApp.getState().toasts).toHaveLength(0);
  });

  it("a rule muted by its own words (from the menu) stays quiet with a vehicle name in front", () => {
    const rule = newRule({ key: "battery_current", cmp: "gt", value: 60, text: "Amps high", severity: "warn", vehicle: 7 } as never);
    useMessagePrefs.getState().set({ muted: ["Amps high"] });
    fire({ rule, sysid: 7, value: 70, repeat: false });
    expect(beep).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    expect(useApp.getState().toasts).toHaveLength(0);
  });

  it("warning rules don't beep, speak or pop up, but are listed", () => {
    const rule = newRule({ key: "battery_current", cmp: "gt", value: 60, text: "Current high", severity: "warn" });
    silence("Current high", 1, 4, { min: 5 });
    fire({ rule, sysid: 1, value: 70, repeat: false });
    expect(beep).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    expect(useApp.getState().toasts).toHaveLength(0);
    expect(useMessageLog.getState().app.map((i) => i.text)).toEqual(["Current high"]);
  });
});

describe("armed state in a pop-out", () => {
  it("comes from the active vehicle's telemetry when the window has no fleet list", async () => {
    const { watchArmed } = await import("./armedWatch");
    const { isArmed } = await import("./silence");
    const off = watchArmed();
    useApp.setState({ t: { sysid: 42, armed: true } as never });
    expect(isArmed(42)).toBe(true);
    expect(maxMinutes(4, "Radio Failsafe", isArmed(42))).toBe(SAFETY_MAX_MIN);
    useApp.setState({ t: { sysid: 42, armed: false } as never });
    expect(isArmed(42)).toBe(false);
    off();
    useApp.setState({ t: null });
  });
});

describe("muting for good", () => {
  it("is never offered for a safety alarm, in the menu or in the Messages panel", () => {
    expect(mayMute(2, "GPS Glitch or Compass error", false)).toBe(false);
    expect(mayMute(1, "Something", false)).toBe(false);
    expect(mayMute(6, "Mission: 3 WP", false)).toBe(true);
    // Muted by an older version: it can still be undone.
    expect(mayMute(2, "GPS Glitch or Compass error", true)).toBe(true);
  });
});
