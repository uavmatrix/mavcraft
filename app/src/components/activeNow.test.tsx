import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FleetVehicle } from "../lib/core";
import { useFleet } from "../lib/fleet";
import { DEFAULT_SETTINGS, useApp } from "../lib/store";
import { Messages } from "./Messages";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const vehicle = (sysid: number, health: FleetVehicle["health"], active = false) => ({ sysid, health, active, class: "copter", armed: false, link: "udpin:0.0.0.0:14550" }) as FleetVehicle;

/** The text of "Active now" with these vehicles and no recent message. */
function activeNow(vehicles: FleetVehicle[]) {
  const app = { connected: true, vehicleLost: false, settings: { ...DEFAULT_SETTINGS, logOpen: true } };
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), app);
  Object.assign(useFleet.getInitialState(), { vehicles });
  useApp.setState(app);
  useFleet.setState({ vehicles });
  return renderToStaticMarkup(<Messages />).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
}

describe("Active now", () => {
  it("keeps saying which other vehicles are lost", () => {
    const text = activeNow([vehicle(1, "ok", true), vehicle(2, "lost"), vehicle(3, "ok")]);
    expect(text).toContain("Link lost|Copter 2 · No heartbeat");
    expect(text).not.toContain("Copter 3 · No heartbeat");
    expect(text).not.toContain("Nothing needs attention");
  });

  it("is clear when every vehicle is heard", () => {
    expect(activeNow([vehicle(1, "ok", true), vehicle(2, "ok")])).toContain("Nothing needs attention");
  });
});
