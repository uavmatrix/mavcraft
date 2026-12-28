// Phones and tablets reach a vehicle, a base station and a GPS over the
// network only: nothing there may offer USB or a serial port.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
// What was picked before the choice was gone, from the first draw on.
vi.mock("../lib/rtk", async (load) => {
  const real = await load<typeof import("../lib/rtk")>();
  return { ...real, useRtkPrefs: Object.assign(() => ({ ...real.useRtkPrefs.getState(), kind: "serial" }), real.useRtkPrefs) };
});
vi.mock("../lib/follow", async (load) => {
  const real = await load<typeof import("../lib/follow")>();
  return { ...real, useFollowPrefs: Object.assign(() => ({ ...real.useFollowPrefs.getState(), source: "serial" }), real.useFollowPrefs) };
});
const { LinkDrawer } = await import("./LinkDrawer");
const { YourPositionSection } = await import("./YourPositionSection");
const { sourceFrom } = await import("../lib/follow");
const { RtkPage } = await import("../views/setup/RtkPage");

const text = (el: React.ReactElement) => renderToStaticMarkup(el);

describe("a phone has no serial port", () => {
  it("Connections speaks of the network only", () => {
    const html = text(<LinkDrawer />);
    expect(html).toContain("Wi-Fi, UDP, TCP");
    expect(html).toContain("Looks for a vehicle on UDP 14550 and TCP 5760.");
    expect(html).not.toMatch(/USB|serial/i);
  });

  it("your position offers no serial GPS, and one picked before reads as off", () => {
    const html = text(<YourPositionSection />);
    expect(html).toContain("NMEA over UDP");
    expect(html).toMatch(/value="off" selected/);
    expect(html).not.toMatch(/USB|serial/i);
    // Off is what runs too, also with a port in settings brought over from a desktop.
    expect(sourceFrom({ source: "serial", serialPort: "COM3", baud: 9600, tcpHost: "", tcpPort: 50000, udpPort: 10110 })).toBeNull();
  });

  it("RTK corrections come from a caster, also when a base on serial was picked before", () => {
    const html = text(<RtkPage />);
    expect(html).toContain("Corrections from an NTRIP caster, sent");
    expect(html).toContain("Mountpoint");
    expect(html).not.toMatch(/serial/i);
  });
});
