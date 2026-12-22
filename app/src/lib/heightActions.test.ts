import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { actionGroups } from "./heightActions";

const it_ = (command: number, i: number) => ({ seq: i, command, frame: 3, current: false, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 60 + i / 100, y: 7, z: 50 }) as MissionItem;
// home, takeoff, wp, camera, speed, wp, return
const items = [16, 22, 16, 206, 178, 16, 20].map(it_);
const marks = [
  { seq: 1, x: 40 },
  { seq: 2, x: 200 },
  { seq: 5, x: 400 },
];

describe("actions under the height profile", () => {
  it("stand between the points they come between, several in one", () => {
    const g = actionGroups(items, marks, 500);
    expect(g.map((x) => x.rows)).toEqual([[3, 4], [6]]);
    expect(g[0].x).toBe(300);
    expect(g[1].x).toBe(450);
  });
  it("are none without points", () => {
    expect(actionGroups(items, [], 500)).toEqual([]);
  });
});
