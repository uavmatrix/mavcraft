import { expect, it } from "vitest";

// Tailwind's group-hover does nothing on a touch screen, so what only shows
// under the mouse stays invisible there for good. A button hidden this way
// needs a `pointer-coarse:` class (or `[@media(hover:none)]:`) that shows it.
const sources = import.meta.glob(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const HIDDEN = /(^|\s)(opacity-0|hidden|invisible)(\s|$)/;
const SHOWN_BY_MOUSE = /group-hover(\/\w+)?:(opacity-100|visible|block|flex|grid|inline-\w+)(?=\s|$)/;
const SHOWN_BY_TOUCH = /(pointer-coarse|\[@media\(hover:none\)\]):(opacity-100|visible|block|flex|grid|inline-\w+)/;

/** Class lists in `text` that only a mouse can make visible: any order, also over several lines. */
function mouseOnly(text: string): string[] {
  const lists = [...text.matchAll(/"[^"`]*"|`[^"`$]*(?=`|\$\{)|\}[^"`{}$]*(?=`|\$\{)/g)].map((m) => m[0].replace(/^["`}]|"$/g, ""));
  return lists.filter((c) => HIDDEN.test(c) && SHOWN_BY_MOUSE.test(c) && !SHOWN_BY_TOUCH.test(c));
}

/** How many of them a file may have: shown some other way on a touch screen, or not used there. */
const FINE: Record<string, number> = {
  "../components/GadgetGroup.tsx": 2, // handles of the desktop's gadgets
  "../components/Gadgets.tsx": 2,
  "../components/GadgetTile.tsx": 1, // a hint; the whole tile is the button
  "../components/Rail.tsx": 2, // the desktop's rail (TouchRail on touch)
  "../components/ReplayVideo.tsx": 1, // file name, no button
  "../views/FlyView.tsx": 1, // drag handle of the desktop's video panel
  "../views/StartView.tsx": 1, // the card's action in words; the whole card is the button
  "../views/tools/LogsHome.tsx": 1, // shown on the row that was tapped
};

it("finds class lists that only a mouse makes visible", () => {
  expect(mouseOnly('className="h-6 opacity-0 group-hover:opacity-100"')).toHaveLength(1);
  expect(mouseOnly('className="h-6 group-hover:opacity-100 opacity-0"')).toHaveLength(1);
  expect(mouseOnly('className="hidden group-hover/row:flex"')).toHaveLength(1);
  expect(mouseOnly("className={`invisible\n  group-hover:visible ${x}`}")).toHaveLength(1);
  expect(mouseOnly('className={on ? "" : "opacity-0 group-hover:opacity-100"}')).toHaveLength(1);
  expect(mouseOnly('className="opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100"')).toHaveLength(0);
  expect(mouseOnly('className="opacity-60 group-hover:opacity-100"')).toHaveLength(0);
});

it("shows every hover-only button on a touch screen", () => {
  const found = Object.fromEntries(Object.entries(sources).flatMap(([file, text]) => (mouseOnly(text).length ? [[file, mouseOnly(text).length]] : [])));
  expect(found).toEqual(FINE);
});
