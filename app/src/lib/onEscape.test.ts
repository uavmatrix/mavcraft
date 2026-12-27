import { afterEach, describe, expect, it, vi } from "vitest";
import { onEscape } from "./onEscape";
import gadgets from "../components/AddGadget.tsx?raw";

const press = (listeners: Set<(e: unknown) => void>, key: string) => {
  const e = { key, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true) };
  listeners.forEach((l) => l(e));
  return e;
};

describe("Escape in an open menu", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("closes the menu and is used up, until the menu is gone", () => {
    const on = new Set<(e: unknown) => void>();
    vi.stubGlobal("window", { addEventListener: (_: string, l: never) => on.add(l), removeEventListener: (_: string, l: never) => on.delete(l) });
    const close = vi.fn();
    const off = onEscape(close);
    expect(press(on, "a").defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(press(on, "Escape").defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    off();
    expect(press(on, "Escape").defaultPrevented).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the Gadget menu", () => {
    const menu = gadgets.slice(gadgets.indexOf("function AddGadgetButton"), gadgets.indexOf("ref={ref} data-add-gadget"));
    expect(menu).toMatch(/onEscape\(\(\) => setOpen\(false\)\)/);
  });
});
