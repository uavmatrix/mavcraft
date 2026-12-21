import { describe, expect, it } from "vitest";
import { keyAction, shortcutKey, swallowsKey, type KeyContext } from "./windowKeys";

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

describe("other keyboard layouts", () => {
  const ctrl = { ctrlKey: true, metaKey: false, altKey: false };
  const plain = { ctrlKey: false, metaKey: false, altKey: false };

  it.each([
    ["Greek", "κ"],
    ["Russian", "л"],
    ["Hebrew", "ל"],
    ["Arabic", "ن"],
  ])("open the palette with Ctrl+K on a %s keyboard", (_name, typed) => {
    expect(keyAction({ key: typed, code: "KeyK", ...ctrl }, main)).toEqual({ kind: "palette" });
  });

  it("switch views and the HUD where the letter or digit is typed differently", () => {
    expect(keyAction({ key: "η", code: "KeyH", ...plain }, main)).toEqual({ kind: "hud" });
    expect(keyAction({ key: "&", code: "Digit1", ...plain }, main)).toEqual({ kind: "view", view: "fly" });
    expect(keyAction({ key: "\u0663", code: "Digit3", ...plain }, main)).toEqual({ kind: "view", view: "setup" });
    expect(keyAction({ key: "؟", code: "Slash", shiftKey: true, ...plain }, main)).toEqual({ kind: "shortcuts" });
  });

  it("go by the letter on Latin layouts, wherever it is", () => {
    // Dvorak has T where QWERTY has K, and French has Z where QWERTY has W.
    expect(shortcutKey({ key: "t", code: "KeyK" })).toBe("t");
    expect(shortcutKey({ key: "Z", code: "KeyW", shiftKey: true })).toBe("z");
    expect(shortcutKey({ key: "!", code: "Digit1", shiftKey: true })).toBe("!");
    expect(shortcutKey({ key: "Enter", code: "Enter" })).toBe("enter");
    // AltGr on a Polish or Latvian keyboard types a letter; Windows reports it as Ctrl+Alt.
    expect(shortcutKey({ key: "ś", code: "KeyS" })).toBe("ś");
    expect(keyAction({ key: "ķ", code: "KeyK", ctrlKey: true, metaKey: false, altKey: true }, main)).toBeNull();
  });

  it("take the Arabic B, which types two letters", () => {
    expect(shortcutKey({ key: "لا", code: "KeyB" })).toBe("b");
  });
});
