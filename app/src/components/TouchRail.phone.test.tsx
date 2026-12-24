import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { TouchRail, MorePage } = await import("./TouchRail");
const { APP_TABS, Drawer, FLIGHT_TABS } = await import("./Drawers");

const { TopBar } = await import("./TopBar");
const { hudBoxes } = await import("../lib/hudLayout");

const labels = (html: string) => [...html.matchAll(/touch-tile-label[^>]*>([^<]*)</g)].map((m) => m[1]);

describe("the navigation on phones and tablets", () => {
  beforeEach(() => void Object.assign(useApp.getInitialState(), { version: { version: "9.8.7" }, drawer: null, appDrawer: null }));

  it("the rail has the three views and More, and nothing else", () => {
    const html = renderToStaticMarkup(<TouchRail />);
    expect([...html.matchAll(/<button aria-label="([^"]*)"/g)].map((m) => m[1])).toEqual(["Fly", "Plan", "Setup", "More"]);
    expect(html).not.toContain("9.8.7");
  });

  it("the logo is a button back to the Start screen", () => {
    expect(renderToStaticMarkup(<TouchRail />)).toMatch(/<button[^>]*aria-label="Back to the start screen"[^>]*data-home/);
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

  it("more than one hidden view shares one button, so More stays on a low screen", () => {
    const minimized = useApp.getInitialState().settings.minimized;
    Object.assign(useApp.getInitialState(), { view: "fly", settings: { ...useApp.getInitialState().settings, minimized: ["telemetry", "fleetPanel", "mainPanel"] } });
    const html = renderToStaticMarkup(<TouchRail />);
    Object.assign(useApp.getInitialState(), { settings: { ...useApp.getInitialState().settings, minimized } });
    expect(html).toContain("data-minimized-chips");
    expect(html).not.toContain("data-hidden-chip");
  });

  it("the top bar says how far a parameter download is in a few characters", () => {
    Object.assign(useApp.getInitialState(), { paramProgress: { received: 410, total: 938 } });
    const html = renderToStaticMarkup(<TopBar />);
    Object.assign(useApp.getInitialState(), { paramProgress: null });
    expect(html).toContain("43%");
    expect(html).not.toMatch(/>[^<]*410[^<]*</);
  });

  it("the HUD's last message has its box above the battery and GPS line", () => {
    const { messages, gps, battery } = hudBoxes(640, 322, 0, []);
    expect(messages.y + messages.h).toBeLessThanOrEqual(gps.y);
    expect(messages.y + messages.h).toBeLessThan(battery.y + battery.h);
  });
});
