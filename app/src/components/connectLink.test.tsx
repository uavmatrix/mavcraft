// Where the Connect ID of a `uavcast-link:` ends up in the Connections drawer.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { DEFAULT_SETTINGS, useApp } from "../lib/store";
import { openAddDrone, useFleet } from "../lib/fleet";
import { Drawer } from "./Drawers";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const UDP = "udpin:0.0.0.0:14550";

const ID = "ab".repeat(32);

/** What the drawer shows, in order: its sections, the Add vehicle panel, and the ID where it is filled in. */
function shown(app: object, fleet: object, connectTab: "nearby" | "uavcast") {
  const a = { drawer: "link" as const, ...app, settings: { ...DEFAULT_SETTINGS, connectTab } };
  const f = { addDronePrefill: ID, ...fleet };
  useApp.setState(a);
  useFleet.setState(f);
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), a);
  Object.assign(useFleet.getInitialState(), f);
  const html = renderToStaticMarkup(<Drawer side="left" />) + renderToStaticMarkup(<Drawer side="right" />);
  return [...html.matchAll(/data-(add-drone)|data-fold="link\.(connect|switch)"|value="(ab)+"/g)].map((m) => m[1] ?? m[2] ?? "ID");
}

describe("a connect link's ID", () => {
  const udp = { connected: true, demo: false, linkUrl: UDP };
  it("is in the Add vehicle panel while connected, not in the closed section under it", () => {
    for (const tab of ["uavcast", "nearby"] as const)
      expect(shown(udp, { links: [UDP], addDrone: true }, tab)).toEqual(["add-drone", "ID", "switch"]);
  });
  it("waits while that panel is closed", () => {
    expect(shown(udp, { links: [UDP], addDrone: false }, "uavcast")).toEqual(["switch"]);
    expect(useFleet.getState().addDronePrefill).toBe(ID);
  });
  it("is in the connect section with nothing connected, and during the demo", () => {
    const fleet = { links: [], addDrone: false };
    expect(shown({ connected: false, demo: false, linkUrl: null }, fleet, "uavcast")).toEqual(["connect", "ID"]);
    expect(shown({ connected: true, demo: true, linkUrl: "demo:" }, fleet, "uavcast")).toEqual(["switch", "ID"]);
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
