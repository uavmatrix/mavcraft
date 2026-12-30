// A mission saved on a hill and written to a drone in the valley: it is flown from the drone's own home.
import { beforeEach, describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { startPlanHome } from "./planHome";
import { forgetVehicles, wrote } from "./planOnVehicle";
import { useApp } from "./store";

const row = (seq: number, x: number, y: number, z: number, frame = 3): MissionItem => ({ seq, frame, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });
const plan = [row(0, 48.394, 15.497, 363, 0), row(1, 48.3945, 15.499, 40), row(2, 48.394, 15.503, 40)];
const at = (home_lat: number, home_lon: number, home_alt: number) => ({ sysid: 1, firmware: "ardupilot", has_home: true, home_lat, home_lon, home_alt }) as never;
const home = () => useApp.getState().mission[0].z;

describe("a plan the vehicle holds", () => {
  startPlanHome();
  beforeEach(() => {
    forgetVehicles();
    useApp.setState({ t: at(48.394, 15.497, 363), mission: plan, missionDirty: false });
  });
  it("follows the vehicle's home when it moves", () => {
    wrote(1, plan, 0);
    useApp.setState({ t: at(48.3974, 15.5165, 194) });
    expect(home()).toBe(194);
    expect(useApp.getState().missionDirty).toBe(false);
  });
  it("is flown from there too when it is opened again from its file", () => {
    useApp.setState({ t: at(48.3974, 15.5165, 194), mission: [] });
    wrote(1, plan, 0);
    useApp.setState({ mission: plan, missionDirty: true });
    expect(home()).toBe(194);
  });
  it("stays when it isn't on the vehicle, or was edited here", () => {
    useApp.setState({ t: at(48.3974, 15.5165, 194) });
    expect(home()).toBe(363);
    wrote(1, plan, 0);
    useApp.setState({ mission: [...plan, row(3, 48.395, 15.504, 40)], missionDirty: true });
    useApp.setState({ t: at(48.3975, 15.5166, 190) });
    expect(home()).toBe(363);
  });
});
