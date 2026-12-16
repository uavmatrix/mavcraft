import { describe, expect, it } from "vitest";
import { fixedUpright, frameIcon, vehicleIconSvg } from "./vehicleIcon";

describe("frameIcon", () => {
  it("tells multirotor frames apart by MAV_TYPE", () => {
    expect(frameIcon("copter", 2, "no")).toBe("quad");
    expect(frameIcon("copter", 13, "no")).toBe("hexa");
    expect(frameIcon("copter", 14, "no")).toBe("octo");
    expect(frameIcon("copter", 35, "no")).toBe("octo");
    expect(frameIcon("copter", 15, "no")).toBe("tri");
    expect(frameIcon("copter", 4, "no")).toBe("heli");
    expect(frameIcon("copter", 3, "no")).toBe("heli");
    expect(frameIcon("copter", 0, "unknown")).toBe("quad");
  });

  it("shows QuadPlanes and PX4 VTOL types as VTOL", () => {
    expect(frameIcon("plane", 1, "no")).toBe("plane");
    expect(frameIcon("plane", 1, "unknown")).toBe("plane");
    expect(frameIcon("plane", 1, "yes")).toBe("vtol");
    expect(frameIcon("plane", 22, "unknown")).toBe("vtol");
  });

  it("covers ground and water vehicles, and falls back to the arrow", () => {
    expect(frameIcon("rover", 10, "no")).toBe("rover");
    expect(frameIcon("boat", 11, "no")).toBe("boat");
    expect(frameIcon("sub", 12, "no")).toBe("sub");
    expect(frameIcon("other", 0, "no")).toBe("arrow");
  });

  it("draws balloons, rockets and airships, with the balloon kept upright", () => {
    expect(frameIcon("other", 8, "no")).toBe("balloon");
    expect(frameIcon("other", 9, "no")).toBe("rocket");
    expect(frameIcon("other", 7, "no")).toBe("airship");
    expect(fixedUpright("balloon")).toBe(true);
    expect(fixedUpright("rocket")).toBe(false);
    for (const f of ["balloon", "rocket", "airship"] as const) {
      for (const style of ["outline", "solid"] as const) expect(vehicleIconSvg(f, "#f97316", 40, style)).toContain(`data-frame="${f}"`);
    }
    expect(frameIcon(null, 0, undefined)).toBe("arrow");
  });
});

describe("vehicleIconSvg", () => {
  it("draws in the given colour and size", () => {
    const svg = vehicleIconSvg("hexa", "#5ab0ff", 34);
    expect(svg).toContain('width="34"');
    expect(svg).toContain('stroke="#5ab0ff"');
    expect(svg).toContain('data-frame="hexa"');
    expect((svg.match(/<circle/g) ?? []).length).toBe(6);
  });
});

describe("vehicleIconSvg solid style", () => {
  it("fills the body in the vehicle colour", () => {
    const outline = vehicleIconSvg("plane", "#ff8a3d", 40);
    const solid = vehicleIconSvg("plane", "#ff8a3d", 40, "solid");
    expect(outline).toContain('stroke="#ff8a3d"');
    expect(outline).not.toContain('fill="#ff8a3d"');
    expect(solid).toContain('fill="#ff8a3d"');
  });
});
