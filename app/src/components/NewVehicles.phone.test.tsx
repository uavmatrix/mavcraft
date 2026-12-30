// A drone heard on an open link that isn't in the fleet waits to be added. Its Add button stood only in the Fleet list:
// a phone has none, and said "waiting for a vehicle" while the drone was talking.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import type { FleetVehicle, PairCandidate } from "../lib/core";
import { useFleet } from "../lib/fleet";
import { useApp } from "../lib/store";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { StartView } = await import("../views/StartView");
const { ConnectionSummary } = await import("./ConnectionList");
const { NewVehicles } = await import("./NewVehicles");

const link = "udpin:0.0.0.0:14550";
const plane = (o: Partial<PairCandidate> = {}) => ({ sysid: 11, class: "plane", firmware: "ardupilot", link, age_ms: 200, armed: false, clash: false, direct: false, ...o }) as PairCandidate;
// A static render reads a store as it was created.
const heard = (candidates: PairCandidate[], hidden: string[] = [], vehicles: FleetVehicle[] = []) => Object.assign(useFleet.getInitialState(), { links: [link], vehicles, hidden, pairing: { candidates, free_sysid: 2, taken_sysids: [], second_links: [] } });

describe("a drone that waits to be added, on a phone", () => {
  beforeEach(() => void Object.assign(useApp.getInitialState(), { connected: true, linkUrl: link, vehicleSeen: false, searching: false }));

  it("stands on the start page with an Add button", () => {
    heard([plane()]);
    const html = renderToStaticMarkup(<StartView />);
    expect(html).toContain("New vehicle seen");
    expect(html).toContain("Plane 11");
    expect(html).toMatch(/<button class="btn btn-primary[^>]*>(<svg.*?<\/svg>)?Add<\/button>/);
  });

  it("asks twice there too while another drone in the fleet is armed", () => {
    heard([plane()], [], [{ sysid: 3, armed: true } as FleetVehicle]);
    const html = renderToStaticMarkup(<StartView />);
    expect(html).toContain("start-new");
    expect(html).toContain("A fleet vehicle is armed");
  });

  it("leaves the start page waiting when none is heard, or the one heard isn't the user's", () => {
    heard([]);
    expect(renderToStaticMarkup(<StartView />)).not.toContain("start-new");
    heard([plane()], [`11@${link}`]);
    expect(renderToStaticMarkup(<StartView />)).not.toContain("start-new");
  });

  it("is named in Connections instead of waiting for a vehicle", () => {
    heard([plane()]);
    expect(renderToStaticMarkup(<ConnectionSummary links={[link]} />)).toContain("New vehicle seen");
    expect(renderToStaticMarkup(<NewVehicles />)).toContain('data-new-vehicle="11"');
    heard([]);
    expect(renderToStaticMarkup(<ConnectionSummary links={[link]} />)).toContain("waiting for a vehicle");
  });
});
