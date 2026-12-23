import { describe, expect, it } from "vitest";
import { sideways } from "./safeArea";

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
