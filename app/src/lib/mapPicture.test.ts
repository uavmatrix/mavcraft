// "Trigger camera" from the map: the footprints show what was photographed.
import { beforeEach, expect, it, vi } from "vitest";
import type { CoreEvent, FleetVehicle } from "./core";
import table from "./vehicleCommands.fixture.json";

let onEvent: (e: CoreEvent) => void = () => {};
/** Vehicles whose camera says no. */
let refuses: number[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { targets: number[] }) => {
    if (cmd !== "fleet_run") return cmd === "fleet_list" ? [] : null;
    setTimeout(() => args.targets.forEach((sysid) => onEvent({ type: "fleetJob", job: 1, sysid, step: refuses.includes(sysid) ? "failed" : "done", reason: "rejected", detail: "" } as unknown as CoreEvent)), 1);
    return 1;
  },
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_n: string, f: (e: { payload: CoreEvent }) => void) => ((onEvent = (payload) => f({ payload })), () => {}) }));

const { startFleetBridge, useFleet } = await import("./fleet");
const { addFootprint, footprint, mapCommand, pictureWatch, useMapTools } = await import("./mapTools");
const { live } = await import("./store");

const k = table.find((r) => r.firmware === "ardupilot" && r.class === "copter")!;
const copter = (sysid: number, lat: number) =>
  ({ sysid, active: sysid === 1, firmware: "ardupilot", class: "copter", vtol: "no", commands: k.commands, mode: "GUIDED", armed: true, airborne: true, has_position: true, lat, lon: 10.7, alt_rel: 40, heading: 90, health: "ok" }) as unknown as FleetVehicle;
const under = (v: FleetVehicle) => {
  const s = useMapTools.getState();
  return footprint(v.lat, v.lon, v.alt_rel, v.heading, s.hfov, s.vfov);
};
const [one, two] = [copter(1, 59.9), copter(2, 59.95)];

beforeEach(async () => {
  await startFleetBridge(true);
  refuses = [];
  await new Promise((r) => setTimeout(r, 2)); // Apart in time from the last test's reports.
  live.t = { ...one, has_position: true } as unknown as typeof live.t;
  useFleet.setState({ vehicles: [one, two], jobs: {}, dialog: null, selection: [] });
  useMapTools.setState({ footprint: true, footprints: [] });
});
const picture = async (...to: number[]) => {
  mapCommand("triggerCamera", {}, false, to);
  await vi.waitFor(() => expect(Object.values(useFleet.getState().jobs[1]?.rows ?? {}).filter((r) => r.state === "done" || r.state === "failed")).toHaveLength(to.length));
  await new Promise((r) => setTimeout(r, 5));
  return useMapTools.getState().footprints;
};

it("puts the footprint under the drone that took the picture, not the active one", async () => {
  expect(await picture(2)).toEqual([under(two)]);
});

it("puts one under each of a group", async () => {
  expect(await picture(1, 2)).toEqual([under(one), under(two)]);
});

it("puts none for a picture that was refused", async () => {
  refuses = [1];
  expect(await picture(1)).toEqual([]);
  useFleet.setState({ jobs: {} });
  expect(await picture(1, 2)).toEqual([under(two)]);
});

it("leaves one footprint for a picture the vehicle also reports, where it was taken", async () => {
  expect(await picture(1, 2)).toEqual([under(one), under(two)]);
  const taken = under({ ...one, lat: 59.9001 });
  addFootprint(taken);
  expect(useMapTools.getState().footprints).toEqual([under(two), taken]);
  // The next one, of the mission, is another picture.
  const next = under({ ...one, lat: 59.901 });
  addFootprint(next);
  expect(useMapTools.getState().footprints).toEqual([under(two), taken, next]);
});

it("leaves one too when the vehicle reports before the last of the group has answered", async () => {
  const taken = under({ ...one, lat: 59.9001 });
  mapCommand("triggerCamera", {}, false, [1, 2]);
  addFootprint(taken);
  await vi.waitFor(() => expect(useMapTools.getState().footprints).toHaveLength(2));
  expect(useMapTools.getState().footprints).toEqual([taken, under(two)]);
});

it("sees each picture a vehicle reports once, its first one too", () => {
  const w = pictureWatch();
  expect([null, null, 1, 1, 2].map((img) => w.isNew(1, img))).toEqual([false, false, true, false, true]);
  // What another vehicle took before is old, though its number is new here.
  expect([7, 7, 8].map((img) => w.isNew(2, img))).toEqual([false, false, true]);
  // Off and on again: what was taken meanwhile is old.
  w.reset();
  expect(w.isNew(2, 9)).toBe(false);
});
