import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { TouchRail, MorePage } = await import("./TouchRail");
const { APP_TABS, Drawer, FLIGHT_TABS } = await import("./Drawers");

const labels = (html: string) => [...html.matchAll(/touch-tile-label[^>]*>([^<]*)</g)].map((m) => m[1]);

describe("the navigation on phones and tablets", () => {
  beforeEach(() => void Object.assign(useApp.getInitialState(), { version: { version: "9.8.7" }, drawer: null, appDrawer: null }));

  it("the rail has the three views and More, and nothing else", () => {
    const html = renderToStaticMarkup(<TouchRail />);
    expect([...html.matchAll(/<button aria-label="([^"]*)"/g)].map((m) => m[1])).toEqual(["Fly", "Plan", "Setup", "More"]);
    expect(html).not.toContain("9.8.7");
  });

  it("More has every drawer, the other views and the version", () => {
    const html = renderToStaticMarkup(<MorePage states={{}} close={() => {}} />);
    // Every drawer has a tile, plus the joystick, Params, Tools and Plugins.
    expect(labels(html)).toHaveLength(FLIGHT_TABS.length + APP_TABS.length + 4);
    for (const name of ["Vehicle", "Safety", "Params", "Tools", "Plugins", "Logs", "Help"]) expect(labels(html)).toContain(name);
    expect(html).toContain("9.8.7");
  });

  it("drawers open beside the rail, so the flight buttons at the other edge stay free", () => {
    Object.assign(useApp.getInitialState(), { drawer: "status" });
    expect(renderToStaticMarkup(<Drawer side="right" />)).toMatch(/<aside data-side="left"/);
  });
});
