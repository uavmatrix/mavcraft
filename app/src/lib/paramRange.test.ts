import { describe, expect, it } from "vitest";
import type { ParamMeta } from "./px4";
import { mayWrite, okOutsideRange, unusualList } from "./paramRange";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";

const docs: Record<string, ParamMeta> = {
  ATC_RAT_RLL_FLTE: { g: "ATC", t: "f", min: 5, max: 50 },
  ATC_RAT_RLL_P: { g: "ATC", t: "f", min: 0.01, max: 0.5 },
};
const docOf = (n: string) => docs[n];
const real = () => 9;
const file = [
  { name: "ATC_RAT_RLL_P", value: 0.137 },
  { name: "ATC_RAT_RLL_FLTE", value: 0 },
  { name: "NOT_DOCUMENTED", value: 1e9 },
];

describe("values outside ArduPilot's recommended range", () => {
  it("names them with the range, and none for PX4, where they are refused", () => {
    expect(unusualList(file, "ardupilot", docOf, real)).toEqual(["ATC_RAT_RLL_FLTE = 0 (5 – 50)"]);
    expect(unusualList(file, "px4", docOf, real)).toEqual([]);
  });

  it("asks once for all of them, and not at all when there are none", async () => {
    expect(await okOutsideRange(file.slice(0, 1), "ardupilot", docOf, real)).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    for (const yes of [true, false]) {
      const asked = okOutsideRange(file, "ardupilot", docOf, real);
      expect(useConfirm.getState().pending).toMatchObject({ key: "paramRange", vars: { list: "ATC_RAT_RLL_FLTE = 0 (5 – 50)" } });
      answer(yes);
      expect(await asked).toBe(yes);
    }
  });

  it("cuts a long list short", async () => {
    const many = Array.from({ length: 9 }, () => file[1]);
    const asked = okOutsideRange(many, "ardupilot", docOf, real);
    expect(String(useConfirm.getState().pending?.vars?.list)).toMatch(/ … \(\+3\)$/);
    answer(false);
    expect(await asked).toBe(false);
  });

  it("asks about one typed value on ArduPilot, and refuses it on PX4 with the range", async () => {
    const doc = docs.ATC_RAT_RLL_P;
    expect(await mayWrite("ATC_RAT_RLL_P", 0.2, "ardupilot", doc, 9)).toBe(true);
    for (const yes of [true, false]) {
      const asked = mayWrite("ATC_RAT_RLL_P", 5, "ardupilot", doc, 9);
      expect(useConfirm.getState().pending).toMatchObject({ key: "paramRange" });
      answer(yes);
      expect(await asked).toBe(yes);
    }
    expect(await mayWrite("ATC_RAT_RLL_P", 5, "px4", doc, 9)).toBe(false);
    expect(useConfirm.getState().pending).toBeNull();
    expect(useApp.getState().toasts.at(-1)?.text).toContain("0.01");
    // A whole-number parameter takes no decimals on either.
    expect(await mayWrite("RC1_MIN", 1100.5, "ardupilot", { g: "RC1", t: "i" }, 4)).toBe(false);
    expect(await mayWrite("UNDOCUMENTED", 1100.5, "ardupilot", undefined, 4)).toBe(false);
    expect(await mayWrite("UNDOCUMENTED", 1100.5, "ardupilot", undefined, 9)).toBe(true);
  });
});
