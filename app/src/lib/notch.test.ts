import { describe, expect, it } from "vitest";
import {
  loggingNeedsReboot,
  markLoggingReboot,
  axisOf,
  harmonicsOf,
  loggingPlan,
  MODE,
  notchMarks,
  vehicleNotch,
  withDraft,
  withField,
  writePlan,
  type NotchParams,
} from "./notch";

const draft: NotchParams = {
  enable: true,
  mode: MODE.throttle,
  freq: 150,
  bw: 75,
  att: 40,
  ref: 0.4,
  hmncs: 3,
  opts: 0,
  fm_rat: 1,
};

const p = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

describe("notch write plan", () => {
  it("needs the notch turned on before its settings exist", () => {
    const params = p({ INS_HNTCH_ENABLE: 0 });
    expect(writePlan(draft, params)).toEqual({ step: "enable", values: [["INS_HNTCH_ENABLE", 1]] });
  });
  it("writes only what differs, ENABLE first", () => {
    const params = p({
      INS_HNTCH_ENABLE: 0,
      INS_HNTCH_MODE: 1,
      INS_HNTCH_FREQ: 80,
      INS_HNTCH_BW: 40,
      INS_HNTCH_ATT: 40,
      INS_HNTCH_REF: 0,
      INS_HNTCH_HMNCS: 3,
    });
    const plan = writePlan(draft, params);
    expect(plan.step).toBe("values");
    expect(plan.values).toEqual([
      ["INS_HNTCH_ENABLE", 1],
      ["INS_HNTCH_FREQ", 150],
      ["INS_HNTCH_BW", 75],
      ["INS_HNTCH_REF", 0.4],
    ]);
  });
  it("is done when the vehicle has the settings", () => {
    const params = p({
      INS_HNTCH_ENABLE: 1,
      INS_HNTCH_MODE: 1,
      INS_HNTCH_FREQ: 150,
      INS_HNTCH_BW: 75,
      INS_HNTCH_ATT: 40,
      INS_HNTCH_REF: 0.4,
      INS_HNTCH_HMNCS: 3,
    });
    expect(writePlan(draft, params).step).toBe("done");
    expect(vehicleNotch(params)).toMatchObject({ enable: true, freq: 150, ref: 0.4 });
  });
  it("has nothing to write on a vehicle without a notch", () => {
    expect(writePlan(draft, p({ ATC_RAT_RLL_P: 0.1 })).step).toBe("none");
    expect(vehicleNotch(p({}))).toBeUndefined();
  });
});

describe("batch logging", () => {
  it("asks for IMU 1 before and after the filters", () => {
    expect(loggingPlan(p({ INS_LOG_BAT_MASK: 0, INS_LOG_BAT_OPT: 0 }))).toEqual([
      ["INS_LOG_BAT_MASK", 1],
      ["INS_LOG_BAT_OPT", 4],
    ]);
  });
  it("keeps a mask that already logs an IMU", () => {
    expect(loggingPlan(p({ INS_LOG_BAT_MASK: 3, INS_LOG_BAT_OPT: 4 }))).toEqual([]);
  });
});

describe("notch marks", () => {
  const a = { points: [], suggestion: null };
  it("puts each harmonic at a multiple, bandwidth scaled", () => {
    const m = notchMarks({ ...draft, mode: MODE.fixed, hmncs: 0b101 }, a);
    expect(m).toEqual([
      { h: 1, hz: 150, bw: 75 },
      { h: 3, hz: 450, bw: 225 },
    ]);
  });
  it("follows throttle to the hover point", () => {
    const pts = [0.3, 0.4, 0.5].map((throttle) => ({ t: 0, throttle, peak_hz: 1, amp: 1, clear: true }));
    const m = notchMarks({ ...draft, freq: 100, ref: 0.1, hmncs: 1 }, { points: pts, suggestion: null });
    expect(m[0].hz).toBeCloseTo(200);
  });
  it("follows ESC telemetry", () => {
    const pts = [120, 130, 140].map((esc_hz) => ({ t: 0, esc_hz, peak_hz: 1, amp: 1, clear: true }));
    const m = notchMarks({ ...draft, mode: MODE.esc, freq: 100, ref: 1, hmncs: 1 }, { points: pts, suggestion: null });
    expect(m[0].hz).toBe(130);
  });
  it("shows nothing when off", () => {
    expect(notchMarks({ ...draft, enable: false }, a)).toEqual([]);
  });
});

describe("helpers", () => {
  it("harmonics from the bitmask", () => {
    expect(harmonicsOf(0b1011)).toEqual([1, 2, 4]);
  });
  it("roll and pitch together", () => {
    expect(axisOf({ x: [1, 3], y: [3, 5], z: [9, 9] }, "rp")).toEqual([2, 4]);
    expect(axisOf({ x: [1], y: [2], z: [3] }, "z")).toEqual([3]);
  });
  it("edits a field", () => {
    expect(withField(draft, "ENABLE", 0).enable).toBe(false);
    expect(withField(draft, "HMNCS", 7.2).hmncs).toBe(7);
  });
  it("replaces notch 1 and keeps notch 2", () => {
    const set = { gyro_lpf: 20, notches: [{ ...draft, enable: false }, { ...draft, freq: 60 }] };
    const out = withDraft(set, draft);
    expect(out.notches[0]).toBe(draft);
    expect(out.notches[1].freq).toBe(60);
  });
});

describe("loggingNeedsReboot", () => {
  it("offers a reboot once the logging values written from the page are on the vehicle", () => {
    expect(loggingNeedsReboot([1], 1, [], true)).toBe(true);
    expect(loggingNeedsReboot([2, 1], 1, [], true)).toBe(true);
  });
  it("not while values are left to write, for another drone, or when nothing was set up here", () => {
    expect(loggingNeedsReboot([1], 1, [["INS_LOG_BAT_MASK", 1]], true)).toBe(false);
    expect(loggingNeedsReboot([1], 2, [], true)).toBe(false);
    expect(loggingNeedsReboot([], 1, [], true)).toBe(false);
    expect(loggingNeedsReboot([1], undefined, [], true)).toBe(false);
    expect(loggingNeedsReboot([1], 1, [], false)).toBe(false);
  });
});

describe("markLoggingReboot", () => {
  it("keeps one entry per drone: setting up B leaves A waiting", () => {
    let l = markLoggingReboot([], 1, true);
    l = markLoggingReboot(l, 2, true);
    expect(markLoggingReboot(l, 2, true)).toBe(l);
    expect(l).toEqual([1, 2]);
    // B reboots: A still waits.
    expect(markLoggingReboot(l, 2, false)).toEqual([1]);
  });
  it("changes nothing for an unknown drone or one not waiting", () => {
    const l = [1];
    expect(markLoggingReboot(l, undefined, true)).toBe(l);
    expect(markLoggingReboot(l, 3, false)).toBe(l);
  });
});
