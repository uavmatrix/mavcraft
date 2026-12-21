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

  it("still says HUD when the minimized HUD has video under it", () => {
    const init = useApp.getInitialState();
    Object.assign(init, { view: "fly", settings: { ...init.settings, minimized: ["mainPanel"], videoAutoStart: true, videoUrl: "udp://0.0.0.0:5600" } });
    const html = renderToStaticMarkup(<Rail />);
    expect(chips(html)[0]).toMatch(/^HUD/);
    expect(html).not.toContain(">Cam 1<");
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
