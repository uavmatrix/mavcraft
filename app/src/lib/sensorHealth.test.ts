import { describe, expect, it } from "vitest";
import { SENSOR_BITS, sensorRows } from "./sensorHealth";

describe("sensor health grid", () => {
  it("has one row per SYS_STATUS bit", () => {
    expect(SENSOR_BITS).toHaveLength(31);
    expect(new Set(SENSOR_BITS.map(([b]) => b)).size).toBe(31);
  });

  it("colours absent, off, bad and ok", () => {
    const rows = sensorRows(0b1111, 0b1110, 0b1010);
    expect(rows.slice(0, 5).map((r) => r.state)).toEqual(["off", "ok", "bad", "ok", "absent"]);
  });

  it("handles the high bits", () => {
    const all = 0x7fffffff;
    const rows = sensorRows(all, all, all & ~0x40000000);
    expect(rows.find((r) => r.key === "propulsion")!.state).toBe("bad");
    expect(rows.find((r) => r.key === "prearm")!.state).toBe("ok");
  });
});
