import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import type { Telemetry } from "../lib/core";
import { TopBar } from "./TopBar";

// Server rendering reads zustand's initial state, so the tests set that one.
const tel = {
  sysid: 1,
  armed: false,
  mode: "STABILIZE",
  mav_type: 2,
  class: "multirotor",
  firmware: "ardupilot",
  gps_fix: 3,
  gps_sats: 14,
  battery_remaining: 80,
  battery_voltage: 16.4,
  link_loss_pct: 0,
  link_msgs_per_s: 42,
} as unknown as Telemetry;

function render(p: { vehicleLost?: boolean; telemetryStale?: boolean }) {
  const init = useApp.getInitialState();
  Object.assign(init, {
    connected: true,
    vehicleSeen: true,
    linkUrl: "tcpout:127.0.0.1:5760",
    t: tel,
    vehicleLost: false,
    telemetryStale: false,
    reconnecting: null,
    ...p,
  });
  return renderToStaticMarkup(<TopBar />);
}

// The GPS and battery chips: their title starts with "GPS" or the voltage.
const chip = (html: string, start: string) => html.match(new RegExp(`<span title="${start}[^"]*" class="([^"]*)"><i class="[^"]*(bg-\\w+)"`));

describe("top bar chips when the vehicle isn't heard", () => {
  it("shows live GPS, battery and message rate while the vehicle is heard", () => {
    const html = render({});
    expect(chip(html, "GPS")?.[2]).toBe("bg-ok");
    expect(chip(html, "16.4 V")?.[2]).toBe("bg-ok");
    expect(chip(html, "GPS")?.[1]).not.toContain("opacity-60");
    expect(html).toContain(" · 42/s");
    expect(html).not.toContain("last known");
  });

  it("greys the last known GPS and battery and drops the rate once the vehicle is lost", () => {
    for (const p of [{ vehicleLost: true }, { telemetryStale: true }]) {
      const html = render(p);
      expect(chip(html, "GPS")?.[2]).toBe("bg-dim");
      expect(chip(html, "16.4 V")?.[2]).toBe("bg-dim");
      expect(chip(html, "GPS")?.[1]).toContain("opacity-60");
      expect(html).toContain("last known, the vehicle isn&#x27;t heard");
      expect(html).not.toContain("42/s");
    }
  });
});
