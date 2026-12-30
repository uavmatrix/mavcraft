import { expect, it } from "vitest";

// Tailwind's group-hover does nothing on a touch screen, so what is only shown
// under the mouse there stays invisible for good. Buttons that are hidden this
// way need `pointer-coarse:opacity-100`.
const sources = import.meta.glob(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const HOVER_ONLY = /(?<!:)opacity-0\b[^\n]*group-hover(\/\w+)?:opacity-100/;
const TOUCH = /pointer-coarse:opacity-100|\[@media\(hover:none\)\]:opacity-100/;

/** Shown some other way on a touch screen, or not used there. */
const FINE = [
  "../components/GadgetGroup.tsx", // handles of the desktop's gadgets
  "../components/Gadgets.tsx",
  "../components/GadgetTile.tsx", // a hint; the whole tile is the button
  "../components/PageMenu.tsx", // pages open in windows of their own on the desktop
  "../components/Rail.tsx", // the desktop rail (TouchRail on touch)
  "../components/ReplayVideo.tsx", // file name, no button
  "../views/FlyView.tsx", // drag handle of the desktop's video panel
  "../views/tools/LogsHome.tsx", // shown on the row that was tapped
];

it("shows every hover-only button on a touch screen", () => {
  const hidden = Object.entries(sources).flatMap(([file, text]) => (text.split("\n").some((l) => HOVER_ONLY.test(l) && !TOUCH.test(l)) ? [file] : []));
  expect(hidden.filter((f) => !FINE.includes(f))).toEqual([]);
});
