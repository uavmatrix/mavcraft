import { describe, expect, it, vi } from "vitest";
import { keepMenusOffHeldControls } from "./heldControl";

/** A long press or right-click on something; `held`: it works while held. */
function ask(pointerType: string, held: boolean) {
  const doc = new EventTarget();
  const menu = vi.fn();
  const stop = keepMenusOffHeldControls(doc as Document);
  const e = new Event("contextmenu", { cancelable: true });
  Object.defineProperties(e, {
    pointerType: { value: pointerType },
    target: { value: { closest: (s: string) => (held && s === "[data-held]" ? {} : null) } },
    stopPropagation: { value: () => menu("stopped") },
  });
  doc.dispatchEvent(e);
  stop();
  return { native: !e.defaultPrevented, stopped: menu.mock.calls.length > 0 };
}

describe("a long press on a control that works while held", () => {
  it("opens no menu under a finger that holds a stick still", () => {
    expect(ask("touch", true)).toEqual({ native: false, stopped: true });
  });
  it("leaves a right-click, and a long press on anything else, alone", () => {
    expect(ask("mouse", true)).toEqual({ native: true, stopped: false });
    expect(ask("touch", false)).toEqual({ native: true, stopped: false });
  });
});
