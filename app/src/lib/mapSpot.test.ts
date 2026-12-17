import { describe, expect, it } from "vitest";
import { homeSpot, mapSpot, spotNoteKey } from "./mapSpot";

const base = { lat: 0, lon: 0, has_position: false, gps_lat: 0, gps_lon: 0, has_gps_pos: false, home_lat: 0, home_lon: 0, has_home: false };

describe("mapSpot", () => {
  it("uses the vehicle's own position when it has one", () => {
    expect(mapSpot({ ...base, lat: 59.9, lon: 10.7, has_position: true, gps_lat: 1, gps_lon: 1, has_gps_pos: true })).toEqual({ lat: 59.9, lon: 10.7, source: "live" });
  });
  it("falls back to the GPS receiver's last known position without a fix", () => {
    expect(mapSpot({ ...base, gps_lat: 59.91, gps_lon: 10.75, has_gps_pos: true, home_lat: 60, home_lon: 11, has_home: true })).toEqual({ lat: 59.91, lon: 10.75, source: "gps" });
  });
  it("then to home", () => {
    expect(mapSpot({ ...base, home_lat: 60, home_lon: 11, has_home: true })).toEqual({ lat: 60, lon: 11, source: "home" });
  });
  it("then to the EKF origin (a vehicle with no GPS at all)", () => {
    expect(mapSpot({ ...base, origin_lat: 59.5, origin_lon: 10.5, has_origin: true })).toEqual({ lat: 59.5, lon: 10.5, source: "origin" });
    expect(mapSpot({ ...base, home_lat: 60, home_lon: 11, has_home: true, origin_lat: 59.5, origin_lon: 10.5, has_origin: true })?.source).toBe("home");
    expect(spotNoteKey("origin")).toBe("map.noGpsAtOrigin");
  });
  it("places nothing without any position, or at 0,0", () => {
    expect(mapSpot(base)).toBeNull();
    expect(mapSpot({ ...base, has_home: true })).toBeNull();
    expect(mapSpot({ ...base, has_gps_pos: true, gps_lat: 91, gps_lon: 0 })).toBeNull();
    expect(mapSpot(null)).toBeNull();
  });
  it("notes only a fallback spot", () => {
    expect(spotNoteKey("live")).toBe("");
    expect(spotNoteKey("gps")).toBe("map.noGpsLastKnown");
    expect(spotNoteKey("home")).toBe("map.noGpsAtHome");
  });
});

describe("homeSpot", () => {
  const v = { home_lat: 59.9, home_lon: 10.7, has_home: true };
  it("is the vehicle's home on the Fly map", () => {
    expect(homeSpot(v)).toEqual({ lat: 59.9, lon: 10.7, from: "vehicle" });
    expect(homeSpot({ ...v, has_home: false })).toBeNull();
    expect(homeSpot(null)).toBeNull();
  });
  it("is the plan's home on the Plan map, also with no vehicle", () => {
    expect(homeSpot(null, { x: 60.1, y: 11.2 })).toEqual({ lat: 60.1, lon: 11.2, from: "plan" });
    expect(homeSpot(v, { x: 60.1, y: 11.2 })?.from).toBe("plan");
    // A plan whose home has no place yet (0, 0): the vehicle's.
    expect(homeSpot(v, { x: 0, y: 0 })?.from).toBe("vehicle");
    expect(homeSpot(null, { x: 0, y: 0 })).toBeNull();
  });
});
