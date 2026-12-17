import { describe, expect, it } from "vitest";
import { FAILING_AFTER, newTileHealth, noteTile } from "./tileHealth";

describe("tile health", () => {
  it("fails only after a run of failed tiles with none loading", () => {
    const h = newTileHealth();
    for (let i = 1; i < FAILING_AFTER; i++) expect(noteTile(h, false)).toBe(false);
    expect(noteTile(h, false)).toBe(true);
    // One tile that loads: the map works again.
    expect(noteTile(h, true)).toBe(false);
  });
  it("ignores a few missing tiles among loading ones", () => {
    const h = newTileHealth();
    for (let i = 0; i < 100; i++) expect(noteTile(h, i % 5 !== 0)).toBe(false);
  });
});
