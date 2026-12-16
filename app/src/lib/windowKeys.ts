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

export function keyAction(e: KeyInput, c: KeyContext): KeyAction | null {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") return { kind: "palette" };
  if (e.key === "F11") return { kind: "fullscreen" };
  if (c.paletteOpen || c.inField || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (c.popout) {
    if (e.key === "f" || e.key === "F") return { kind: "fullscreen" };
    if (e.key === "Escape") return c.overlay ? null : { kind: "leaveFullscreen" };
  }
  if (e.key === "?") return { kind: "shortcuts" };
  if (e.key === "h" || e.key === "H") return { kind: "hud" };
  if (e.key === "v" || e.key === "V") return { kind: "swap" };
  if (/^[1-5]$/.test(e.key)) return { kind: "view", view: VIEWS[Number(e.key) - 1] };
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
