// Where the Connect ID of a `uavcast-link:` ends up in the Connections drawer.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { DEFAULT_SETTINGS, useApp } from "../lib/store";
import { openAddDrone, useFleet } from "../lib/fleet";
import { Drawer } from "./Drawers";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const UDP = "udpin:0.0.0.0:14550";

/** The drawer's forms for a Connect ID, in order: whether a link's ID goes there. */
function forms(app: object, fleet: object, connectTab: "nearby" | "uavcast") {
  const a = { drawer: "link" as const, ...app, settings: { ...DEFAULT_SETTINGS, connectTab } };
  useApp.setState(a);
  useFleet.setState(fleet);
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), a);
  Object.assign(useFleet.getInitialState(), fleet);
  const html = renderToStaticMarkup(<Drawer side="left" />) + renderToStaticMarkup(<Drawer side="right" />);
  return [...html.matchAll(/data-takes-link="(\w+)"|data-fold="link\.(connect|switch)"/g)].map((m) => m[1] ?? m[2]);
}

describe("a connect link's ID", () => {
  it("goes to the Add vehicle panel while connected, not to the closed section under it", () => {
    const fleet = { links: [UDP], addDrone: true, addDronePrefill: null };
    expect(forms({ connected: true, demo: false, linkUrl: UDP }, fleet, "uavcast")).toEqual(["true", "switch", "false"]);
  });
  it("shows the panel on the UAVcast tab when it opens together with the drawer", () => {
    const fleet = { links: [UDP], addDrone: true };
    expect(forms({ connected: true, demo: false, linkUrl: UDP }, { ...fleet, addDronePrefill: null }, "nearby")).toEqual(["switch"]);
    expect(forms({ connected: true, demo: false, linkUrl: UDP }, { ...fleet, addDronePrefill: "ab".repeat(32) }, "nearby")).toEqual(["true", "switch"]);
  });
  it("goes to the connect section with nothing connected, and during the demo", () => {
    const fleet = { links: [], addDrone: false, addDronePrefill: null };
    expect(forms({ connected: false, demo: false, linkUrl: null }, fleet, "uavcast")).toEqual(["connect", "true"]);
    expect(forms({ connected: true, demo: true, linkUrl: "demo:" }, fleet, "uavcast")).toEqual(["switch", "true"]);
  });
});

describe("opening Add vehicle", () => {
  beforeEach(() => useFleet.setState({ addDrone: false }));
  it("opens the panel next to a connected vehicle only: later it would open by itself", () => {
    for (const [app, open] of [
      [{ connected: false, demo: false }, false],
      [{ connected: true, demo: true }, false],
      [{ connected: true, demo: false }, true],
    ] as const) {
      useApp.setState(app);
      openAddDrone();
      expect(useFleet.getState().addDrone).toBe(open);
    }
  });
});
