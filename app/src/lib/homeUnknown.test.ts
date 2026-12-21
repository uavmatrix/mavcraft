import { describe, expect, it } from "vitest";
import type { Telemetry } from "./core";
import { field, fmtValue } from "./fields";

const tel = (has_home: boolean, dist_to_home: number) => ({ has_home, dist_to_home }) as Telemetry;

describe("distance home", () => {
  const f = field("dist_to_home");
  it("is unknown, not 0 m, until the vehicle has a home", () => {
    expect(fmtValue(f.get(tel(false, 0)), 0)).toBe("—");
    expect(fmtValue(f.get(tel(true, 0)), 0)).toBe("0");
  });
});
