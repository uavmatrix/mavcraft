import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import {
  BASIC,
  blocked,
  cellDef,
  cellName,
  defFor,
  EXTRA,
  flagRange,
  pctChange,
  PID_TABLES,
  planWrites,
  present,
  presentRows,
  review,
  sameValue,
  shownValue,
  snap,
  typedValue,
  waitsForReboot,
} from "./tuning";

const p = (o: Record<string, number>) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

describe("tuning tables", () => {
  it("shows only what the vehicle has", () => {
    const copter = p({
      ATC_INPUT_TC: 0.15,
      ATC_RAT_RLL_P: 0.135,
      MOT_THST_HOVER: 0.35,
    });
    const s = present(BASIC, copter, "ardupilot");
    expect(s.map((x) => x.id)).toEqual(["copterFeel", "copterThrottle"]);
    expect(s[0].defs.map((d) => d.name)).toEqual([
      "ATC_INPUT_TC",
      "ATC_RAT_RLL_P",
    ]);
    const plane = p({ RLL2SRV_TCONST: 0.5, RLL_RATE_P: 0.1, RLL_RATE_I: 0.1 });
    expect(present(BASIC, plane, "ardupilot").map((x) => x.id)).toEqual([
      "planeFeel",
    ]);
    const rate = PID_TABLES.find((t) => t.id === "rate")!;
    expect(presentRows(rate, plane, "ardupilot").map((r) => r.prefix)).toEqual([
      "RLL_RATE_",
    ]);
  });

  it("offers yaw D only to a multicopter's autotune", () => {
    const axes = (o: Record<string, number>) =>
      present(BASIC, p(o), "ardupilot").flatMap((x) => x.defs.filter((y) => y.bits).map((y) => y.bits));
    expect(axes({ AUTOTUNE_AXES: 7, AUTOTUNE_AGGR: 0.1 })).toEqual([[0, 1, 2, 3]]);
    // ArduPlane; its lift motors are a multicopter.
    expect(axes({ AUTOTUNE_AXES: 7, AUTOTUNE_LEVEL: 6 })).toEqual([[0, 1, 2]]);
    expect(axes({ Q_AUTOTUNE_AXES: 7, Q_AUTOTUNE_AGGR: 0.1 })).toEqual([[0, 1, 2, 3]]);
    // Traditional helicopter.
    expect(axes({ AUTOTUNE_AXES: 1, AUTOTUNE_SEQ: 3 })).toEqual([[0, 1, 2]]);
  });

  it("finds 4.7 names through the alias layer", () => {
    // ArduCopter 4.7 calls PSC_ACCZ_P PSC_D_ACC_P, ten times smaller.
    const ap47 = p({ PSC_D_ACC_P: 0.05, ATC_ANGLE_MAX: 30 });
    const s = present(BASIC, ap47, "ardupilot");
    expect(s.flatMap((x) => x.defs.map((d) => d.name))).toEqual([
      "ANGLE_MAX",
      "PSC_ACCZ_P",
    ]);
    const ch = planWrites(
      { ANGLE_MAX: 3500 },
      (n) => defFor(n),
      ap47,
      "ardupilot",
    );
    expect(ch).toHaveLength(1);
    expect(ch[0].from).toBeCloseTo(3000);
  });

  it("every value has sane limits", () => {
    for (const s of [...BASIC, ...EXTRA])
      for (const d of s.defs) {
        expect(d.hard[0], d.name).toBeLessThan(d.hard[1]);
        expect(d.step, d.name).toBeGreaterThan(0);
        if (d.safe) {
          expect(d.safe[0], d.name).toBeGreaterThanOrEqual(d.hard[0]);
          expect(d.safe[1], d.name).toBeLessThanOrEqual(d.hard[1]);
        }
      }
    for (const t of PID_TABLES)
      for (const r of t.rows)
        for (const term of r.terms) expect(cellName(r, term)).toBeTruthy();
  });
});

