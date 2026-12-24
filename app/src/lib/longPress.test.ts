import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchLongPress } from "./longPress";

/** A page with one thing on it; `menu`: it opens a menu on a right-click. */
function page(menu: boolean, inField = false) {
  const doc = Object.assign(new EventTarget(), { body: new EventTarget() });
  const got: { x: number; y: number }[] = [];
  const target = {
    closest: () => (inField ? {} : null),
    dispatchEvent: (e: MouseEvent) => {
      got.push({ x: e.clientX, y: e.clientY });
      if (menu) e.preventDefault();
      doc.body.dispatchEvent(new Event("contextmenu"));
      return true;
    },
  };
  const touch = (type: string, points: [number, number][]) => {
    const e = new Event(type, { cancelable: true });
    Object.defineProperties(e, { target: { value: target }, touches: { value: points.map(([clientX, clientY]) => ({ clientX, clientY, screenX: 0, screenY: 0 })) } });
    doc.dispatchEvent(e);
    return e;
  };
  watchLongPress({ document: doc, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout } as unknown as Window);
  return { got, touch };
}

describe("a long press on an iPhone or iPad", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "PointerEvent",
      class extends Event {
        clientX: number;
        clientY: number;
        constructor(type: string, o: MouseEventInit) {
          super(type, o);
          this.clientX = o.clientX!;
          this.clientY = o.clientY!;
        }
      },
    );
  });
  afterEach(() => (vi.useRealTimers(), vi.unstubAllGlobals()));

  it("opens the menu a right-click opens, and lifting the finger doesn't tap on it", () => {
    const { got, touch } = page(true);
    touch("touchstart", [[120, 80]]);
    vi.advanceTimersByTime(450);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(got).toEqual([{ x: 120, y: 80 }]);
    expect(touch("touchend", []).defaultPrevented).toBe(true);
    // The next tap is a tap again.
    touch("touchstart", [[120, 80]]);
    expect(touch("touchend", []).defaultPrevented).toBe(false);
  });

  it("a second finger after the menu opened doesn't turn the lift into a tap", () => {
    const { touch } = page(true);
    touch("touchstart", [[120, 80]]);
    vi.advanceTimersByTime(600);
    touch("touchstart", [[120, 80], [300, 200]]);
    expect(touch("touchend", [[120, 80]]).defaultPrevented).toBe(true);
    expect(touch("touchend", []).defaultPrevented).toBe(true);
  });

  it("a long press on something without a menu stays an ordinary press", () => {
    const { got, touch } = page(false);
    touch("touchstart", [[1, 1]]);
    vi.advanceTimersByTime(900);
    expect(got).toHaveLength(1);
    expect(touch("touchend", []).defaultPrevented).toBe(false);
  });

  it("dragging, pinching, a short tap and a text field open nothing", () => {
    const a = page(true);
    a.touch("touchstart", [[100, 100]]);
    a.touch("touchmove", [[112, 100]]);
    vi.advanceTimersByTime(900);
    a.touch("touchstart", [[100, 100]]);
    a.touch("touchstart", [[100, 100], [200, 100]]);
    vi.advanceTimersByTime(900);
    a.touch("touchstart", [[100, 100]]);
    a.touch("touchend", []);
    vi.advanceTimersByTime(900);
    expect(a.got).toEqual([]);
    const field = page(true, true);
    field.touch("touchstart", [[100, 100]]);
    vi.advanceTimersByTime(900);
    expect(field.got).toEqual([]);
  });
});
