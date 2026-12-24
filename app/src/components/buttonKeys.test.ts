import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyFree } from "./ButtonPanel";

// The dialogs in the page: each its role, and whether it is on screen.
const page = (...dialogs: { role: string; shown: boolean }[]) => {
  const hits = (sel: string) => dialogs.filter((d) => sel.includes(`[role=${d.role}]`)).map((d) => ({ getClientRects: () => (d.shown ? [{}] : []) }));
  vi.stubGlobal("document", { querySelector: (sel: string) => hits(sel)[0] ?? null, querySelectorAll: hits });
};
const press = { repeat: false, defaultPrevented: false, target: null };

describe("keys bound to control panel buttons", () => {
  beforeEach(() => vi.stubGlobal("HTMLElement", class {}));
  afterEach(() => vi.unstubAllGlobals());

  it("work while the 3D terrain keeps its hidden dialog in the page", () => {
    page({ role: "dialog", shown: false });
    expect(keyFree(press)).toBe(true);
  });
  it("do nothing while a dialog or a confirmation is open", () => {
    page({ role: "dialog", shown: true });
    expect(keyFree(press)).toBe(false);
    page({ role: "alertdialog", shown: true });
    expect(keyFree(press)).toBe(false);
  });
  it("do nothing for a held key or one that was already used", () => {
    page();
    expect(keyFree(press)).toBe(true);
    expect(keyFree({ ...press, repeat: true })).toBe(false);
    expect(keyFree({ ...press, defaultPrevented: true })).toBe(false);
  });
});
