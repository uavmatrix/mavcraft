import { describe, expect, it } from "vitest";

// One meaning per icon, across the whole app (lucide-react names):
//   ArrowLeftRight         swap with the main view (HUD/video panel ⇄ map)
//   SquareArrowOutUpRight  pop out / open in its own window
//   Globe                  open a web page in the browser
//   ArrowRight             go to a page, drawer or setting inside the app
//   PanelsTopLeft          move a gadget or group to another window (Fly view, map window, gadget board)
//   ToggleRight            a button that toggles between two actions
// ExternalLink draws the same picture as SquareArrowOutUpRight and AppWindow
// read as "window", and ArrowRightLeft looks like the swap arrows, so they
// aren't used. This sweep fails when one comes back, or when ArrowLeftRight
// turns up somewhere that isn't a swap.

const sources = import.meta.glob(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const lucideNames = (text: string) => {
  const m = text.match(/import\s*\{([^}]*)\}\s*from\s*"lucide-react"/);
  return m ? m[1].split(",").map((n) => n.trim()) : [];
};

describe("icons keep one meaning", () => {
  it("never uses icons that read as another action", () => {
    const bad: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      for (const n of lucideNames(text)) if (["ExternalLink", "ArrowRightLeft", "AppWindow"].includes(n)) bad.push(`${file}: ${n}`);
    }
    expect(bad).toEqual([]);
  });

  it("uses the swap arrows only for swapping with the main view", () => {
    const users = Object.entries(sources)
      .filter(([, text]) => lucideNames(text).includes("ArrowLeftRight"))
      .map(([file]) => file)
      .sort();
    expect(users).toEqual(["../components/VideoMenu.tsx", "../views/FlyView.tsx"]);
  });
});
