import { describe, expect, it } from "vitest";
import { shouldSpringBack } from "./SlideToConfirm";

describe("slide to confirm", () => {
  it("springs back when let go early, not while held", () => {
    expect(shouldSpringBack({ dragging: false, keyed: false, x: 50 })).toBe(true);
    expect(shouldSpringBack({ dragging: true, keyed: false, x: 50 })).toBe(false);
    expect(shouldSpringBack({ dragging: false, keyed: false, x: 0 })).toBe(false);
    expect(shouldSpringBack({ dragging: false, keyed: false, x: 50, busy: true })).toBe(false);
  });

  it("keeps a thumb moved with the arrow keys, so it can reach the end", () => {
    // Before, every ArrowRight sprang straight back and the keys never armed.
    expect(shouldSpringBack({ dragging: false, keyed: true, x: 50 })).toBe(false);
  });
});
