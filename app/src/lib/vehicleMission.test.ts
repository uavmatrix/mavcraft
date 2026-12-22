import { describe, expect, it } from "vitest";
import { wantsMission } from "./vehicleMission";

const t = { armed: false, firmware: "ardupilot" as const, high_latency: false, mission_total: 6 };
const base = { t, demo: false, replay: false, missionDirty: false, rows: 0, paramsIn: true };

describe("reading the vehicle's mission by itself", () => {
  it("does when nothing is planned and the vehicle has one", () => {
    expect(wantsMission(base)).toBe(true);
    expect(wantsMission({ ...base, rows: 1 })).toBe(true);
  });
  it("never replaces a plan on screen", () => {
    expect(wantsMission({ ...base, rows: 2 })).toBe(false);
    expect(wantsMission({ ...base, missionDirty: true })).toBe(false);
  });
  it("never in the air, over satellite, or while parameters load", () => {
    expect(wantsMission({ ...base, t: { ...t, armed: true } })).toBe(false);
    expect(wantsMission({ ...base, t: { ...t, high_latency: true } })).toBe(false);
    expect(wantsMission({ ...base, paramsIn: false })).toBe(false);
  });
  it("not without a vehicle, a mission, or for a log or the demo", () => {
    expect(wantsMission({ ...base, t: null })).toBe(false);
    expect(wantsMission({ ...base, t: { ...t, mission_total: null } })).toBe(false);
    expect(wantsMission({ ...base, replay: true })).toBe(false);
    expect(wantsMission({ ...base, demo: true })).toBe(false);
  });
});