describe("review", () => {
  const sens = defFor("ATC_RAT_RLL_P", true)!;
  it("flags values outside the limits and big jumps", () => {
    expect(review(sens, 0.135, 0.15)).toEqual([]);
    expect(review(sens, 0.135, 0.32)).toEqual(["safe", "jump"]);
    expect(review(sens, 0.135, 0.9)).toContain("hard");
    expect(review(sens, 0.135, NaN)).toContain("hard");
    // Shown units: ANGLE_MAX is stored in centidegrees.
    const lean = defFor("ANGLE_MAX")!;
    expect(review(lean, 3000, 3500)).toEqual([]);
    expect(review(lean, 3000, 6000)).toEqual(["safe", "jump"]);
  });

  it("keeps a typed value exactly, and an untouched field changes nothing", () => {
    expect(typedValue(sens, "0.137", "0.135")).toBe(0.137);
    expect(typedValue(sens, "0,137", "0.135")).toBe(0.137);
    // Clicked in and out: neither the rounded text nor the nearest step is stored.
    expect(typedValue(sens, shownValue(sens, 0.1372468), shownValue(sens, 0.1372468))).toBe("same");
    expect(typedValue(sens, " ", "0.135")).toBe("bad");
    expect(typedValue(sens, "abc", "0.135")).toBe("bad");
    expect(typedValue(sens, "5", "0.135")).toBe("range");
  });

  it("snaps to the step and the hard range", () => {
    expect(snap(sens, 0.1234)).toBe(0.125);
    expect(snap(sens, 9)).toBe(0.5);
    expect(snap(defFor("MOT_THST_HOVER")!, 35.4)).toBe(35);
  });

  it("formats and compares like a MAVLink float", () => {
    expect(shownValue(defFor("ANGLE_MAX")!, 3000)).toBe("30");
    expect(shownValue(defFor("MOT_THST_HOVER")!, 0.35)).toBe("35");
    expect(sameValue(0.135, 0.13500000536441803)).toBe(true);
    expect(sameValue(0.135, 0.14)).toBe(false);
    expect(pctChange(0.1, 0.15)).toBeCloseTo(50);
    expect(pctChange(0, 1)).toBeUndefined();
  });
});

describe("planWrites", () => {
  const params = p({
    ATC_RAT_RLL_P: 0.135,
    ATC_RAT_RLL_I: 0.135,
    ATC_RAT_PIT_P: 0.135,
    ATC_RAT_PIT_I: 0.12,
    PSC_ACCZ_P: 0.5,
    PSC_ACCZ_I: 1,
  });

  it("writes linked values only for basic-page edits", () => {
    const basic = planWrites(
      { ATC_RAT_RLL_P: 0.15 },
      (n) => defFor(n, true),
      params,
      "ardupilot",
    );
    expect(basic.map((c) => [c.name, c.to, c.linkedTo])).toEqual([
      ["ATC_RAT_RLL_P", 0.15, undefined],
      ["ATC_RAT_PIT_P", 0.15, "ATC_RAT_RLL_P"],
      ["ATC_RAT_RLL_I", 0.15, "ATC_RAT_RLL_P"],
      ["ATC_RAT_PIT_I", 0.15, "ATC_RAT_RLL_P"],
    ]);
    const cell = planWrites(
      { ATC_RAT_RLL_P: 0.15 },
      (n) => defFor(n),
      params,
      "ardupilot",
    );
    expect(cell.map((c) => c.name)).toEqual(["ATC_RAT_RLL_P"]);
  });

  it("keeps ratios for linked values and skips unchanged ones", () => {
    const c = planWrites(
      { PSC_ACCZ_P: 0.6 },
      (n) => defFor(n, true),
      params,
      "ardupilot",
    );
    expect(c.map((x) => [x.name, x.to])).toEqual([
      ["PSC_ACCZ_P", 0.6],
      ["PSC_ACCZ_I", 1.2],
    ]);
    // Same base value: only the link that differs (PIT_I) is written.
    const same = planWrites(
      { ATC_RAT_RLL_P: 0.135 },
      (n) => defFor(n, true),
      params,
      "ardupilot",
    );
    expect(same.map((x) => x.name)).toEqual(["ATC_RAT_PIT_I"]);
  });

  it("keeps a helicopter's and a submarine's own ratios, not a multicopter's", () => {
    // ArduCopter 4.7.3 heli defaults, with another P for pitch.
    const heli = p({ H_RSC_MODE: 2, ATC_RAT_RLL_P: 0.05, ATC_RAT_RLL_I: 0.15, ATC_RAT_PIT_P: 0.024, ATC_RAT_PIT_I: 0.15, ATC_RAT_YAW_P: 0.18, ATC_RAT_YAW_I: 0.12 });
    const plan = (edits: Record<string, number>, v: ReturnType<typeof p>) => planWrites(edits, (n) => defFor(n, true), v, "ardupilot").map((c) => [c.name, c.to, c.flags]);
    expect(plan({ ATC_RAT_RLL_P: 0.055 }, heli)).toEqual([
      ["ATC_RAT_RLL_P", 0.055, []],
      ["ATC_RAT_PIT_P", 0.0264, []],
      ["ATC_RAT_RLL_I", 0.165, []],
      ["ATC_RAT_PIT_I", 0.165, []],
    ]);
    // Six times P is no licence for a rate I of 1.5: refused.
    expect(plan({ ATC_RAT_RLL_P: 0.5 }, heli)[2]).toEqual(["ATC_RAT_RLL_I", 1.5, ["hard", "jump"]]);
    expect(plan({ ATC_RAT_YAW_P: 0.27 }, heli)[1]).toEqual(["ATC_RAT_YAW_I", 0.18, []]);
    expect(plan({ ATC_RAT_RLL_P: 0.055 }, p({ H_RSC_MODE: 2, ATC_RAT_RLL_P: 0, ATC_RAT_RLL_I: 0.15 })).map((c) => c[0])).toEqual(["ATC_RAT_RLL_P"]);
    const sub = p({ JS_GAIN_DEFAULT: 0.5, PSC_ACCZ_P: 0.5, PSC_ACCZ_I: 0.1 });
    expect(plan({ PSC_ACCZ_P: 0.6 }, sub)[1]).toEqual(["PSC_ACCZ_I", 0.12, []]);
  });

  it("a hand edit of a linked value wins", () => {
    const c = planWrites(
      { ATC_RAT_RLL_P: 0.15, ATC_RAT_PIT_P: 0.14 },
      (n) => defFor(n, true),
      params,
      "ardupilot",
    );
    expect(c.find((x) => x.name === "ATC_RAT_PIT_P")!.to).toBe(0.14);
  });

  it("blocks writes outside the hard limits", () => {
    const c = planWrites(
      { ATC_RAT_RLL_P: 2 },
      (n) => defFor(n),
      params,
      "ardupilot",
    );
    expect(blocked(c)).toBe(true);
    expect(
      blocked(
        planWrites(
          { ATC_RAT_RLL_P: 0.2 },
          (n) => defFor(n),
          params,
          "ardupilot",
        ),
      ),
    ).toBe(false);
  });

  it("table cells use their term's limits", () => {
    const d = cellDef("ATC_RAT_RLL_FLTD", "FLTD");
    expect(d.unit).toBe("Hz");
    expect(review(d, 20, 600)).toContain("hard");
  });
});

