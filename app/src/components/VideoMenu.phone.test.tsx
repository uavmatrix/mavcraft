import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { VideoMenu, menuSpot, subRow } = await import("./VideoMenu");

describe("the video menu on a phone", () => {
  beforeEach(() => void Object.assign(useApp.getInitialState(), { videoMenu: { x: 100, y: 100 } }));

  it("scrolls inside the screen instead of running off its top", () => {
    const cls = renderToStaticMarkup(<VideoMenu />).match(/data-video-menu[^>]*class="([^"]*)"/)![1];
    expect(cls).toContain("overflow-y-auto");
    expect(cls).toMatch(/max-h-/);
  });

  it("offers nothing that needs a second window", () => {
    const html = renderToStaticMarkup(<VideoMenu />);
    expect(html).toContain("Record");
    for (const text of ["in a window", "Full screen"]) expect(html).not.toContain(text);
  });

  it("keeps a submenu open after a tap, which the browser also reports as the pointer coming in", () => {
    let open = false;
    const row = subRow(true, false, (next) => (open = typeof next === "function" ? next(open) : next));
    const tap = () => (row.onMouseEnter?.(), row.onClick());
    tap();
    expect(open).toBe(true);
    tap();
    expect(open).toBe(false);
  });

  it("moves up when a submenu makes it taller, and stops at the top edge", () => {
    const view = { w: 1133, h: 744 };
    expect(menuSpot({ x: 100, y: 200 }, { w: 280, h: 500 }, view)).toEqual({ x: 100, y: 200 });
    expect(menuSpot({ x: 100, y: 200 }, { w: 280, h: 650 }, view)).toEqual({ x: 100, y: 88 });
    expect(menuSpot({ x: 100, y: 200 }, { w: 280, h: 732 }, view)).toEqual({ x: 100, y: 6 });
    expect(menuSpot({ x: 100, y: 100 }, { w: 280, h: 700 }, { w: 640, h: 360 }).y).toBe(6);
  });
});
