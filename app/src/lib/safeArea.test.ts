import { describe, expect, it } from "vitest";
import { androidCutout, sideways } from "./safeArea";

describe("the strips to keep clear on an iPhone on its side", () => {
  it("turns an upright phone's values with the app", () => {
    expect(sideways([62, 0, 34, 0], 956, 440)).toEqual([0, 62, 21, 62]);
  });
  it("leaves right values alone", () => {
    expect(sideways([0, 62, 21, 62], 956, 440)).toEqual([0, 62, 21, 62]);
    expect(sideways([20, 62, 20, 62], 956, 440)).toEqual([20, 62, 20, 62]);
    expect(sideways([0, 0, 0, 0], 667, 375)).toEqual([0, 0, 0, 0]);
  });
  it("leaves an upright page alone", () => {
    expect(sideways([62, 0, 34, 0], 440, 956)).toEqual([62, 0, 34, 0]);
  });
});

it("reads the cutout Android gives in screen pixels", () => {
  // A Pixel on its side: 128 px of cutout at the left, at 2.625 pixels per page pixel.
  expect(androidCutout("0,0,0,128", 2.625)).toEqual([0, 0, 0, 48.8]);
  // Turned over it is at the right; twice the interface size leaves half as many page pixels.
  expect(androidCutout("0,128,0,0", 2.625 * 2)).toEqual([0, 24.4, 0, 0]);
  expect(androidCutout("", 2.625)).toBeNull();
  expect(androidCutout(undefined, 2.625)).toBeNull();
});
