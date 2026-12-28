import { afterEach, describe, expect, it, vi } from "vitest";
import { onEscape } from "./onEscape";
import gadgets from "../components/AddGadget.tsx?raw";
import buttons from "../components/ButtonPanel.tsx?raw";
import picker from "../components/FieldPicker.tsx?raw";
import hudEditor from "../components/HudEditor.tsx?raw";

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

  it("closes only the newest when one was opened from another", () => {
    const on = new Set<(e: unknown) => void>();
    vi.stubGlobal("window", { addEventListener: (_: string, l: never) => on.add(l), removeEventListener: (_: string, l: never) => on.delete(l) });
    const menu = vi.fn();
    const offMenu = onEscape(menu);
    // Gone as soon as it is closed, as when React draws again between two listeners.
    const picker = vi.fn(() => offPicker());
    const offPicker = onEscape(picker);
    press(on, "Escape");
    expect([menu.mock.calls.length, picker.mock.calls.length]).toEqual([0, 1]);
    press(on, "Escape");
    expect([menu.mock.calls.length, picker.mock.calls.length]).toEqual([1, 1]);
    offMenu();
  });

  it("is the value picker's before the HUD editor's or the button editor's", () => {
    expect(picker).toMatch(/onEscape\(\(\) => close\.current\(\)\)/);
    expect(hudEditor).toMatch(/onEscape\(\(\) => escRef\.current\(\)\)/);
    expect(hudEditor).not.toMatch(/key === "Escape"/);
    // Nor are the keys typed in its search the layout's undo.
    expect(hudEditor).toMatch(/closest\?\.\("\[data-field-picker\]"\)\) return;/);
    expect(buttons).not.toMatch(/key === "Escape" && onClose/);
  });

  it("closes the Gadget menu", () => {
    const menu = gadgets.slice(gadgets.indexOf("function AddGadgetButton"), gadgets.indexOf("ref={ref} data-add-gadget"));
    expect(menu).toMatch(/onEscape\(\(\) => setOpen\(false\)\)/);
  });
});
