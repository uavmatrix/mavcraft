import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { useJoy, type JoyStatus } from "../lib/joystick";
import { useShare, type ShareInfo } from "../lib/share";
import type { Telemetry } from "../lib/core";
import { StatusBar } from "./StatusBar";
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

function render(p: { vehicleSeen?: boolean; vehicleLost?: boolean; telemetryStale?: boolean; t?: Telemetry }) {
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

describe("before a vehicle was heard", () => {
  // What the core streams then: an empty state, id 0 and every value 0.
  const empty = { ...tel, sysid: 0, mode: "", firmware: null, class: null, gps_fix: 0, gps_sats: 0, battery_remaining: 0, battery_voltage: 0 } as unknown as Telemetry;
  const waiting = { vehicleSeen: false, telemetryStale: true, t: empty };

  it("shows the link as waiting, not as failed", () => {
    const dot = (html: string) => html.match(/<i class="[^"]*(bg-\w+)"[^>]*><\/i><span[^>]*>tcpout/)?.[1];
    expect(dot(render(waiting))).toBe("bg-warn");
    expect(dot(render({}))).toBe("bg-ok");
  });

  it("raises no preflight warning about a vehicle that isn't there", () => {
    render(waiting);
    expect(renderToStaticMarkup(<StatusBar />)).not.toContain("Checklist not complete");
    render({ t: { ...empty, sysid: 1 } });
    expect(renderToStaticMarkup(<StatusBar />)).toContain("Checklist not complete");
  });
});

// useSqueeze only sees a full bar when nothing in it wraps: a chip that breaks into two lines hides that.
describe("top bar chips stay on one line", () => {
  // The class of the innermost element around a text that says how it breaks, or its parents' up to the bar.
  const wraps = (html: string, text: string) => {
    const at = html.indexOf(text);
    expect(at, text).toBeGreaterThan(-1);
    const open: string[] = [];
    for (const m of html.slice(0, at + 1).matchAll(/<(\/?)(\w+)([^>]*?)(\/?)>/g)) {
      if (m[1]) open.pop();
      else if (!m[4]) open.push(m[3]);
    }
    return !open.some((a) => /\b(whitespace-nowrap|truncate)\b/.test(a));
  };

  it("arm state, mode, recording, joystick and sharing", () => {
    Object.assign(useApp.getInitialState(), { recording: { "udp://:5600": { path: "/tmp/a.mp4" } }, modes: ["STABILIZE", "SMART_RTL"] });
    Object.assign(useJoy.getInitialState(), { status: { enabled: false, device: "virtual", stopped: "device_lost", vehicle: null, waiting: null } as unknown as JoyStatus });
    const status = { live: true, viewers: 2, expiresAt: 0, ended: null, problem: null };
    Object.assign(useShare.getInitialState(), { info: { active: true, link: "x", keep: false, status } satisfies ShareInfo });
    const html = render({ t: { ...tel, mode: "SMART_RTL" } });
    for (const text of ["Disarmed", "Smart RTL", ">REC", "Joystick stopped", ">Sharing"]) expect(wraps(html, text), text).toBe(false);
    expect(wraps(render({ t: { ...tel, armed: true } }), ">Armed"), "Armed").toBe(false);
  });
});
