import { describe, expect, it } from "vitest";
import { keyAction, swallowsKey, type KeyContext } from "./windowKeys";

const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({ key: k, ctrlKey: false, metaKey: false, altKey: false, ...mods });
const main: KeyContext = { popout: false, inField: false, paletteOpen: false, overlay: false };
const popout: KeyContext = { ...main, popout: true };

describe("shortcuts in every window", () => {
  it("open the palette with Ctrl+K or Cmd+K, also from a text field", () => {
    expect(keyAction(key("k", { ctrlKey: true }), main)).toEqual({ kind: "palette" });
    expect(keyAction(key("K", { metaKey: true }), { ...popout, inField: true })).toEqual({ kind: "palette" });
  });

  it("open the shortcuts dialog with ?", () => {
    expect(keyAction(key("?"), main)).toEqual({ kind: "shortcuts" });
    expect(keyAction(key("?"), popout)).toEqual({ kind: "shortcuts" });
    expect(keyAction(key("?"), { ...main, inField: true })).toBeNull();
  });

  it("are the same in a pop-out as in the main window", () => {
    for (const k of ["h", "V", "1", "5", "F11"]) expect(keyAction(key(k), popout)).toEqual(keyAction(key(k), main));
    expect(keyAction(key("3"), popout)).toEqual({ kind: "view", view: "setup" });
  });

  it("F and Esc work the window in a pop-out only", () => {
    expect(keyAction(key("f"), popout)).toEqual({ kind: "fullscreen" });
    expect(keyAction(key("Escape"), popout)).toEqual({ kind: "leaveFullscreen" });
    expect(keyAction(key("f"), main)).toBeNull();
    expect(keyAction(key("Escape"), main)).toBeNull();
  });

  it("leave Esc to an open menu or dialog", () => {
    expect(keyAction(key("Escape"), { ...popout, overlay: true })).toBeNull();
  });

  it("stay out of text fields, the open palette and modified keys", () => {
    expect(keyAction(key("h"), { ...popout, inField: true })).toBeNull();
    expect(keyAction(key("2"), { ...main, paletteOpen: true })).toBeNull();
    expect(keyAction(key("v", { altKey: true }), main)).toBeNull();
    expect(keyAction(key("f", { ctrlKey: true }), popout)).toBeNull();
  });

  it("a view key doesn't also type its digit into the new view's search box", () => {
    expect(swallowsKey(keyAction(key("4"), main)!)).toBe(true);
    expect(swallowsKey(keyAction(key("k", { ctrlKey: true }), main)!)).toBe(true);
    expect(swallowsKey(keyAction(key("h"), main)!)).toBe(false);
  });
});
