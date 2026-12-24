import { describe, expect, it } from "vitest";
import { tabTarget, topDialog } from "./modalFocus";

type El = { name: string; hasAttribute: (a: string) => boolean; getClientRects: () => unknown[] };
const control = (name: string, o: { off?: boolean; hidden?: boolean } = {}): El => ({ name, hasAttribute: (a) => a === "disabled" && !!o.off, getClientRects: () => (o.hidden ? [] : [{}]) });
const dialog = (items: El[]) => ({ querySelectorAll: () => items, contains: (x: unknown) => items.includes(x as El) }) as unknown as HTMLElement;
const to = (d: HTMLElement, at: El | null, back = false) => (tabTarget(d, at as unknown as Element, back) as unknown as El | null)?.name ?? null;

describe("Tab in an open dialog", () => {
  const cancel = control("cancel");
  const more = control("more");
  const ok = control("ok");
  const d = dialog([cancel, more, ok, control("off", { off: true }), control("gone", { hidden: true })]);

  it("goes from the last control to the first, and back", () => {
    expect(to(d, ok)).toBe("cancel");
    expect(to(d, cancel, true)).toBe("ok");
  });
  it("is left to the browser in between", () => {
    expect(to(d, cancel)).toBeNull();
    expect(to(d, more)).toBeNull();
    expect(to(d, more, true)).toBeNull();
  });
  it("comes in from the page behind", () => {
    expect(to(d, control("Fly"))).toBe("cancel");
    expect(to(d, null, true)).toBe("ok");
  });
  it("does nothing in a dialog without controls", () => {
    expect(to(dialog([]), null)).toBeNull();
  });
});

describe("the dialog on top", () => {
  const box = (name: string, z: number, shown = true) => ({ name, z, getClientRects: () => (shown ? [{}] : []), getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }), contains: (x: unknown) => (x as { name: string })?.name === name });
  const doc = (...all: ReturnType<typeof box>[]) =>
    ({ querySelectorAll: () => all, elementFromPoint: () => all.filter((b) => b.getClientRects().length).sort((a, b) => b.z - a.z)[0] ?? null }) as unknown as Document;

  it("is the one that covers the others, not the last in the page", () => {
    expect(topDialog(doc(box("confirm", 3), box("rename", 2)))).toMatchObject({ name: "confirm" });
  });
  it("is never one that is hidden", () => {
    expect(topDialog(doc(box("attribution", 1, false)))).toBeNull();
    expect(topDialog(doc(box("confirm", 1), box("attribution", 2, false)))).toMatchObject({ name: "confirm" });
  });
});

describe("dialogs over a dimmed page", () => {
  const files = import.meta.glob("../**/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("are marked modal, so Tab stays in them", () => {
    const missing: string[] = [];
    // The dialog follows its dimmed backdrop within a few lines.
    for (const [f, s] of Object.entries(files))
      for (const m of s.matchAll(/fixed inset-0 [^"]*bg-black\/\d+ grid[^"]*"/g)) if (!/aria-modal="true"/.test(s.slice(Math.max(0, m.index - 200), m.index + 500))) missing.push(f);
    expect(missing).toEqual([]);
  });
});
