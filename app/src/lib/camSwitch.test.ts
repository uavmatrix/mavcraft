import { describe, expect, it } from "vitest";
import { cameraList, nextCamera, stableOrder, swipeDir } from "./camSwitch";

describe("phone camera switching", () => {
  it("lists the main camera first without repeats", () => {
    expect(cameraList("a", ["b", "a"], ["c", "b", ""])).toEqual(["a", "b", "c"]);
    expect(cameraList("", [], ["x"])).toEqual(["x"]);
  });
  it("steps round both ways", () => {
    const l = ["a", "b", "c"];
    expect(nextCamera(l, "a", 1)).toBe("b");
    expect(nextCamera(l, "c", 1)).toBe("a");
    expect(nextCamera(l, "a", -1)).toBe("c");
    expect(nextCamera(l, "zz", 1)).toBe("a");
    expect(nextCamera(["a"], "a", 1)).toBeNull();
  });
  it("only takes a quick sideways swipe", () => {
    expect(swipeDir(-120, 10, 200)).toBe(1);
    expect(swipeDir(120, 10, 200)).toBe(-1);
    expect(swipeDir(30, 0, 100)).toBe(0);
    expect(swipeDir(100, 80, 100)).toBe(0);
    expect(swipeDir(-200, 0, 900)).toBe(0);
  });
  it("keeps the order while the main camera changes, so Next reaches every camera", () => {
    let order = stableOrder([], cameraList("a", ["b", "c"], []));
    let cur = "a";
    const seen = [cur];
    for (let i = 0; i < 3; i++) {
      cur = nextCamera(order, cur, 1)!;
      seen.push(cur);
      // makeMain puts the new camera first and the old one into its tile.
      const tiles = order.filter((u) => u !== cur);
      order = stableOrder(order, cameraList(cur, tiles, []));
    }
    expect(seen).toEqual(["a", "b", "c", "a"]);
    expect(stableOrder(["a", "b", "c"], ["c", "d", "a"])).toEqual(["a", "c", "d"]);
  });
});
