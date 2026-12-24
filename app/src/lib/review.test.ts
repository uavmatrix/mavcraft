import { LANGUAGES } from "./language";
import { describe, expect, it } from "vitest";
import {
  availablePresets,
  eventSeverity,
  fmtLogTime,
  nearestOnTrack,
  niceTicks,
  panView,
  presetFields,
  rangeOf,
  timeTicks,
  trackAt,
  valueAt,
  useReview,
  withColors,
  withGaps,
  zoomBackStep,
  zoomGesture,
  zoomRange,
  zoomReset,
  zoomTo,
  zoomView,
  type LogInfo,
  photoError,
} from "./review";

const msgs: Pick<LogInfo, "messages"> = {
  messages: [
    { key: "ATT", name: "ATT", fields: [{ name: "Roll" }, { name: "Pitch" }, { name: "DesRoll" }], count: 10, rate_hz: 10 },
    { key: "VIBE[1]", name: "VIBE", instance: 1, fields: [{ name: "VibeZ" }], count: 10, rate_hz: 10 },
    { key: "VIBE[0]", name: "VIBE", instance: 0, fields: [{ name: "VibeX" }, { name: "VibeZ" }], count: 10, rate_hz: 10 },
    { key: "battery_status", name: "battery_status", fields: [{ name: "voltage_v", unit: "V" }], count: 10, rate_hz: 1 },
  ],
};

describe("review", () => {
  it("formats log time", () => {
    expect(fmtLogTime(0)).toBe("0:00");
    expect(fmtLogTime(65)).toBe("1:05");
    expect(fmtLogTime(3903)).toBe("1:05:03");
    expect(fmtLogTime(7.46, true)).toBe("0:07.5");
  });

  it("picks preset fields that exist, first instance", () => {
    expect(presetFields(msgs, "attitude").map((f) => f.field)).toEqual(["Roll", "DesRoll", "Pitch"]);
    expect(presetFields(msgs, "vibration")).toEqual([
      { key: "VIBE[0]", field: "VibeX", axis: "left" },
      { key: "VIBE[0]", field: "VibeZ", axis: "left" },
    ]);
    expect(presetFields(msgs, "battery")).toEqual([{ key: "battery_status", field: "voltage_v", axis: "left" }]);
    expect(availablePresets(msgs)).toEqual(["attitude", "vibration", "battery"]);
  });

  it("graphs PX4 attitude in degrees, height upwards and motors on one scale", () => {
    const msg = (name: string, ...fields: string[]) => ({ key: name, name, fields: fields.map((f) => ({ name: f })), count: 10, rate_hz: 10 });
    const px4 = {
      messages: [
        msg("vehicle_attitude", "timestamp_sample", "q[0]", "q[1]", "q[2]", "q[3]", "roll", "pitch", "yaw"),
        msg("vehicle_attitude_setpoint", "q_d[0]", "q_d[1]", "q_d[2]", "q_d[3]", "roll", "pitch", "yaw"),
        msg("vehicle_local_position", "x", "y", "z"),
        msg("vehicle_global_position", "lat", "lon", "alt"),
        msg("actuator_outputs", "output[0]"),
        msg("actuator_motors", "control[0]"),
      ],
    };
    const lines = (id: string, info: Pick<LogInfo, "messages"> = px4) => presetFields(info, id).map((f) => `${f.key}.${f.field}`);
    expect(lines("attitude")).toEqual(["vehicle_attitude.roll", "vehicle_attitude_setpoint.roll", "vehicle_attitude.pitch", "vehicle_attitude_setpoint.pitch"]);
    expect(lines("altitude")).toEqual(["vehicle_global_position.alt"]);
    expect(lines("motors")).toEqual(["actuator_motors.control[0]"]);
    // ArduPlane: CTUN is there, but its height is in TECS.
    expect(lines("altitude", { messages: [msg("CTUN", "NavRoll", "ThO"), msg("TECS", "h", "dh", "hdem")] })).toEqual(["TECS.h", "TECS.hdem"]);
  });

  it("gives each line its own colour", () => {
    const p = withColors(presetFields(msgs, "attitude"));
    expect(new Set(p.map((x) => x.color)).size).toBe(3);
    // Adding an already graphed field does nothing.
    expect(withColors([{ key: "ATT", field: "Roll", axis: "left" }], p)).toHaveLength(3);
  });

  it("makes round ticks", () => {
    expect(niceTicks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks(-0.3, 0.3, 3)).toEqual([-0.2, 0, 0.2]);
    expect(timeTicks(0, 600, 8)).toEqual([0, 120, 240, 360, 480, 600]);
  });

  it("zooms and pans inside the log", () => {
    expect(zoomView([0, 100], 50, 0.5, 100)).toEqual([25, 75]);
    expect(zoomView([0, 100], 0, 0.5, 100)).toEqual([0, 50]);
    expect(zoomView([0, 100], 50, 10, 100)).toEqual([0, 100]);
    expect(panView([10, 20], -50, 100)).toEqual([0, 10]);
    expect(panView([10, 20], 500, 100)).toEqual([90, 100]);
  });

  it("leaves a gap where a sample has no value", () => {
    const [s, none] = withGaps(JSON.parse('[{"t":[0,1,2],"v":[5,null,6],"raw":3},null]'));
    expect(s!.v).toEqual([5, NaN, 6]);
    expect(rangeOf([s], 0, 2)![0]).toBeGreaterThan(4);
    expect(none).toBeNull();
  });

  it("reads values and ranges", () => {
    const s = { t: [0, 1, 2, 3], v: [5, NaN, -1, 9], raw: 4 };
    expect(valueAt(s, 2.5)).toBe(-1);
    expect(valueAt(s, -1)).toBeNull();
    const r = rangeOf([s], 0, 2)!;
    expect(r[0]).toBeLessThan(-1);
    expect(r[1]).toBeGreaterThan(5);
    expect(rangeOf([s], 10, 20)).toBeNull();
  });

  it("finds places on the track", () => {
    const tr = { t: [0, 10, 20], lat: [59, 59.001, 59.002], lon: [10, 10, 10], alt: [0, 0, 0] };
    expect(nearestOnTrack(tr, 59.00098, 10.0001)).toBe(10);
    expect(trackAt(tr, 5)).toEqual([59.0005, 10]);
    expect(trackAt(tr, 30)).toBeNull();
  });

  it("rates events", () => {
    expect(eventSeverity({ kind: "error", t: 0, subsys: 6, code: 1 })).toBe(2);
    expect(eventSeverity({ kind: "error", t: 0, subsys: 6, code: 0 })).toBe(0);
    expect(eventSeverity({ kind: "text", t: 0, level: 4, text: "" })).toBe(1);
    expect(eventSeverity({ kind: "armed", t: 0 })).toBe(0);
  });
});

