// With several drones connected, the Firmware page is about the drone in use, not the first link opened.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import { useApp } from "../../lib/store";
import { useFleet } from "../../lib/fleet";
import { useTools } from "../../lib/tools";
import { FirmwarePage } from "./FirmwarePage";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const USB = "serial:COM5:115200";
const UDP = "udpin:0.0.0.0:14550";

/** The page as text, with drone 1 on USB and drone 2 on UDP, `first` opened first and `sysid` in use. */
function page(first: string, sysid: number): string {
  const vehicles = [
    { sysid: 1, link: USB, active: sysid === 1 },
    { sysid: 2, link: UDP, active: sysid === 2 },
  ];
  const app = { connected: true, demo: false, vehicleSeen: true, vehicleLost: false, linkUrl: first, t: { sysid, firmware: "ardupilot", class: "copter", mav_type: 2 } };
  const info = { board_id: 140, board_name: "CubeOrange", version: "4.6.2", git: "" };
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), app);
  Object.assign(useFleet.getInitialState(), { vehicles, links: [first, first === USB ? UDP : USB] });
  Object.assign(useTools.getInitialState(), { fwVehicle: { link: `${USB}|1`, info } });
  return renderToStaticMarkup(<FirmwarePage />);
}

describe("the Firmware page with two drones", () => {
  it("offers to restart the board only when the drone in use is on USB", () => {
    for (const first of [USB, UDP]) {
      expect(page(first, 1)).not.toContain("Connected over UDP");
      expect(page(first, 2)).toContain("Connected over UDP");
    }
  });
  it("doesn't show the board of the drone that was in use before", () => {
    expect(page(USB, 1)).toContain("CubeOrange");
    expect(page(USB, 2)).not.toContain("CubeOrange");
  });
});
