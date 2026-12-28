import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FleetVehicle } from "../lib/core";
import { useFleet } from "../lib/fleet";
import { useMessageLog, type LogItem } from "../lib/messageLog";
import { DEFAULT_SETTINGS, useApp } from "../lib/store";
import { Messages } from "./Messages";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const vehicle = (sysid: number, health: FleetVehicle["health"], active = false) => ({ sysid, health, active, class: "copter", armed: false, link: "udpin:0.0.0.0:14550" }) as FleetVehicle;

/** The text of "Active now" with these vehicles and app messages. */
function activeNow(vehicles: FleetVehicle[], items: LogItem[] = []) {
  Object.assign(useMessageLog.getInitialState(), { app: items });
  const app = { connected: true, vehicleLost: false, settings: { ...DEFAULT_SETTINGS, logOpen: true } };
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), app);
  Object.assign(useFleet.getInitialState(), { vehicles });
  useApp.setState(app);
  useFleet.setState({ vehicles });
  const html = renderToStaticMarkup(<Messages />);
  // Without the list beside it, which has every message.
  const panel = html.slice(html.indexOf("Active now"), html.indexOf("select-text"));
  return panel.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
}

describe("Active now", () => {
  it("keeps saying which other vehicles are lost", () => {
    const text = activeNow([vehicle(1, "ok", true), vehicle(2, "lost"), vehicle(3, "ok")]);
    expect(text).toContain("Link lost|Copter 2 · No heartbeat");
    expect(text).not.toContain("Copter 3 · No heartbeat");
    expect(text).not.toContain("Nothing needs attention");
  });

  it("lists a lost vehicle's message once, to open or silence, however old it is", () => {
    const lost = { id: 1, severity: 4, text: "Copter 2: link lost", at: Date.now() - 600_000, source: "app", sysid: 2, linkLoss: "now" } as LogItem;
    const text = activeNow([vehicle(1, "ok", true), vehicle(2, "lost")], [lost]);
    expect(text.match(/link lost/gi)).toHaveLength(1);
    expect(text).toContain("Copter 2: link lost");
  });

  it("is clear when every vehicle is heard", () => {
    expect(activeNow([vehicle(1, "ok", true), vehicle(2, "ok")])).toContain("Nothing needs attention");
  });
});
