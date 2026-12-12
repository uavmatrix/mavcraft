import { describe, expect, it } from "vitest";
import { inModal } from "./Drawers";

// Just enough of an element for closest(): `inside` lists the selectors it sits within.
const el = (inside: string[]) => ({
  closest: (sel: string) => (sel.split(",").some((s) => inside.includes(s.trim())) ? {} : null),
});

describe("drawer outside-press check", () => {
  it("treats presses in a modal dialog or its backdrop as not outside the drawer", () => {
    expect(inModal(el(['[aria-modal="true"]']) as unknown as EventTarget)).toBe(true);
    expect(inModal(el(["[data-modal]"]) as unknown as EventTarget)).toBe(true);
  });
  it("still closes for presses on the map or other plain elements", () => {
    expect(inModal(el([]) as unknown as EventTarget)).toBe(false);
    expect(inModal(null)).toBe(false);
    expect(inModal({} as EventTarget)).toBe(false);
  });
});
