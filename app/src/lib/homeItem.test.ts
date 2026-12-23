import { describe, expect, it } from "vitest";
import { withVehicleHome } from "./homeItem";
import type { MissionItem } from "./core";
import { legs } from "./mission";

const row = (seq: number, x: number, y: number, z: number, frame = 3): MissionItem => ({ seq, frame, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });

describe("withVehicleHome", () => {
  const home = { lat: -35.36, lon: 149.16, alt: 585 };
  it("fills a home row planned with no drone from the vehicle's home", () => {
    const out = withVehicleHome([row(0, 0, 0, 0, 0), row(1, -35.35, 149.17, 30)], home);
    expect(out[0]).toMatchObject({ x: -35.36, y: 149.16, z: 585, frame: 0 });
    expect(out[1]).toMatchObject({ x: -35.35, z: 30 });
  });
  it("gives the first leg its length", () => {
    const plan = [row(0, 0, 0, 0, 0), row(1, -35.35, 149.16, 30)];
    expect(legs(plan, 10)[1].dist).toBeNull();
    expect(legs(withVehicleHome(plan, home), 10)[1].dist).toBeCloseTo(1112, -1);
  });
  it("keeps a plan's own home, and a spotless one while no vehicle home is known", () => {
    const own = [row(0, -35.3, 149.1, 600, 0)];
    expect(withVehicleHome(own, home)).toBe(own);
    const none = [row(0, 0, 0, 0, 0)];
    expect(withVehicleHome(none, null)).toBe(none);
    expect(withVehicleHome([], home)).toEqual([]);
  });
});
