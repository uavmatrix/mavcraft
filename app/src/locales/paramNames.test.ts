// A text that names an ArduPilot parameter names the one ArduPilot 4.7 has too:
// 4.7 renamed many, and an owner looking for the old name doesn't find it.
import { expect, it } from "vitest";
import table from "../../../crates/mavcraft-core/src/ardupilot_renames.json";

const files = import.meta.glob<string>(["./*.json", "./*/*.json"], { eager: true, query: "?raw", import: "default" });
const now = new Map((table.renames as [string, string, number][]).map(([old, name]) => [old, name]));

it("names ArduPilot parameters as 4.7 does, beside their older name", () => {
  const old = Object.entries(files).flatMap(([file, text]) =>
    text.split("\n").flatMap((line) => {
      // The label of a value, not a text: it has no room for both.
      if (line.includes('"speedLand"')) return [];
      const names: string[] = line.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [];
      return names.filter((n) => now.has(n) && !names.includes(now.get(n)!)).map((n) => `${file}: ${n} is ${now.get(n)} now`);
    }),
  );
  expect(old).toEqual([]);
});
