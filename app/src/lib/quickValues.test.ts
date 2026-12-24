import { describe, expect, it } from "vitest";
import type { Telemetry } from "./core";
import type { GadgetCfg } from "./store";
import { UNIT_PRESETS, unitsSig, useUnits } from "./units";
import { QUICK_TILE, addField, pinnedKeys, quickCols, quickSize, removeField, replaceField, tileValue, withFields } from "./quickValues";

const g = (fields: string[], p: Partial<GadgetCfg> = {}): GadgetCfg => ({ id: "q", kind: "quick", field: "", x: 0, y: 0, ...quickSize(fields.length, p.cols), fields, ...p });

describe("quick values", () => {
  it("follow a change of units", () => {
    const t = { alt_rel: 30 } as Telemetry;
    expect(tileValue("alt_rel", t).text).toBe("30.0");
    useUnits.setState({ alt: "ft" });
    try {
      expect(tileValue("alt_rel", t).text).toBe("98.4");
    } finally {
      useUnits.setState(UNIT_PRESETS.metric);
    }
  });
  it("redraw on a change of any unit, temperature too", () => {
    const m = UNIT_PRESETS.metric;
    const others = [{ dist: "ft" }, { alt: "ft" }, { speed: "kn" }, { vspeed: "ft/min" }, { temp: "F" }].map((p) => unitsSig({ ...m, ...p } as typeof m));
    expect(new Set([unitsSig(m), ...others]).size).toBe(6);
  });
  it("picks columns from the count unless set", () => {
    expect([1, 2, 4, 5, 9].map((n) => quickCols(n))).toEqual([1, 2, 2, 3, 3]);
    expect(quickCols(2, 4)).toBe(2);
    expect(quickCols(9, 4)).toBe(4);
  });
  it("grows and shrinks by whole values, keeping a resized value's size", () => {
    const a = g(["a"]);
    expect(a.w).toBe(QUICK_TILE.w);
    const big = { ...a, w: 200, h: 100 };
    const b = { ...big, ...addField(big, "b") };
    expect(b).toMatchObject({ fields: ["a", "b"], w: 400, h: 100 });
    expect(addField(b, "a")).toEqual({});
    expect({ ...b, ...removeField(b, "a") }).toMatchObject({ fields: ["b"], w: 200, h: 100 });
    expect(replaceField(b, 0, "b").fields).toEqual(["b"]);
    expect(withFields(b, ["a", "b"], 1)).toMatchObject({ w: 200, h: 200, cols: 1 });
  });
  it("lists pinned keys across quick gadgets", () => {
    expect(pinnedKeys([g(["a", "b"]), g(["b", "c"]), { ...g([]), kind: "readout", field: "x" }])).toEqual(["a", "b", "c"]);
  });
});
