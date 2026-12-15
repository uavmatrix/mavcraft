import { describe, expect, it } from "vitest";
import { INAV_POSES, nextPose, sameTriplet } from "./mspCalibration";

describe("INAV accelerometer positions", () => {
  it("names the board's indexes", () => {
    // Index 2 is X+ (nose up), 4 is Y+ (right side down).
    expect(INAV_POSES[2]).toBe("noseUp");
    expect(INAV_POSES[4]).toBe("right");
  });
  it("asks for level first, then the rest in order", () => {
    expect(nextPose([false, false, false, false, false, false])).toBe("level");
    expect(nextPose([false, true, true, true, true, true])).toBe("level");
    expect(nextPose([true, false, false, false, false, false])).toBe("left");
    expect(nextPose([true, false, false, false, false, true])).toBe("right");
    expect(nextPose([true, false, false, false, true, true])).toBe("noseDown");
    expect(nextPose([true, false, false, true, true, true])).toBe("noseUp");
    expect(nextPose([true, false, true, true, true, true])).toBe("back");
    expect(nextPose([true, true, true, true, true, true])).toBe("level");
  });
});

describe("sameTriplet", () => {
  it("compares readings", () => {
    expect(sameTriplet([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(sameTriplet([1, 2, 3], [1, 2, 4])).toBe(false);
    expect(sameTriplet(null, null)).toBe(true);
    expect(sameTriplet(null, [0, 0, 0])).toBe(false);
  });
});
