// Pop-out windows must work like the main window. They get their menus,
// shortcuts, palette, confirm dialog and toasts from one place
// (WindowShell.tsx), so a feature added there works in every window. This
// fails when a pop-out stops using the shell, or renders its own copy of
// something the shell already gives it.
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../**/*.tsx", { query: "?raw", import: "default", eager: true });
const src = (path: string) => {
  const s = sources[path];
  if (s === undefined) throw new Error(`missing ${path}`);
  return s;
};

const POPOUTS = ["./DetachedHud.tsx", "./DetachedVideo.tsx", "./DetachedMap.tsx", "./DetachedPage.tsx", "./GadgetBoard.tsx"];
const SHARED = ["VideoMenu", "SendersWarning", "AddCameraMenu", "FleetOverlays", "MapOverlays", "PageMenu", "CommandPalette", "ConfirmDialog", "Toasts"];

describe("pop-out windows", () => {
  it("each pop-out entry in main.tsx is one of the known pop-outs", () => {
    const main = src("../main.tsx");
    const rendered = [...main.matchAll(/<(Detached\w+|GadgetBoard)\b/g)].map((m) => `./${m[1]}.tsx`);
    expect(new Set(rendered)).toEqual(new Set(POPOUTS));
  });

  for (const file of POPOUTS) {
    it(`${file} sits in the shared window shell`, () => {
      const s = src(file);
      expect(s).toMatch(/<PopoutShell\b/);
      // No own copies: the shell renders these once.
      for (const c of SHARED) expect(s, `${file} renders <${c}> itself`).not.toMatch(new RegExp(`<${c}\\b`));
      // No own keyboard handling: shortcuts come from useWindowKeys (claimKey for a window's own keys).
      expect(s).not.toMatch(/addEventListener\(\s*["']keydown/);
    });
  }

  it("the main window uses the same overlays and shortcuts", () => {
    const app = src("../App.tsx");
    expect(app).toMatch(/<SharedOverlays\b/);
    expect(app).toMatch(/useWindowKeys\(/);
    for (const c of SHARED) expect(app, `App renders <${c}> outside SharedOverlays`).not.toMatch(new RegExp(`<${c}\\b`));
  });

  it("the shell renders every shared overlay", () => {
    const shell = src("./WindowShell.tsx");
    for (const c of SHARED) expect(shell).toMatch(new RegExp(`<${c}\\b`));
  });

  it("keeps Tab in an open dialog", () => {
    expect(sources["./WindowShell.tsx"]).toMatch(/function SharedOverlays\(\) \{[^]*?useModalFocus\(\)/);
  });

  it("the HUD window has the HUD right-click menu", () => {
    expect(src("./DetachedHud.tsx")).toMatch(/onContextMenu=\{openVideoMenu\}/);
  });
});
