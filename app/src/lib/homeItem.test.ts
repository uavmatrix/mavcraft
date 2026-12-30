import { describe, expect, it } from "vitest";
import { fromVehicleHome, withVehicleHome } from "./homeItem";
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

describe("fromVehicleHome", () => {
  // Made on a hill, flown from the valley.
  const plan = [row(0, 48.394, 15.497, 363, 0), row(1, 48.3945, 15.499, 40), row(2, 48.394, 15.503, 40)];
  const valley = { lat: 48.3974, lon: 15.5165, alt: 194 };
  it("flies a plan from the vehicle's home, not from where it was made", () => {
    const out = fromVehicleHome(plan, valley);
    expect(out[0]).toMatchObject({ x: 48.3974, y: 15.5165, z: 194, frame: 0 });
    expect(out.slice(1)).toEqual(plan.slice(1));
  });
  it("counts another height at the same spot as another home", () => {
    expect(fromVehicleHome(plan, { lat: 48.394, lon: 15.497, alt: 340 })[0].z).toBe(340);
  });
  it("keeps the plan as it is for GPS drift, with no home, and for a vehicle far from the route", () => {
    expect(fromVehicleHome(plan, { lat: 48.39403, lon: 15.49702, alt: 364 })).toBe(plan);
    expect(fromVehicleHome(plan, null)).toBe(plan);
    expect(fromVehicleHome(plan, { lat: 48.5, lon: 15.5, alt: 300 })).toBe(plan);
    expect(fromVehicleHome([], valley)).toEqual([]);
    // Planned with no drone: withVehicleHome fills it in.
    const none = [row(0, 0, 0, 0, 0), ...plan.slice(1)];
    expect(fromVehicleHome(none, valley)).toBe(none);
  });
});
