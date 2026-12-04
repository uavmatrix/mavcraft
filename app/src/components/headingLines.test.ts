import { describe, expect, it } from "vitest";
import { LINES, lineAngles, type LineCfg, type LineSource } from "./headingLines";

const cfg: LineCfg = { hlHeading: true, hlNav: true, hlTarget: true, hlCog: true, hlLength: 100 };
const v: LineSource = {
  heading: 90,
  armed: true,
  groundspeed: 5,
  has_nav: true,
  nav_bearing: 80,
  target_bearing: -20,
  wp_dist: 120,
  has_cog: true,
  cog: 95,
};
const at = (a: (number | null)[], k: string) => a[LINES.findIndex((l) => l.k === k)];

describe("direction lines", () => {
  it("points each line at its bearing", () => {
    const a = lineAngles(v, cfg);
    expect(at(a, "heading")).toBe(90);
    expect(at(a, "nav")).toBe(80);
    expect(at(a, "target")).toBe(340);
    expect(at(a, "cog")).toBe(95);
  });

  it("hides lines that are turned off", () => {
    const a = lineAngles(v, { ...cfg, hlNav: false, hlCog: false });
    expect(at(a, "nav")).toBeNull();
    expect(at(a, "cog")).toBeNull();
    expect(at(a, "heading")).toBe(90);
  });

  it("hides nav and waypoint lines when disarmed or without nav data", () => {
    expect(at(lineAngles({ ...v, armed: false }, cfg), "nav")).toBeNull();
    expect(at(lineAngles({ ...v, armed: false }, cfg), "target")).toBeNull();
    expect(at(lineAngles({ ...v, has_nav: false }, cfg), "nav")).toBeNull();
    expect(at(lineAngles({ ...v, wp_dist: 0 }, cfg), "target")).toBeNull();
    expect(at(lineAngles({ ...v, wp_dist: 0 }, cfg), "nav")).toBe(80);
  });

  it("hides the course when slow or unknown", () => {
    expect(at(lineAngles({ ...v, groundspeed: 0.4 }, cfg), "cog")).toBeNull();
    expect(at(lineAngles({ ...v, has_cog: false }, cfg), "cog")).toBeNull();
  });

  it("shows nothing without a vehicle", () => {
    expect(lineAngles(null, cfg).every((x) => x === null)).toBe(true);
  });
});
