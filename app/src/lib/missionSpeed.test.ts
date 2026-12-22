import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { speedOn, withSpeedOn } from "./missionSpeed";

const row = (seq: number, command: number, o: Partial<MissionItem> = {}): MissionItem => ({ seq, frame: 3, command, param1: 0, param2: 0, param3: 0, param4: 0, x: 60 + seq / 100, y: 7, z: 50, ...o });
const speed = (seq: number, v: number) => row(seq, 178, { param2: v, frame: 2, x: 0, y: 0, z: 0 });

describe("speed to a waypoint", () => {
  const plan = [row(0, 16), row(1, 16), speed(2, 8), row(3, 16), row(4, 16)];
  it("is the last change before it, else the cruise speed", () => {
    expect([1, 3, 4].map((i) => speedOn(plan, i, 12))).toEqual([12, 8, 8]);
  });
  it("changes the row already there for this leg", () => {
    const r = withSpeedOn(plan, 3, 6, 1);
    expect(r.items).toHaveLength(5);
    expect(r.items[2].param2).toBe(6);
    expect(r.row).toBe(3);
  });
  it("adds a row before the waypoint and leaves the legs before alone", () => {
    const r = withSpeedOn(plan, 4, 15, 0);
    expect(r.items.map((x) => x.command)).toEqual([16, 16, 178, 16, 178, 16]);
    expect(r.items[4]).toMatchObject({ seq: 4, param1: 0, param2: 15, param3: -1 });
    expect(r.row).toBe(5);
    expect(speedOn(r.items, 3, 12)).toBe(8);
    expect(speedOn(r.items, 5, 12)).toBe(15);
  });
  it("keeps jumps on the row they point at", () => {
    const jump = [...plan, row(5, 177, { param1: 4, param2: 1 })];
    expect(withSpeedOn(jump, 4, 15, 1).items[6].param1).toBe(5);
  });
});
