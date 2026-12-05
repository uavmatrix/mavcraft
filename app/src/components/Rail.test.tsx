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

  it("shows nothing when nothing is minimized, or away from the Fly view", () => {
    setApp("fly", []);
    expect(renderToStaticMarkup(<Rail />)).not.toContain("data-minimized-chips");
    setApp("plan", ["mainPanel"]);
    expect(renderToStaticMarkup(<Rail />)).not.toContain("data-minimized-chips");
  });
});
