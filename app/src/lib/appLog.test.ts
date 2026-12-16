import { describe, expect, it } from "vitest";
import { filterLines, lineLevel, mergeTail } from "./appLog";

const L = (lvl: string, text: string) => `2026-12-11 15:47:34 ${lvl.padEnd(5)} mavcraft::link: ${text}`;

describe("app log viewer", () => {
  it("reads the level of a line", () => {
    expect(lineLevel(L("ERROR", "x"))).toBe("error");
    expect(lineLevel(L("WARN", "x"))).toBe("warn");
    expect(lineLevel(L("INFO", "x"))).toBe("info");
    expect(lineLevel(L("DEBUG", "x"))).toBe("debug");
    expect(lineLevel(L("TRACE", "x"))).toBe("debug");
    expect(lineLevel("   at foo (bar.js:1)")).toBe("info");
  });

  it("filters by level and search", () => {
    const lines = [L("DEBUG", "a"), L("INFO", "link up"), L("WARN", "slow"), L("ERROR", "Link lost")];
    expect(filterLines(lines, "all", "")).toHaveLength(4);
    expect(filterLines(lines, "info", "")).toHaveLength(3);
    expect(filterLines(lines, "warn", "")).toEqual([L("WARN", "slow"), L("ERROR", "Link lost")]);
    expect(filterLines(lines, "error", "")).toEqual([L("ERROR", "Link lost")]);
    expect(filterLines(lines, "all", "LINK U")).toEqual([L("INFO", "link up")]);
  });

  it("adds only the new lines of an overlapping batch", () => {
    expect(mergeTail([], ["a", "b"])).toEqual(["a", "b"]);
    expect(mergeTail(["a", "b", "c"], ["b", "c", "d", "e"])).toEqual(["a", "b", "c", "d", "e"]);
    expect(mergeTail(["a", "b", "c"], ["a", "b", "c"])).toEqual(["a", "b", "c"]);
    expect(mergeTail(["a", "b"], [])).toEqual(["a", "b"]);
  });

  it("keeps repeated lines that are really new", () => {
    expect(mergeTail(["x", "y"], ["x", "y", "y", "y"])).toEqual(["x", "y", "y", "y"]);
  });

  it("appends a batch with no overlap whole, and keeps only the newest lines", () => {
    expect(mergeTail(["a"], ["p", "q"])).toEqual(["a", "p", "q"]);
    expect(mergeTail(["a", "b", "c"], ["c", "d", "e"], 4)).toEqual(["b", "c", "d", "e"]);
  });
});
