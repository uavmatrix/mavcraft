import { expect, it, vi } from "vitest";
import type { FleetVehicle, MissionItem, Telemetry } from "./core";
import { useFleet } from "./fleet";
import { live, useApp } from "./store";

vi.mock("./planOnVehicle", async (real) => ({ ...(await real<object>()), syncView: () => ({ kind: "onVehicle" }) }));
import { refreshMissionProgress, useMissionProgress } from "./missionProgressLive";

const wp = (seq: number, x: number): MissionItem => ({ seq, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x, y: 7, z: 100 }) as MissionItem;
const tel = (o: Partial<Telemetry>) => ({ sysid: 1, armed: true, mode: "AUTO", wp_current: 2, lat: 60.015, lon: 7, has_position: true, ...o }) as Telemetry;

it("doesn't hand one drone's flown legs to the next one", () => {
  useApp.setState({ mission: [wp(0, 60), wp(1, 60.01), wp(2, 60.02), wp(3, 60.03)], linkUrl: "a", profile: { commands: { mission: "AUTO" } } as never });
  live.trail = [[60.01, 7]] as never;
  live.t = tel({});
  refreshMissionProgress(1000);
  expect([...useMissionProgress.getState().p!.flown]).toEqual([1]);
  // Its own pause keeps them.
  live.t = tel({ mode: "RTL" });
  refreshMissionProgress(2000);
  expect(useMissionProgress.getState().p!.flown.size).toBe(1);
  // Nor does closing another drone's link, the first one, drop them.
  useFleet.setState({ links: ["a", "b"], vehicles: [{ sysid: 1, link: "b" }] as FleetVehicle[] });
  live.t = tel({});
  refreshMissionProgress(2600);
  live.t = tel({ mode: "RTL" });
  useFleet.setState({ links: ["b"] });
  useApp.setState({ linkUrl: "b" });
  refreshMissionProgress(3200);
  expect(useMissionProgress.getState().p!.flown.size).toBe(1);
  live.t = tel({ sysid: 2, mode: "RTL" });
  refreshMissionProgress(4000);
  expect(useMissionProgress.getState().p).toBeNull();
});