describe("waitsForReboot", () => {
  const waits = (name: string, from: number, to: number, booted?: number) => planWrites({ [name]: to }, defFor, p({ [name]: from }), "ardupilot").map((c) => waitsForReboot(c, booted));
  it("marks what the autopilot reads only when it starts", () => {
    expect(waits("INS_HNTCH_HMNCS", 3, 1)).toEqual([true]);
    expect(waits("INS_HNTC2_HMNCS", 3, 1)).toEqual([true]);
    expect(waits("INS_LOG_BAT_MASK", 0, 1)).toEqual([true]);
  });
  it("marks turning a notch on, not off", () => {
    expect(waits("INS_HNTCH_ENABLE", 0, 1)).toEqual([true]);
    expect(waits("INS_HNTCH_ENABLE", 1, 0)).toEqual([false]);
  });
  it("doesn't mark going back to what the vehicle started with", () => {
    expect(waits("INS_HNTCH_HMNCS", 1, 3, 3)).toEqual([false]);
    expect(waits("INS_HNTCH_HMNCS", 1, 3, 1)).toEqual([true]);
    expect(waits("INS_HNTCH_ENABLE", 0, 1, 1)).toEqual([false]);
  });
  it("leaves what is used at once", () => {
    expect(waits("ATC_RAT_RLL_P", 0.13, 0.14)).toEqual([false]);
    expect(waits("INS_HNTCH_FREQ", 80, 90)).toEqual([false]);
  });
});

describe("shownValue", () => {
  it("keeps digits the step would hide", () => {
    expect(shownValue(cellDef("ATC_RAT_YAW_FLTE", "FLTE"), 2.5)).toBe("2.5");
    expect(shownValue(cellDef("ATC_RAT_YAW_FLTE", "FLTE"), 20)).toBe("20");
    expect(shownValue(defFor("ATC_RAT_RLL_P")!, 0.13500000536441803)).toBe("0.135");
  });
});

describe("the note on a value outside the range", () => {
  const def = { name: "X", labelKey: "x", hard: [0, 2], safe: [0.3, 1], step: 0.1 } as unknown as Parameters<typeof flagRange>[0];
  const note = (unit?: string) => i18n.t("tuning.flag.safe", flagRange({ ...def, unit }));

  it("leaves no gap where a setting has no unit", () => {
    expect(note()).toBe("Outside the usual range (0.3 to 1)");
    expect(note("Hz")).toBe("Outside the usual range (0.3 to 1 Hz)");
  });
});
