import { describe, expect, it } from "vitest";
import { flatten } from "./InspectorPage";

describe("inspector flatten", () => {
  it("turns printable byte arrays into text, ignoring NULs", () => {
    expect(flatten({ name: [72, 69, 76, 76, 79, 0, 0] })).toEqual({ name: "HELLO" });
  });
  it("keeps byte arrays with control characters as numbers", () => {
    expect(flatten({ raw: [10, 65] })).toEqual({ raw: "[10, 65]" });
  });
  it("shortens long arrays to 16 items", () => {
    const v = Array.from({ length: 20 }, (_, i) => 1000 + i);
    const out = flatten({ vals: v });
    expect(out.vals).toBe(`[${v.slice(0, 16).join(", ")}, …]`);
  });
  it("does not add an ellipsis to arrays of 16 or fewer", () => {
    const v = Array.from({ length: 16 }, (_, i) => 1000 + i);
    expect(flatten({ vals: v }).vals).toBe(`[${v.join(", ")}]`);
    expect(flatten({ empty: [] }).empty).toBe("[]");
  });
  it("reads objects with a type as that type", () => {
    expect(flatten({ mode: { type: "GUIDED", id: 4 } })).toEqual({ mode: "GUIDED" });
  });
  it("falls back to JSON for objects without a type", () => {
    expect(flatten({ pos: { lat: 1, lon: 2 } })).toEqual({ pos: '{"lat":1,"lon":2}' });
  });
  it("rounds non-integer numbers to 6 significant digits", () => {
    expect(flatten({ x: 1.23456789 })).toEqual({ x: "1.23457" });
    expect(flatten({ y: 0.000123456789 })).toEqual({ y: "0.000123457" });
  });
  it("leaves integers, booleans and strings as they are", () => {
    expect(flatten({ n: 42, ok: true, s: "abc" })).toEqual({ n: "42", ok: "true", s: "abc" });
  });
  it("skips the type key", () => {
    expect(flatten({ type: 5, x: 1 })).toEqual({ x: "1" });
  });
});
