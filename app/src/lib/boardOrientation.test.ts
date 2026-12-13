import { describe, expect, it } from "vitest";
import {
  boardPictureSvg,
  describeRotation,
  detectRotation,
  downInBody,
  levelMismatch,
  mul,
  ROTATION_GROUPS,
  rotationMatrix,
  rotationName,
  ROTATIONS,
  type Vec3,
} from "./boardOrientation";

const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));

describe("rotation table", () => {
  // Expected values written out from the rotation definitions (x, y, z of a board vector into body).
  const v: Vec3 = [1, 2, 3];
  it.each([
    [0, [1, 2, 3]],
    [2, [-2, 1, 3]], // yaw 90: board x → body right
    [4, [-1, -2, 3]],
    [6, [2, -1, 3]],
    [8, [1, -2, -3]], // roll 180
    [10, [2, 1, -3]], // roll 180 yaw 90
    [12, [-1, 2, -3]], // pitch 180
    [14, [-2, -1, -3]],
    [16, [1, -3, 2]], // roll 90
    [20, [1, 3, -2]], // roll 270
    [24, [3, 2, -1]], // pitch 90
    [25, [-3, 2, 1]], // pitch 270
  ] as [number, Vec3][])("rotation %i", (id, want) => {
    close(mul(rotationMatrix(id), v), want);
  });

  it("every rotation keeps lengths (a proper rotation)", () => {
    for (const id of Object.keys(ROTATIONS).map(Number)) {
      const r = mul(rotationMatrix(id), v);
      expect(Math.hypot(...r)).toBeCloseTo(Math.hypot(...v), 6);
    }
  });

  it("groups list every known rotation once", () => {
    const all = ROTATION_GROUPS.flatMap((g) => g.ids);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort((a, b) => a - b)).toEqual(Object.keys(ROTATIONS).map(Number).sort((a, b) => a - b));
  });

  it("names match the GCS convention", () => {
    expect(rotationName(0)).toBe("None");
    expect(rotationName(10)).toBe("Roll 180 Yaw 90");
    expect(rotationName(38)).toBe("Roll 90 Pitch 68.8 Yaw 293.3");
  });
});

describe("describeRotation", () => {
  it("says where the arrow and the top go", () => {
    expect(describeRotation(0)).toEqual({ arrow: "forward", top: "up" });
    expect(describeRotation(2)).toEqual({ arrow: "right", top: "up" });
    expect(describeRotation(6)).toEqual({ arrow: "left", top: "up" });
    expect(describeRotation(1)).toEqual({ arrow: "forwardRight", top: "up" });
    expect(describeRotation(8)).toEqual({ arrow: "forward", top: "down" });
    expect(describeRotation(12)).toEqual({ arrow: "back", top: "down" });
    expect(describeRotation(24)).toEqual({ arrow: "up", top: "back" });
    expect(describeRotation(16)).toEqual({ arrow: "forward", top: "right" });
  });
});

describe("boardPictureSvg", () => {
  it("draws an svg for every rotation and attitude without NaN", () => {
    for (const id of Object.keys(ROTATIONS).map(Number)) {
      const s = boardPictureSvg({ rotation: id, size: 80, attitude: { roll: 0.3, pitch: -0.5 }, label: "FRONT" });
      expect(s.startsWith("<svg")).toBe(true);
      expect(s).not.toContain("NaN");
    }
    expect(boardPictureSvg({ rotation: { yawDeg: -90 }, vehicle: "plane", view: "side" })).not.toContain("NaN");
  });
  it("shows the arrow solid when the top faces up and dashed when it faces down", () => {
    expect(boardPictureSvg({ rotation: 0 })).not.toContain("stroke-dasharray");
    expect(boardPictureSvg({ rotation: 8 })).toContain("stroke-dasharray");
  });
});

describe("live check", () => {
  it("flags a level vehicle the autopilot reads as tilted", () => {
    expect(levelMismatch(0.05, -0.02)).toBeNull();
    expect(levelMismatch(Math.PI, 0)).toBe(180);
    expect(levelMismatch(0, Math.PI / 2)).toBe(90);
  });

  it("finds the mount from a level and a nose-down pose", () => {
    // Board really mounted as `actual`, autopilot set to `set`: simulate what it reads.
    const T = (m: ReturnType<typeof rotationMatrix>) => [
      [m[0][0], m[1][0], m[2][0]],
      [m[0][1], m[1][1], m[2][1]],
      [m[0][2], m[1][2], m[2][2]],
    ] as ReturnType<typeof rotationMatrix>;
    for (const [actual, set] of [
      [10, 0],
      [2, 0],
      [6, 4],
      [0, 8],
      [24, 0],
    ]) {
      const truths = [
        { roll: 0, pitch: 0 },
        { roll: 0, pitch: -0.5 },
      ];
      const samples = truths.map((truth) => {
        const gBoard = mul(T(rotationMatrix(actual)), downInBody(truth.roll, truth.pitch));
        const gRead = mul(rotationMatrix(set), gBoard);
        return { read: { roll: Math.atan2(gRead[1], gRead[2]), pitch: Math.asin(-gRead[0]) }, truth };
      });
      const best = detectRotation(set, samples)[0];
      expect(best.errDeg).toBeLessThan(0.5);
      // Rotation 27 is the same mount as 10; the lowest id wins a tie.
      expect(best.id).toBe(actual);
    }
  });
});
