import { describe, expect, it } from "vitest";
import { LINES, lineAngles, pxPerMetre, turnArc, turnRadius, updateLines, type LineCfg, type LineSource } from "./headingLines";

const cfg: LineCfg = { hlTurn: true, hlHeading: true, hlNav: true, hlTarget: true, hlCog: true, hlLength: 100 };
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
  roll: 0,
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

describe("turn radius arc", () => {
  it("uses v² / (g · tan bank)", () => {
    // 20 m/s at 30° bank: about 70.7 m.
    expect(turnRadius(20, Math.PI / 6)).toBeCloseTo(70.7, 0);
    expect(turnRadius(2, 0.5)).toBeNull();
    expect(turnRadius(20, 0.01)).toBeNull();
  });

  it("curves to the side the vehicle banks", () => {
    // Heading north, 1 px per metre, radius ~70.7 px, 100 px of arc.
    const right = turnArc({ ...v, heading: 0, groundspeed: 20, roll: Math.PI / 6 }, cfg, 1)!;
    const left = turnArc({ ...v, heading: 0, groundspeed: 20, roll: -Math.PI / 6 }, cfg, 1)!;
    const end = (d: string) => d.trim().split(/\s+/).slice(-2).map(Number);
    const [rx, ry] = end(right);
    const [lx, ly] = end(left);
    expect(rx).toBeGreaterThan(0);
    expect(lx).toBeLessThan(0);
    expect(ry).toBeLessThan(0);
    expect(ly).toBeLessThan(0);
    expect(right).toContain(" 0 0 1 ");
    expect(left).toContain(" 0 0 0 ");
  });

  it("is hidden when off or level", () => {
    expect(turnArc({ ...v, roll: 0.5 }, { ...cfg, hlTurn: false }, 1)).toBeNull();
    expect(turnArc({ ...v, roll: 0 }, cfg, 1)).toBeNull();
  });

  it("scales with zoom", () => {
    expect(pxPerMetre(17, 0) / pxPerMetre(16, 0)).toBeCloseTo(2);
    expect(pxPerMetre(16, 60)).toBeCloseTo(pxPerMetre(16, 0) * 2, 5);
  });
});

describe("direction line updates", () => {
  // A stand-in for the marker element: no DOM in this test environment.
  const fakeMarker = () => {
    const kids = LINES.map(() => ({ style: { display: "", transform: "" } as Record<string, string>, dataset: {} as Record<string, string>, firstElementChild: { setAttribute() {} } }));
    const box = { children: kids, style: { setProperty() {} } };
    return { marker: { querySelector: () => box } as unknown as HTMLElement, line: (k: string) => kids[LINES.findIndex((l) => l.k === k)] };
  };
  const still = { ...v, roll: 0 };

  it("keeps a tenth of a degree so a long line's far end doesn't jump", () => {
    const { marker, line } = fakeMarker();
    updateLines(marker, { ...still, heading: 90.44 }, cfg);
    expect(line("heading").style.transform).toBe("rotate(90.4deg)");
    updateLines(marker, { ...still, heading: 90.56 }, cfg);
    expect(line("heading").style.transform).toBe("rotate(90.6deg)");
  });

  it("turns the short way through north", () => {
    const { marker, line } = fakeMarker();
    updateLines(marker, { ...still, heading: 359 }, cfg);
    updateLines(marker, { ...still, heading: 1 }, cfg);
    expect(line("heading").style.transform).toBe("rotate(361deg)");
  });
});
