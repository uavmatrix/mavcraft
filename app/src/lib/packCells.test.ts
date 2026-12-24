import { expect, it } from "vitest";
import { forgetPacks, guessCells } from "./packCells";

it("keeps the cell count while a pack is used up", () => {
  expect(guessCells("1/bat", 25.2, false, 0)).toBe(6);
  expect(guessCells("1/bat", 21, false, 1000)).toBe(6); // 3.5 V a cell, not a full 5S
  expect(guessCells("1/bat", 19.8, false, 2000)).toBe(6);
  expect(guessCells("1/bat2", 16.8, false, 0)).toBe(4);
  expect(guessCells("2/bat", 21, false, 0)).toBe(5);
});

it("takes more cells once the voltage has held, not on a spike", () => {
  expect(guessCells("3/bat", 25.2, false, 0)).toBe(6);
  expect(guessCells("3/bat", 25.8, false, 1000)).toBe(6);
  expect(guessCells("3/bat", 25.2, false, 2000)).toBe(6);
  expect(guessCells("3/bat", 33.6, false, 5000)).toBe(6);
  expect(guessCells("3/bat", 33.6, false, 8000)).toBe(8);
});

it("counts again once the pack can have been swapped", () => {
  expect(guessCells("4/bat", 25.2, false, 0)).toBe(6);
  expect(guessCells("4/bat", 16.8, true, 1000)).toBe(4);
  expect(guessCells("4/bat", 16.8, false, 2000)).toBe(4);
  forgetPacks();
  expect(guessCells("4/bat", 12.6, false, 3000)).toBe(3);
});

it("is how the HUD works out the volts per cell", () => {
  const hud = Object.values(import.meta.glob<string>("../components/Hud.tsx", { query: "?raw", import: "default", eager: true }))[0];
  expect(hud).toContain("guessCells(");
});
