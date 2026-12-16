import { describe, expect, it } from "vitest";
import { bitList, docFor, docsOwner, docsStale, enumOption, hasBit, scaledUnit, valueLabel, valueList, withBit, type Docs } from "./paramDocs";

const docs: Docs = {
  RTL_ALT: { g: "", t: "f", s: "RTL Altitude", u: "cm", min: 30, max: 300000, inc: 1 },
  ARMING_SKIPCHK: { g: "", t: "m", s: "Arm checks to skip", b: { "1": "Barometer", "2": "Compass" } },
  FRAME_CLASS: { g: "", t: "e", v: { "1": "Quad", "-1": "Undefined", "10": "Single", "2": "Hexa" }, r: 1 },
  PSC_ACCZ_P: { g: "", t: "f", min: 0.2, max: 1.5 },
};

describe("docFor", () => {
  it("returns a parameter's own docs", () => {
    expect(docFor(docs, "FRAME_CLASS")?.r).toBe(1);
    expect(docFor(null, "FRAME_CLASS")).toBeUndefined();
  });

  it("converts the 4.6 docs for a 4.7 name", () => {
    expect(docFor(docs, "RTL_ALT_M")).toMatchObject({ s: "RTL Altitude", u: "m", min: 0.3, max: 3000, inc: 0.01, via: "RTL_ALT" });
  });

  it("gives the same object for a renamed parameter every time", () => {
    // Store selectors call this on every render; a new object each time
    // made the Tuning page re-render until React gave up (error #185).
    expect(docFor(docs, "RTL_ALT_M")).toBe(docFor(docs, "RTL_ALT_M"));
    expect(docFor(docs, "NOT_A_PARAM_X")).toBe(docFor(docs, "NOT_A_PARAM_X"));
  });

  it("keeps only bit names across an inverted rename", () => {
    const d = docFor(docs, "ARMING_CHECK");
    expect(d?.s).toBeUndefined();
    expect(d?.b?.["2"]).toBe("Compass");
  });

  it("drops a unit it can't convert", () => {
    expect(scaledUnit("cm", 0.01)).toBe("m");
    expect(scaledUnit("m", 100)).toBe("cm");
    expect(scaledUnit("Hz", 0.1)).toBeUndefined();
    expect(scaledUnit("Hz", 1)).toBe("Hz");
  });
});

describe("values and bits", () => {
  it("sorts value names numerically", () => {
    expect(valueList(docs.FRAME_CLASS).map((o) => o.v)).toEqual([-1, 1, 2, 10]);
    expect(valueLabel(docs.FRAME_CLASS, 2)).toBe("Hexa");
    expect(valueLabel(docs.FRAME_CLASS, 7)).toBeUndefined();
  });

  it("matches float32 values to their enum option", () => {
    // ACRO_RP_EXPO 0.3 arrives as float32 0.30000001192092896.
    const opts = [{ v: 0, label: "Off" }, { v: 0.2, label: "Low" }, { v: 0.3, label: "Medium" }];
    expect(enumOption(opts, Math.fround(0.3))?.label).toBe("Medium");
    expect(enumOption(opts, 0.31)).toBeUndefined();
    expect(enumOption(opts, 0)?.label).toBe("Off");
    expect(enumOption([{ v: 100000, label: "Big" }], Math.fround(100000.004))?.label).toBe("Big");
  });

  it("sets and clears bits", () => {
    expect(bitList(docs.ARMING_SKIPCHK).map((b) => b.bit)).toEqual([1, 2]);
    expect(withBit(0, 2, true)).toBe(4);
    expect(withBit(6, 1, false)).toBe(4);
    expect(withBit(4, 2, true)).toBe(4);
    expect(hasBit(6, 1)).toBe(true);
    expect(hasBit(6, 0)).toBe(false);
    expect(withBit(0, 40, true)).toBe(2 ** 40);
    expect(hasBit(2 ** 40 + 1, 40)).toBe(true);
    expect(withBit(-1, 0, false)).toBe(-2);
  });

  it("reads a negative value as a 32-bit mask with the top bit set", () => {
    // -1: every bit set; -2: every bit but bit 0.
    for (let b = 0; b < 32; b++) expect(hasBit(-1, b)).toBe(true);
    expect(hasBit(-2, 0)).toBe(false);
    expect(hasBit(-2, 1)).toBe(true);
    expect(hasBit(-(2 ** 31), 31)).toBe(true);
    expect(hasBit(-(2 ** 31), 0)).toBe(false);
    expect(withBit(-1, 1, false)).toBe(-3);
    expect(withBit(-3, 1, true)).toBe(-1);
    expect(withBit(-(2 ** 31), 31, false)).toBe(0);
    expect(withBit(-2, 0, true)).toBe(-1);
  });
});

describe("docs follow the shown vehicle", () => {
  it("are stale for another sysid or another vehicle type", () => {
    const o = docsOwner("1:ardupilot", "copter");
    expect(docsStale(o, 1, "copter")).toBe(false);
    expect(docsStale(o, 2, "copter")).toBe(true);
    // A plane at the same default SYSID 1 after a copter.
    expect(docsStale(o, 1, "plane")).toBe(true);
    // Type not known yet (between links): keep them until it is.
    expect(docsStale(o, 1, null)).toBe(false);
    expect(docsStale(o, undefined, undefined)).toBe(false);
  });
  it("loaded before the type was known are reloaded once it is", () => {
    expect(docsStale(docsOwner("1:ardupilot", null), 1, "rover")).toBe(true);
    expect(docsStale(docsOwner("1:ardupilot", null), 1, null)).toBe(false);
  });
});
