import { expect, it } from "vitest";
import { typedLimit } from "./gadgetLimits";

it("stores a gadget's limit only when one was typed", () => {
  expect(typedLimit({ value: "150", defaultValue: "150" })).toBeNull();
  expect(typedLimit({ value: "", defaultValue: "" })).toBeNull();
  expect(typedLimit({ value: "120", defaultValue: "150" })).toBe(120);
  expect(typedLimit({ value: "0", defaultValue: "" })).toBe(0);
  expect(typedLimit({ value: "", defaultValue: "150" })).toBeUndefined(); // back to the value's own
});

it("is how the settings of gadgets and round gauges read their limits", () => {
  const sources = import.meta.glob<string>("../components/{Gadgets,InstrumentSettings}.tsx", { query: "?raw", import: "default", eager: true });
  for (const [f, src] of Object.entries(sources)) expect(src, f).toContain("typedLimit(e.target)");
  expect(Object.keys(sources)).toHaveLength(2);
});
