import { describe, expect, it } from "vitest";
import { placedAt } from "./placed";

const sources = import.meta.glob<string>("../components/*.tsx", { query: "?raw", import: "default", eager: true });

describe("placedAt", () => {
  it("keeps a popover unseen, but able to take the focus, until it has a place", () => {
    expect(placedAt(null)).toEqual({ left: 0, top: 0, opacity: 0, pointerEvents: "none" });
    expect(placedAt({ x: 12, y: 34 })).toEqual({ left: 12, top: 34 });
  });

  // A browser refuses to focus a field under `visibility: hidden`, so these
  // lost their autoFocus and what was typed went to the app's shortcuts.
  it("is what the popovers with a field to type in use", () => {
    for (const f of ["FieldPicker", "FlightGadget", "ButtonPanel", "GadgetGroup"]) {
      const src = sources[`../components/${f}.tsx`];
      expect(src, f).toContain("placedAt(pos)");
      expect(src, f).not.toMatch(/visibility: pos \?/);
    }
  });
});
