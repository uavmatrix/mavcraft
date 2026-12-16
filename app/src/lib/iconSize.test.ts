import { describe, expect, it } from "vitest";
import { ICON_SCALE, ICON_SIZES, iconPx } from "./iconSize";
import { ICON_R, placeLabels, type LabelBox } from "./vehicleLabel";

describe("vehicle icon size", () => {
  it("keeps medium at the size the icons have always had", () => {
    expect(iconPx(40, "m")).toBe(40);
    expect(iconPx(34, "m")).toBe(34);
    expect(ICON_SCALE.m).toBe(1);
  });
  it("orders the four sizes from small to extra large", () => {
    expect(ICON_SIZES).toEqual(["s", "m", "l", "xl"]);
    expect(ICON_SIZES.map((s) => ICON_SCALE[s])).toEqual([0.75, 1, 1.3, 1.6]);
    expect(iconPx(34, "xl")).toBeGreaterThan(iconPx(34, "l"));
    expect(iconPx(34, "s")).toBeLessThan(iconPx(34, "m"));
  });
  it("moves a label further out for a bigger icon", () => {
    const box = (r: number): LabelBox => ({ id: 1, x: 300, y: 300, w: 80, h: 16, wCompact: 40, prio: 0, r });
    const small = placeLabels([box(Math.round(ICON_R * ICON_SCALE.s))], { w: 900, h: 900 }).get(1)!;
    const big = placeLabels([box(Math.round(ICON_R * ICON_SCALE.xl))], { w: 900, h: 900 }).get(1)!;
    expect(small.spot).toBe("above");
    expect(big.spot).toBe("above");
    expect(big.dy).toBeLessThan(small.dy);
  });
});
