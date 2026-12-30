import { describe, expect, it } from "vitest";
import { trackSlide } from "./SlideToConfirm";

/** Drag to 200, end the slide with `last`, then let go once more. */
function slide(last: "pointerup" | "pointercancel") {
  const el = new EventTarget();
  const log: unknown[] = [];
  trackSlide(el, { move: (x) => log.push(x), end: (letGo) => log.push(letGo ? "let go" : "cancelled") });
  el.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 200 }));
  el.dispatchEvent(new Event(last));
  el.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 10 }));
  el.dispatchEvent(new Event("pointerup"));
  return log;
}

describe("a slide to arm", () => {
  it("counts as let go only when the pointer was released", () => {
    expect(slide("pointerup")).toEqual([200, "let go"]);
  });
  it("is cancelled, for good, when the system takes the pointer away", () => {
    expect(slide("pointercancel")).toEqual([200, "cancelled"]);
  });
});