describe("review strings", () => {
  const files = import.meta.glob<{ default: Record<string, unknown> }>("../locales/*/review.json", { eager: true });
  const flat = (o: Record<string, unknown>, p = ""): Record<string, string> =>
    Object.fromEntries(Object.entries(o).flatMap(([k, v]) => (typeof v === "object" && v ? Object.entries(flat(v as Record<string, unknown>, `${p}${k}.`)) : [[`${p}${k}`, String(v)]])));
  const load = (l: string) => flat(files[`../locales/${l}/review.json`].default);
  const base = (k: string) => k.replace(/_(zero|one|two|few|many|other)$/, "");
  const en = load("en");
  const langs = Object.keys(files)
    .map((f) => f.split("/")[2])
    .filter((l) => l !== "en");

  it("every language has every string, with the same placeholders", () => {
    expect(langs).toHaveLength(LANGUAGES.length - 1);
    for (const l of langs) {
      const x = load(l);
      const keys = new Set(Object.keys(x).map(base));
      for (const k of Object.keys(en)) expect(keys.has(base(k)), `${l} ${k}`).toBe(true);
      for (const k of Object.keys(x)) expect(Object.keys(en).some((e) => base(e) === base(k)), `${l} extra ${k}`).toBe(true);
      for (const [k, v] of Object.entries(x)) {
        const enKey = Object.keys(en).find((e) => base(e) === base(k) && e.endsWith("_other")) ?? Object.keys(en).find((e) => base(e) === base(k))!;
        const want = new Set((en[enKey].match(/\{\{\w+\}\}/g) ?? []).filter((p) => p !== "{{count}}"));
        for (const p of want) expect(v.includes(p), `${l} ${k} lacks ${p}`).toBe(true);
      }
    }
  });
});

describe("zoom history", () => {
  const fresh = () => useReview.getState().set({ info: { duration_s: 100 } as LogInfo, view: [0, 100], yZoom: { left: null, right: null }, zoomBack: [] });
  it("goes back through zooms and resets", () => {
    fresh();
    zoomTo({ view: [10, 20] });
    zoomTo({ yZoom: { left: [0, 1], right: null } });
    expect(useReview.getState().zoomBack.length).toBe(2);
    expect(zoomBackStep()).toBe(true);
    expect(useReview.getState().yZoom.left).toBeNull();
    expect(useReview.getState().view).toEqual([10, 20]);
    zoomReset();
    expect(useReview.getState().view).toEqual([0, 100]);
    expect(zoomBackStep()).toBe(true);
    expect(useReview.getState().view).toEqual([10, 20]);
  });
  it("starts a new step after Back even within a wheel run", () => {
    fresh();
    zoomGesture();
    useReview.getState().set({ view: [10, 90] });
    expect(zoomBackStep()).toBe(true);
    zoomGesture();
    useReview.getState().set({ view: [20, 80] });
    expect(useReview.getState().zoomBack.length).toBe(1);
  });
  it("zooms a value range around a point", () => {
    expect(zoomRange([0, 10], 5, 0.5)).toEqual([2.5, 7.5]);
    expect(zoomRange([0, 10], 0, 2)).toEqual([0, 20]);
  });
});

describe("photos that weren't written", () => {
  it("say why in words, for each reason the core gives", () => {
    for (const r of ["notJpeg", "badExif", "exifTooBig"]) expect(photoError(r), r).toMatch(/ /);
    // A system error stays as it came.
    expect(photoError("No space left on device (os error 28)")).toBe("No space left on device (os error 28)");
    expect(photoError("constructor")).toBe("constructor");
  });
});
