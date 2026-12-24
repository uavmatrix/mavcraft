import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import type { Telemetry } from "../lib/core";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { TopBar } = await import("./TopBar");

// The menus of the bar (flight modes, plugin jobs) hang under it, so a phone's bar may only cut off sideways.
it("a phone's top bar doesn't cut off the menus that open under it", () => {
  Object.assign(useApp.getInitialState(), {
    connected: true,
    vehicleSeen: true,
    t: { sysid: 1, mode: "LOITER", mav_type: 2, class: "multirotor", firmware: "ardupilot", gps_fix: 3, gps_sats: 14, battery_remaining: 80, battery_voltage: 16.4, link_loss_pct: 0, link_msgs_per_s: 42 } as unknown as Telemetry,
    modes: [{ name: "LOITER", num: 5 }],
  });
  const html = renderToStaticMarkup(<TopBar />);
  const [bar, chips] = [/<header[^>]*class="([^"]*)"/, /<div class="(flex-1 min-w-0[^"]*)"/].map((re) => html.match(re)![1].split(/\s+/));
  expect(chips).toContain("overflow-x-clip");
  for (const cls of [bar, chips]) expect(cls.filter((c) => /^overflow-(?!x-clip)/.test(c))).toEqual([]);
  // What is cut off when a chip too many shows comes before Messages and Connections, so those stay in reach.
  expect(html.indexOf("data-messages-button")).toBeGreaterThan(html.lastIndexOf("</div>"));
});
