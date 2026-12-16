import { describe, expect, it } from "vitest";
import frames from "../lib/px4/airframes.json";
import { AIRFRAME_GLYPHS, airframeGlyph, airframeIconSvg } from "./airframeIcon";

type Frame = { id: number; class: string; type: string; name: string; rotors?: unknown[] };
const list = frames.airframes as Frame[];
const glyph = (id: number) => airframeGlyph(list.find((a) => a.id === id)!);

describe("airframe icons", () => {
  it("gives every bundled airframe a real icon", () => {
    for (const a of list) {
      const g = airframeGlyph(a);
      expect(g, `${a.id} ${a.name}`).not.toBe("unknown");
      expect(airframeIconSvg(g, 56)).toContain("<svg");
    }
  });

  it("picks the icon from the frame type", () => {
    expect(glyph(4001)).toBe("quadX");
    expect(glyph(5001)).toBe("quadPlus");
    expect(glyph(4041)).toBe("quadH");
    expect(glyph(4901)).toBe("quadX");
    expect(glyph(6001)).toBe("hexaX");
    expect(glyph(7001)).toBe("hexaPlus");
    expect(glyph(8001)).toBe("octoX");
    expect(glyph(9001)).toBe("octoPlus");
    expect(glyph(11001)).toBe("coaxHexa");
    expect(glyph(12001)).toBe("coaxOcto");
    expect(glyph(24001)).toBe("coaxDodeca");
    expect(glyph(14001)).toBe("tri");
    expect(glyph(16001)).toBe("heli");
    expect(glyph(2100)).toBe("plane");
    expect(glyph(2106)).toBe("planeV");
    expect(glyph(3000)).toBe("wing");
    expect(glyph(13000)).toBe("vtol");
    expect(glyph(13100)).toBe("tiltrotor");
    expect(glyph(13200)).toBe("tailsitter");
    expect(glyph(50000)).toBe("rover");
    expect(glyph(50002)).toBe("tracked");
    expect(glyph(51001)).toBe("ackermann");
    expect(glyph(52001)).toBe("mecanum");
    expect(glyph(60001)).toBe("torpedo");
    expect(glyph(60002)).toBe("rov");
    expect(glyph(2507)).toBe("airship");
    expect(glyph(17002)).toBe("autogyro");
    expect(glyph(18001)).toBe("balloon");
    expect(glyph(70000)).toBe("spacecraft");
  });

  it("falls back per class for airframes it does not know", () => {
    const f = (cls: string, type = "Something new") => airframeGlyph({ id: 99999, class: cls, type, name: "New frame" });
    expect(f("Copter")).toBe("quadX");
    expect(f("Plane")).toBe("plane");
    expect(f("VTOL")).toBe("vtol");
    expect(f("Rover")).toBe("rover");
    expect(f("Underwater Robot")).toBe("torpedo");
    expect(f("Hovercraft")).toBe("unknown");
    expect(airframeIconSvg("unknown", 56)).toContain("<svg");
  });

  it("draws every glyph", () => {
    for (const g of AIRFRAME_GLYPHS) expect(airframeIconSvg(g, 40)).toMatch(/<svg[^>]*>.+<\/svg>/);
  });
});
