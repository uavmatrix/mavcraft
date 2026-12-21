// Keyboard shortcuts shared by the main window and every pop-out, so a key
// does the same thing wherever the operator's focus is. Pop-outs add F (full
// screen) and Esc (leave full screen). A window can claim a key first (the
// video window's H shows or hides its own HUD).
import type { View } from "./store";

export const VIEWS: View[] = ["fly", "plan", "setup", "params", "tools"];

export type KeyAction =
  | { kind: "palette" }
  | { kind: "shortcuts" }
  | { kind: "fullscreen" }
  | { kind: "leaveFullscreen" }
  | { kind: "hud" }
  | { kind: "swap" }
  | { kind: "view"; view: View };

export interface KeyInput {
  key: string;
  /** The key's place on the keyboard ("KeyK"), whatever letter the layout puts there. */
  code?: string;
  shiftKey?: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

export interface KeyContext {
  popout: boolean;
  /** The key goes to a text field. */
  inField: boolean;
  paletteOpen: boolean;
  /** A menu or dialog is open (Esc is theirs). */
  overlay: boolean;
}

/**
 * The key a shortcut is compared with, in lower case. Greek, Arabic, Hebrew and
 * Cyrillic layouts type "κ", "ن" or "л" where the K is, and French and Czech ones type "&"
 * or "+" on the 1: there the key's place counts. Layouts with Latin letters go by the letter.
 */
export function shortcutKey(e: { key: string; code?: string; shiftKey?: boolean }): string {
  if (e.key === "?" || e.key === "\u061f" || e.key === "\uff1f") return "?";
  const digit = /^Digit(\d)$/.exec(e.code ?? "")?.[1];
  if (digit && !e.shiftKey) return digit;
  // Latin letters stay what they are, "ś" from AltGr+S too. Arabic types two letters ("لا") on the B.
  const letter = /^Key([A-Z])$/.exec(e.code ?? "")?.[1];
  if (letter && /\p{L}/u.test(e.key) && !/\p{Script=Latin}/u.test(e.key)) return letter.toLowerCase();
  return e.key.toLowerCase();
}

export function keyAction(e: KeyInput, c: KeyContext): KeyAction | null {
  const key = shortcutKey(e);
  if ((e.metaKey || e.ctrlKey) && key === "k") return { kind: "palette" };
  if (e.key === "F11") return { kind: "fullscreen" };
  if (c.paletteOpen || c.inField || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (c.popout) {
    if (key === "f") return { kind: "fullscreen" };
    if (e.key === "Escape") return c.overlay ? null : { kind: "leaveFullscreen" };
  }
  if (key === "?") return { kind: "shortcuts" };
  if (key === "h") return { kind: "hud" };
  if (key === "v") return { kind: "swap" };
  if (/^[1-5]$/.test(key)) return { kind: "view", view: VIEWS[Number(key) - 1] };
  return null;
}

/**
 * Keys whose default must not happen. A view key ("4" for Params) also has to
 * stop the character: the new view focuses its search box before the key's
 * text is inserted, so Params would open with "4" in the search and no rows.
 */
export function swallowsKey(a: KeyAction): boolean {
  return a.kind === "palette" || a.kind === "fullscreen" || a.kind === "view";
}
