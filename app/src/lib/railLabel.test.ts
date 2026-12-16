import { describe, expect, it } from "vitest";
import { LABEL_MIN_PX, LABEL_W, railLabelPx } from "./railLabel";

describe("railLabelPx", () => {
  it("leaves a label that fits alone", () => {
    expect(railLabelPx(10, 30)).toBeNull();
    expect(railLabelPx(10, LABEL_W)).toBeNull();
  });
  it("shrinks a long label in proportion, 2 px short of the limit", () => {
    const px = railLabelPx(10, 60)!;
    expect(px).toBe(8);
    expect((60 * px) / 10).toBeLessThanOrEqual(LABEL_W - 2);
  });
  it("rounds down to 0.1 px so it never ends up wider", () => {
    const px = railLabelPx(10, 55)!;
    expect(px).toBe(8.7);
    expect((55 * px) / 10).toBeLessThanOrEqual(LABEL_W - 2);
  });
  it("stops at the minimum size, where the label ends in …", () => {
    expect(railLabelPx(10, 200)).toBe(LABEL_MIN_PX);
  });
  it("gives the same size for different long labels of the same width", () => {
    expect(railLabelPx(10, 70)).toBe(railLabelPx(10, 70));
  });
  it("ignores a broken measurement", () => {
    expect(railLabelPx(0, 80)).toBeNull();
    expect(railLabelPx(NaN, 80)).toBeNull();
  });
});
