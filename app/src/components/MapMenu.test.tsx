import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import "../i18n";
import type { FleetVehicle } from "../lib/core";
import { useFleet } from "../lib/fleet";
import { useMapTools } from "../lib/mapTools";
import table from "../lib/vehicleCommands.fixture.json";
import { MapOverlays } from "./MapMenu";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

/** A flying vehicle with the commands the core gives it. */
const vehicle = (sysid: number, firmware: string, cls: string) => {
  const { commands } = table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === "no")!;
  return { sysid, firmware, class: cls, vtol: "no", commands, armed: true, airborne: true, has_position: true, lat: 59.9, lon: 10.7, alt_rel: 30, mode: "GUIDED", health: "ok", active: sysid === 1 } as unknown as FleetVehicle;
};

/** The map's right-click menu: its "Orbit here" row, or null when it isn't there. */
function orbitRow(vehicles: FleetVehicle[], selection: number[] = []) {
  const fleet = { vehicles, selection };
  const tools = { menu: { x: 10, y: 10, lat: 59.901, lon: 10.7 } };
  // Server rendering reads zustand's initial state.
  Object.assign(useFleet.getInitialState(), fleet);
  Object.assign(useMapTools.getInitialState(), tools);
  useFleet.setState(fleet);
  useMapTools.setState(tools);
  const html = renderToStaticMarkup(<MapOverlays />);
  expect(html).toContain("Fly to here");
  return html.match(/<button(?:(?!<button).)*?Orbit here…/s)?.[0] ?? null;
}

describe("Orbit here in the map menu", () => {
  it("is not there for a vehicle that has no orbit", () => {
    // ArduCopter's Circle mode climbs and descends with the throttle stick.
    expect(orbitRow([vehicle(1, "ardupilot", "copter")])).toBeNull();
    expect(orbitRow([vehicle(1, "ardupilot", "rover")])).toBeNull();
    expect(orbitRow([vehicle(1, "ardupilot", "copter"), vehicle(2, "ardupilot", "copter")], [1, 2])).toBeNull();
  });

  it("is there for PX4 and planes", () => {
    for (const v of [vehicle(1, "px4", "copter"), vehicle(1, "px4", "plane"), vehicle(1, "ardupilot", "plane")]) {
      const row = orbitRow([v]);
      expect(row).not.toBeNull();
      expect(row).not.toContain("disabled=");
    }
  });

  it("stays, greyed out, while a PX4 VTOL changes between hover and forward flight", () => {
    const { commands } = table.find((r) => r.firmware === "px4" && r.class === "plane" && r.vtol === "yes")!;
    expect(commands.orbit).toBeNull();
    expect(orbitRow([{ ...vehicle(1, "px4", "plane"), vtol: "yes", commands } as unknown as FleetVehicle])).toContain("disabled=");
  });

  it("asks for one vehicle when one of several can orbit", () => {
    expect(orbitRow([vehicle(1, "ardupilot", "copter"), vehicle(2, "px4", "copter")], [1, 2])).toContain("disabled=");
  });
});
