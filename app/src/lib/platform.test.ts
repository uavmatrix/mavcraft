import { describe, expect, it } from "vitest";
import { blockedByViewOnly, mobileDefaultsSince, phoneSized } from "./platform";

describe("platform", () => {
  it("tells a phone from a tablet by its short side", () => {
    expect(phoneSized(915, 412)).toBe(true);
    expect(phoneSized(1280, 800)).toBe(false);
  });
  it("stops presses on action controls only while view only", () => {
    // A stand-in element: inside an action control or not.
    const el = (inAction: boolean) => ({ closest: (sel: string) => (sel === "[data-action]" && inAction ? {} : null) }) as unknown as Element;
    expect(blockedByViewOnly(el(true), true)).toBe(true);
    expect(blockedByViewOnly(el(true), false)).toBe(false);
    expect(blockedByViewOnly(el(false), true)).toBe(false);
    expect(blockedByViewOnly(null, true)).toBe(false);
  });
  it("applies each phone default once", () => {
    expect(mobileDefaultsSince(0)).toEqual({ teleStrip: false });
    expect(mobileDefaultsSince(1)).toEqual({});
  });
});
