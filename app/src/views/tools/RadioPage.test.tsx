// With several drones connected, the radio page is about the radio of the drone in use.
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import { useApp } from "../../lib/store";
import { useFleet } from "../../lib/fleet";
import { RadioPage } from "./RadioPage";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const TCP = "tcpout:127.0.0.1:5760";
const RADIO = "serial:COM7:57600";

/** The page with drone 1 on TCP (opened first) and drone 2 on a radio, `sysid` in use. */
function page(sysid: number): string {
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), { connected: true, demo: false, linkUrl: TCP, t: { sysid } });
  const vehicles = [
    { sysid: 1, link: TCP, active: sysid === 1 },
    { sysid: 2, link: RADIO, active: sysid === 2 },
  ];
  Object.assign(useFleet.getInitialState(), { vehicles, links: [TCP, RADIO] });
  return renderToStaticMarkup(<RadioPage />);
}

it("says that opening the radio pauses the drone on it, also when another link was opened first", () => {
  expect(page(2)).toContain("Telemetry from the vehicle pauses");
  expect(page(1)).not.toContain("Telemetry from the vehicle pauses");
});
