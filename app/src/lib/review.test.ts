import { LANGUAGES } from "./language";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  anyYZoom,
  api,
  availablePresets,
  CALC,
  changeText,
  cutName,
  eventText,
  fmtParam,
  formulaErrorText,
  insertInFormula,
  joinPanes,
  keepFormula,
  movePane,
  openFormula,
  openLog,
  closeFormula,
  packPanes,
  panesMoved,
  paneCount,
  paneZoom,
  parseLogTime,
  plotFormula,
  plotName,
  splitPanes,
  toggleField,
  useFormulaBar,
  useReviewPrefs,
  withPaneZoom,
  type Plotted,
  type YZoom,
  eventSeverity,
  eventText,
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
import { useApp } from "./store";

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

  it("never writes 60 seconds, and reads back what it wrote", () => {
    expect(fmtLogTime(59.94, true)).toBe("0:59.9");
    expect(fmtLogTime(59.96, true)).toBe("1:00.0");
    expect(fmtLogTime(179.97, true)).toBe("3:00.0");
    expect(fmtLogTime(3599.99, true)).toBe("1:00:00.0");
    expect(fmtLogTime(-59.96, true)).toBe("-1:00.0");
    for (let s = 0; s < 7300; s += 0.37) expect(parseLogTime(fmtLogTime(s, true)), String(s)).toBeCloseTo(Math.round(s * 10) / 10, 6);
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

  it("graphs the outputs the motors are on", () => {
    const msg = (name: string, ...fields: string[]) => ({ key: name, name, fields: fields.map((f) => ({ name: f })), count: 10, rate_hz: 10 });
    const eight = [1, 2, 3, 4, 5, 6, 7, 8];
    const lines = (m: ReturnType<typeof msg>, motors: number[]) => presetFields({ messages: [m], motors }, "motors").map((f) => f.field);
    const rcou = msg("RCOU", ...eight.map((n) => `C${n}`));
    // A QuadPlane: its lift motors, then the throttle, not the ailerons and rudder.
    expect(lines(rcou, [5, 6, 7, 8, 3])).toEqual(["C5", "C6", "C7", "C8", "C3"]);
    // All six of a hexacopter.
    expect(lines(msg("actuator_motors", ...eight.map((n) => `control[${n - 1}]`)), [1, 2, 3, 4, 5, 6])).toHaveLength(6);
    expect(lines(msg("SERVO_OUTPUT_RAW", ...eight.map((n) => `servo${n}_raw`)), [5, 6])).toEqual(["servo5_raw", "servo6_raw"]);
    // An octocopter on outputs 9 to 16: the last two are in another message.
    const both = { messages: [msg("RCOU", "C9", "C10", "C11", "C12", "C13", "C14"), msg("RCO2", "C15", "C16")], motors: [9, 10, 11, 12, 13, 14, 15, 16] };
    expect(presetFields(both, "motors").map((f) => `${f.key}.${f.field}`).slice(5)).toEqual(["RCOU.C14", "RCO2.C15", "RCO2.C16"]);
    // Not known, or outputs this log doesn't have: the first four, as before.
    expect(lines(rcou, [])).toEqual(["C1", "C2", "C3", "C4"]);
    expect(lines(rcou, [15, 16])).toEqual(["C1", "C2", "C3", "C4"]);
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
    // Back to EKF core 0: the code is the core, not "cleared".
    const lane = { kind: "error", t: 0, subsys: 24, code: 0 } as const;
    expect(eventSeverity(lane)).toBe(2);
    expect(eventText(lane)).toBe("EKF switched to core 0");
    expect(eventText({ ...lane, subsys: 6 })).toBe("Battery failsafe cleared");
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
  const fresh = () => useReview.getState().set({ info: { duration_s: 100 } as LogInfo, view: [0, 100], yZoom: [], zoomBack: [] });
  it("goes back through zooms and resets", () => {
    fresh();
    zoomTo({ view: [10, 20] });
    zoomTo({ yZoom: [{ left: [0, 1], right: null }] });
    expect(useReview.getState().zoomBack.length).toBe(2);
    expect(zoomBackStep()).toBe(true);
    expect(anyYZoom(useReview.getState().yZoom)).toBe(false);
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
  it("keeps the value zoom of each stacked graph apart", () => {
    fresh();
    const z = withPaneZoom([], 1, { right: [0, 5] });
    expect(z).toEqual([
      { left: null, right: null },
      { left: null, right: [0, 5] },
    ]);
    expect(paneZoom(z, 0).right).toBeNull();
    expect(paneZoom(z, 3)).toEqual({ left: null, right: null });
    zoomTo({ yZoom: z });
    // The same zoom again is no new step for Back, however the untouched graphs are written.
    zoomTo({ yZoom: [...z, { left: null, right: null }] });
    expect(useReview.getState().zoomBack.length).toBe(1);
    zoomTo({ yZoom: withPaneZoom(z, 1, { right: [0, 6] }) });
    expect(useReview.getState().zoomBack.length).toBe(2);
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

describe("stacked graphs", () => {
  const line = (field: string, pane?: number, key = "ATT"): Plotted => ({ key, field, axis: "left", color: "#fff", pane });
  const panes = (list: Plotted[]) => list.map((p) => p.pane ?? 0);

  it("counts the graphs and closes the gap an emptied one leaves", () => {
    expect(paneCount([])).toBe(1);
    expect(paneCount([line("Roll"), line("Pitch", 2)])).toBe(3);
    expect(panes(packPanes([line("Roll"), line("Pitch", 2), line("Yaw", 3)]))).toEqual([0, 1, 2]);
    const tidy = [line("Roll"), line("Pitch", 1)];
    expect(packPanes(tidy)).toBe(tidy);
  });

  it("moves a line one graph down, opens a new graph under the last, and comes back to the top", () => {
    const [a, b] = [line("Roll"), line("Pitch")];
    let list = movePane([a, b], b);
    expect(panes(list)).toEqual([0, 1]);
    // Alone in the last graph: back to the top instead of an empty graph in between.
    list = movePane(list, list[1]);
    expect(panes(list)).toEqual([0, 0]);
    // The upper graph empties when its only line moves down: the lower one takes its place.
    const two = [line("Roll"), line("Pitch", 1)];
    expect(panes(movePane(two, two[0]))).toEqual([0, 0]);
    // Never more than four graphs.
    const four = [line("A", 0), line("B", 1), line("C", 2), line("D", 3), line("E", 3)];
    expect(panes(movePane(four, four[4]))).toEqual([0, 1, 2, 3, 0]);
  });

  it("drops the graphs' hand zooms when the graphs are renumbered, and only then", () => {
    const zoom: YZoom[] = [{ left: null, right: null }, { left: [0, 1], right: null }];
    const start = () => useReview.setState({ plotted: [line("Roll"), line("VibeX", 1, "VIBE"), line("Volt", 2, "BAT")], yZoom: zoom });
    // Another line in the last graph: every graph is where it was.
    start();
    toggleField("BAT", "Curr");
    expect(useReview.getState().yZoom).toBe(zoom);
    expect(panes(useReview.getState().plotted)).toEqual([0, 1, 2, 2]);
    // The only line of the first graph goes: the others move up, their zooms would be another graph's.
    start();
    toggleField("ATT", "Roll");
    expect(panes(useReview.getState().plotted)).toEqual([0, 1]);
    expect(useReview.getState().yZoom).toEqual([]);
    // The last graph goes: its zoom isn't left for the next graph opened there.
    start();
    toggleField("BAT", "Volt");
    expect(useReview.getState().yZoom).toEqual([]);
    expect(panesMoved([line("Roll"), line("Pitch")], [line("Roll"), line("Pitch"), line("Yaw", 1)])).toBe(false);
    expect(panesMoved([line("Roll"), line("Pitch")], [line("Roll"), line("Pitch", 1)])).toBe(true);
    useReview.setState({ plotted: [], yZoom: [] });
  });

  it("splits by message, else by unit, else a wanted value with the one it is for", () => {
    const unit = (p: Plotted) => (p.field === "Volt" ? "V" : p.field === "Curr" ? "A" : undefined);
    expect(panes(splitPanes([line("Roll"), line("VibeX", 0, "VIBE"), line("Pitch")], unit))).toEqual([0, 1, 0]);
    expect(panes(splitPanes([line("Volt", 0, "BAT"), line("Curr", 0, "BAT")], unit))).toEqual([0, 1]);
    expect(panes(splitPanes([line("Roll"), line("DesRoll"), line("Pitch"), line("DesPitch")], unit))).toEqual([0, 0, 1, 1]);
    expect(panes(splitPanes([line("DAlt", 0, "CTUN"), line("Alt", 0, "CTUN"), line("CRt", 0, "CTUN")], unit))).toEqual([0, 0, 1]);
    // Six messages: the last graph takes what is over.
    expect(panes(splitPanes(["A", "B", "C", "D", "E", "F"].map((k) => line("x", 0, k)), unit))).toEqual([0, 1, 2, 3, 3, 3]);
    expect(panes(joinPanes([line("Roll", 2), line("Pitch", 1)]))).toEqual([0, 0]);
  });

  it("adds a field to the graph the last line went to", () => {
    useReview.getState().set({ plotted: [line("Roll"), line("VibeX", 1, "VIBE")] });
    toggleField("VIBE", "VibeY");
    expect(panes(useReview.getState().plotted)).toEqual([0, 1, 1]);
    toggleField("VIBE", "VibeX");
    toggleField("VIBE", "VibeY");
    expect(panes(useReview.getState().plotted)).toEqual([0]);
  });
});

describe("calculated graphs", () => {
  it("names a line by its field or its formula", () => {
    expect(plotName({ key: "ATT", field: "Roll" })).toBe("ATT.Roll");
    expect(plotName({ key: CALC, field: "ATT.DesRoll - ATT.Roll" })).toBe("= ATT.DesRoll - ATT.Roll");
  });

  it("graphs a formula once, in its own graph when asked and there is room", () => {
    const st = useReview.getState();
    st.set({ plotted: [] });
    plotFormula(" ATT.DesRoll - ATT.Roll ", null, true);
    expect(useReview.getState().plotted).toMatchObject([{ key: CALC, field: "ATT.DesRoll - ATT.Roll", pane: 0 }]);
    plotFormula("BAT.Volt * BAT.Curr", null, true);
    plotFormula("BAT.Volt * BAT.Curr", null, true);
    expect(useReview.getState().plotted.map((p) => p.pane)).toEqual([0, 1]);
    plotFormula("rate(BARO.Alt)");
    expect(useReview.getState().plotted.map((p) => p.pane)).toEqual([0, 1, 1]);
    plotFormula("   ");
    expect(useReview.getState().plotted).toHaveLength(3);
  });

  it("changes a graphed formula where it is, keeping its colour and graph", () => {
    useReview.getState().set({ plotted: [] });
    plotFormula("ATT.Roll * 2");
    plotFormula("ATT.Pitch", null, true);
    const before = useReview.getState().plotted[1];
    plotFormula("ATT.Pitch * 2", "ATT.Pitch");
    expect(useReview.getState().plotted[1]).toEqual({ ...before, field: "ATT.Pitch * 2" });
    // Changed into one that is graphed already: one line, not two the same.
    plotFormula("ATT.Roll * 2", "ATT.Pitch * 2");
    expect(useReview.getState().plotted.map((p) => p.field)).toEqual(["ATT.Roll * 2"]);
  });

  it("puts a clicked field where the caret is, apart from the name before it", () => {
    closeFormula();
    expect(insertInFormula("ATT.Roll")).toBe(false);
    openFormula();
    expect(insertInFormula("ATT.DesRoll")).toBe(true);
    useFormulaBar.setState({ text: "ATT.DesRoll - ", caret: 14 });
    insertInFormula("ATT.Roll");
    expect(useFormulaBar.getState()).toMatchObject({ text: "ATT.DesRoll - ATT.Roll", caret: 22 });
    insertInFormula("VIBE[0].VibeX");
    expect(useFormulaBar.getState().text).toBe("ATT.DesRoll - ATT.Roll VIBE[0].VibeX");
    useFormulaBar.setState({ text: "abs()", caret: 4 });
    insertInFormula("ATT.Roll");
    expect(useFormulaBar.getState().text).toBe("abs(ATT.Roll)");
    closeFormula();
  });

  it("keeps formulas for other logs, newest first, each once", () => {
    useReviewPrefs.getState().set({ formulas: [] });
    keepFormula("a.b", true);
    keepFormula(" c.d ", true);
    keepFormula("a.b", true);
    expect(useReviewPrefs.getState().formulas).toEqual(["a.b", "c.d"]);
    keepFormula("a.b", false);
    expect(useReviewPrefs.getState().formulas).toEqual(["c.d"]);
    useReviewPrefs.getState().set({ formulas: [] });
  });

  it("says what is wrong with a formula in words, counting characters from 1", () => {
    expect(formulaErrorText({ code: "unknown_field", at: 4, name: "ATT.Rol" })).toMatch(/ATT\.Rol/);
    expect(formulaErrorText({ code: "unexpected", at: 0, found: ")" })).toMatch(/1/);
    for (const e of [
      { code: "empty" },
      { code: "too_long" },
      { code: "no_field" },
      { code: "unclosed", at: 2 },
      { code: "unknown_function", at: 0, name: "sine" },
      { code: "unknown_param", at: 0, name: "NOPE" },
      { code: "args", at: 0, name: "atan2", want: "2" },
      { code: "unexpected", at: 5, found: "" },
    ] as const)
      expect(formulaErrorText(e), e.code).toMatch(/ /);
  });
});

describe("parameter changes and cutting", () => {
  it("writes a parameter's value as it reads, and a change from one to the other", () => {
    expect(fmtParam(1)).toBe("1");
    expect(fmtParam(0.135)).toBe("0.135");
    expect(fmtParam(0.15000000596046448)).toBe("0.15");
    expect(fmtParam(null)).toBe("–");
    expect(changeText({ t: 30, name: "ATC_RAT_RLL_P", from: 0.135, to: 0.15000000596046448 })).toBe("ATC_RAT_RLL_P 0.135 → 0.15");
  });

  it("reads a typed log time", () => {
    expect(parseLogTime("4:07")).toBe(247);
    expect(parseLogTime(" 1:05:03.5 ")).toBe(3903.5);
    expect(parseLogTime("247,5")).toBe(247.5);
    expect(parseLogTime("0")).toBe(0);
    for (const bad of ["", "abc", "1:75", "-5", "1:2:3:4", "1e3"]) expect(parseLogTime(bad), bad).toBeNull();
  });

  it("names the cut-out part after the log, the stretch and whether its location is hidden", () => {
    expect(cutName("flight.bin", [130, 520.4], false)).toBe("flight_cut_2m10s-8m40s.bin");
    expect(cutName("2026-12-20_20-36-52.tlog", [0, 3725], true)).toBe("2026-12-20_20-36-52_cut_0m00s-1h02m05s_anon.tlog");
  });
});

describe("two logs picked one after the other", () => {
  const info = (name: string, generation: number) => ({ ...msgs, name, path: `/logs/${name}`, duration_s: 60, modes: [], events: [], armed: [], generation }) as unknown as LogInfo;
  afterEach(() => vi.restoreAllMocks());

  /** Both picked; returns how to finish reading each. */
  function pickBoth() {
    const done: Record<string, { ok: (i: LogInfo) => void; fail: (e: unknown) => void }> = {};
    vi.spyOn(api, "open").mockImplementation((path) => new Promise((ok, fail) => (done[path] = { ok, fail })));
    vi.spyOn(api, "track").mockRejectedValue("x");
    vi.spyOn(api, "report").mockRejectedValue("x");
    vi.spyOn(api, "paramChanges").mockResolvedValue([]);
    useReview.setState({ info: null, loading: null });
    const reads = [openLog("/logs/big.bin"), openLog("/logs/small.bin")];
    return { done, reads };
  }

  it("keeps the last one when the first takes longer to read", async () => {
    const { done, reads } = pickBoth();
    done["/logs/small.bin"].ok(info("small.bin", 1));
    await reads[1];
    expect(useReview.getState()).toMatchObject({ info: { name: "small.bin" }, loading: null });
    useApp.setState({ toasts: [] });
    done["/logs/big.bin"].fail({ code: "review_superseded" });
    await reads[0];
    expect(useReview.getState()).toMatchObject({ info: { name: "small.bin" }, loading: null });
    expect(useApp.getState().toasts).toEqual([]);
  });

  it("still says it reads the second when the first is ready", async () => {
    const { done, reads } = pickBoth();
    done["/logs/big.bin"].ok(info("big.bin", 2));
    await reads[0];
    expect(useReview.getState()).toMatchObject({ info: { name: "big.bin" }, loading: "small.bin" });
    done["/logs/small.bin"].ok(info("small.bin", 3));
    await reads[1];
    expect(useReview.getState()).toMatchObject({ info: { name: "small.bin" }, loading: null });
  });

  it("doesn't close the second for what the page still asked about the first", async () => {
    const { done, reads } = pickBoth();
    // The core has the second one by the time these are asked.
    vi.mocked(api.track).mockRejectedValue({ code: "review_stale" });
    vi.mocked(api.report).mockRejectedValue({ code: "review_stale" });
    useApp.setState({ toasts: [] });
    done["/logs/big.bin"].ok(info("big.bin", 4));
    await reads[0];
    expect(useReview.getState()).toMatchObject({ info: { name: "big.bin" }, loading: "small.bin" });
    expect(useApp.getState().toasts).toEqual([]);
  });
});

describe("ArduPilot events in words", () => {
  // Every event of ArduPilot's LogEvent (AP_Logger.h) that its code writes; armed and disarmed come as their own kind.
  const IDS = [15, 17, 18, 19, 21, 22, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 43, 44, 45, 46, 47, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 67, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 85, 86, 87, 90, 163, 164, 165, 166];

  it("has words for each, and the number for one it doesn't know", () => {
    const text = (id: number) => eventText({ kind: "event", t: 0, id });
    expect(IDS.filter((id) => text(id) === `Event ${id}`)).toEqual([]);
    expect(new Set(IDS.map(text)).size).toBe(IDS.length);
    expect(text(47)).toBe("Gripper opened");
    expect(text(163)).toBe("At the surface");
    expect(text(250)).toBe("Event 250");
  });
});
