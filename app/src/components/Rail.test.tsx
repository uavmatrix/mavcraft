import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { Rail } from "./Rail";

// Server rendering reads zustand's initial state, so the tests set that one.
function setApp(view: "fly" | "plan", minimized: string[]) {
  const init = useApp.getInitialState();
  Object.assign(init, { view, settings: { ...init.settings, minimized, videoAutoStart: false } });
}

const chips = (html: string) => [...html.matchAll(/aria-label="Restore: ([^"]+)"/g)].map((m) => m[1]);

describe("minimized views in the navigation", () => {
  it("shows a minimized HUD as a chip in the left navigation on the Fly view", () => {
    setApp("fly", ["mainPanel"]);
    const html = renderToStaticMarkup(<Rail />);
    expect(html).toContain("data-minimized-chips");
    expect(chips(html)).toEqual(["HUD"]);
  });

  it("marks each hidden view with an edge line and a label that names it with Show", () => {
    setApp("fly", ["mainPanel", "telemetry"]);
    const html = renderToStaticMarkup(<Rail />);
    expect(html.match(/data-hidden-edge/g)).toHaveLength(2);
    expect([...html.matchAll(/data-hidden-label="([^"]+)"/g)].map((m) => m[1])).toEqual(["mainPanel", "telemetry"]);
    expect([...html.matchAll(/data-hidden-show="([^"]+)"/g)].map((m) => m[1])).toEqual(["mainPanel", "telemetry"]);
  });

  it("still says HUD when the minimized HUD has video under it", () => {
    const init = useApp.getInitialState();
    Object.assign(init, { view: "fly", settings: { ...init.settings, minimized: ["mainPanel"], videoAutoStart: true, videoUrl: "udp://0.0.0.0:5600" } });
    const html = renderToStaticMarkup(<Rail />);
    expect(chips(html)[0]).toMatch(/^HUD/);
    expect(html).not.toContain(">Cam 1<");
  });

  const setMain = (over: object, app: object = {}) => {
    const init = useApp.getInitialState();
    Object.assign(init, { view: "fly", mapDetached: false, ...app, settings: { ...init.settings, minimized: ["mainPanel"], videoAutoStart: true, videoUrl: "udp://0.0.0.0:5600", mainView: "map", hudOverVideo: "full", ...over } });
    return renderToStaticMarkup(<Rail />);
  };

  it("says Map when the views are swapped and the small panel is the map", () => {
    const html = setMain({ mainView: "video" });
    expect(chips(html)).toEqual(["Map"]);
    expect(html).toContain('aria-label="Open in its own window: Map"');
    // The HUD swaps with the map without video too.
    expect(chips(setMain({ mainView: "video", videoAutoStart: false }))).toEqual(["Map"]);
  });

  it("names the camera and the HUD apart when the HUD has its own panel", () => {
    expect(chips(setMain({ hudOverVideo: "off", minimized: ["mainPanel", "hudPanel"] }))).toEqual(["Camera 1", "HUD"]);
    // The HUD is in its own window: only the camera is left in the panel.
    expect(chips(setMain({}, { hudDetached: true }))).toEqual(["Camera 1"]);
    useApp.getInitialState().hudDetached = false;
    // The overlay is back on: that HUD panel is gone, so it has no chip.
    expect(chips(setMain({ minimized: ["mainPanel", "hudPanel"] }))).toEqual(["HUD"]);
  });

  it("has no chip for a panel that is not in the view", () => {
    expect(setMain({}, { mapDetached: true })).not.toContain("data-minimized-chips");
    setMain({}); // put the map back for the tests below
  });

  it("shows nothing when nothing is minimized, or away from the Fly view", () => {
    setApp("fly", []);
    expect(renderToStaticMarkup(<Rail />)).not.toContain("data-minimized-chips");
    setApp("plan", ["mainPanel"]);
    expect(renderToStaticMarkup(<Rail />)).not.toContain("data-minimized-chips");
  });
});

describe("minimized chip look", () => {
  it("uses a short label, a Hidden caption, and no amber warning colours", () => {
    setApp("fly", ["mainPanel", "telemetry"]);
    const html = renderToStaticMarkup(<Rail />);
    expect(chips(html)).toEqual(["HUD", "Telemetry"]);
    expect(html).toContain(">Hidden<");
    expect(html).toContain(">Telem<");
    expect(html).not.toContain("text-warn");
    expect(html).not.toContain("data-rec");
  });
});

describe("many minimized views", () => {
  it("folds more than three into one Hidden button with a count", () => {
    const init = useApp.getInitialState();
    const tiles = ["udp://a", "udp://b", "udp://c"].map((url) => ({ url, x: 0, y: 0, w: 320 }));
    Object.assign(init, {
      view: "fly",
      settings: { ...init.settings, videoAutoStart: false, videoTiles: tiles, minimized: ["telemetry", ...tiles.map((v) => v.url)] },
    });
    const html = renderToStaticMarkup(<Rail />);
    expect(html).toContain("data-hidden-list");
    expect(html).toContain(">4<");
    expect(chips(html)).toEqual([]);
  });
});
