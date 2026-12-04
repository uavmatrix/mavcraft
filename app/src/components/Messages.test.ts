import { describe, expect, it } from "vitest";
import { foldRepeats } from "./Messages";

describe("foldRepeats", () => {
  it("folds consecutive repeats and keeps the latest time", () => {
    const m = (text: string, t_ms: number) => ({ severity: 4, text, t_ms });
    const rows = foldRepeats([m("PreArm: A", 1), m("PreArm: A", 2), m("B", 3), m("PreArm: A", 4)]);
    expect(rows.map((r) => [r.text, r.count, r.t_ms])).toEqual([
      ["PreArm: A", 2, 2],
      ["B", 1, 3],
      ["PreArm: A", 1, 4],
    ]);
  });
});
