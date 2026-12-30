import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { core, type FleetVehicle, type MissionItem, type VehicleCommands } from "./core";
import { useFleet } from "./fleet";
import { closeFleetMission, offerStart, openFleetMission, planKey, startAll, startable, recompute, sendable, useFleetMission } from "./fleetMission";
import { localFrame } from "./missionSync";
import { CMD } from "./mission";
import { useApp } from "./store";
import table from "./vehicleCommands.fixture.json";

const LAT = 59.9;
const LON = 10.7;
const f = localFrame(LAT, LON);
const row = table.find((r) => r.firmware === "ardupilot" && r.class === "copter" && r.vtol === "no")!;

function veh(sysid: number, e: number, p: Partial<FleetVehicle> = {}): FleetVehicle {
  const [lat, lon] = f.from(e, 0);
  return {
    sysid, compid: 1, firmware: "ardupilot", class: "copter", vtol: "no", commands: row.commands as VehicleCommands,
    active: sysid === 1, link: "tcp:x", health: "ok", age_ms: 100, mode: "LOITER", armed: false, airborne: false,
    lat, lon, has_position: true, alt_rel: 0, heading: 0, groundspeed: 0, climb: 0, battery_remaining: 90,
    battery_voltage: 16.4, gps_fix: 3, gps_sats: 14, home_lat: lat, home_lon: lon, has_home: true, dist_to_home: 0,
    wp_current: 0, wp_reached: 0, wp_reached_count: 0, link_loss_pct: 0, warning: null, ...p,
  } as FleetVehicle;
}
function wp(seq: number, e: number, n: number): MissionItem {
  const [lat, lon] = f.from(e, n);
  return { seq, frame: 3, command: CMD.NAV_WAYPOINT, param1: 0, param2: 0, param3: 0, param4: 0, x: lat, y: lon, z: 30 };
}
const home: MissionItem = { ...wp(0, 0, 0), frame: 0, z: 0 };

describe("Send to fleet while the plan is flown", () => {
  beforeEach(() => {
    useFleet.setState({ vehicles: [veh(1, 0), veh(2, 20), veh(3, 40)], selection: [] });
    useApp.setState({ mission: [home, wp(1, 0, 200), wp(2, 200, 200)] });
    openFleetMission();
  });

  it("keeps the sent plan when the vehicles take off and move", () => {
    const st = useFleetMission.getState();
    const sent = planKey(st.plan);
    st.set({ sent });
    // Started: armed, and they have climbed and moved off their spots.
    useFleet.setState({ vehicles: [veh(1, 30, { armed: true }), veh(2, 60, { armed: true }), veh(3, 90, { armed: true })] });
    recompute();
    expect(planKey(useFleetMission.getState().plan)).toBe(sent);
  });

  it("keeps it through GPS drift and mode changes on the ground", () => {
    const st = useFleetMission.getState();
    const sent = planKey(st.plan);
    st.set({ sent });
    useFleet.setState({ vehicles: [veh(1, 2, { mode: "GUIDED" }), veh(2, 21, { mode: "GUIDED" }), veh(3, 41, { mode: "GUIDED" })] });
    expect(planKey(useFleetMission.getState().plan)).toBe(sent);
  });

  it("keeps the checks live: a lost link and low battery show, and recovery is seen", () => {
    const st = useFleetMission.getState();
    const sent = planKey(st.plan);
    st.set({ sent });
    useFleet.setState({ vehicles: [veh(1, 1), veh(2, 21, { battery_remaining: 20 }), veh(3, 41, { health: "lost" })] });
    const p = useFleetMission.getState().plan!;
    expect(p.rows.find((r) => r.sysid === 2)!.check.warnings.map((w) => w.key)).toContain("fleetMission.check.lowBattery");
    // The lost one gets no share, so the plan no longer matches what was sent.
    expect(sendable(p).map((r) => r.sysid)).toEqual([1, 2]);
    expect(planKey(p)).not.toBe(sent);
    // Back again: the vehicle is sendable and still has the route it was sent.
    useFleet.setState({ vehicles: [veh(1, 1), veh(2, 21), veh(3, 42)] });
    const q = useFleetMission.getState().plan!;
    expect(sendable(q).map((r) => r.sysid)).toEqual([1, 2, 3]);
    expect(planKey(q)).toBe(sent);
  });

  it("still redoes it for an edit, and once they are down again", () => {
    const st = useFleetMission.getState();
    const sent = planKey(st.plan);
    st.set({ sent });
    useFleet.setState({ vehicles: [veh(1, 30, { armed: true }), veh(2, 60, { armed: true }), veh(3, 90, { armed: true })] });
    useApp.setState({ mission: [home, wp(1, 0, 300), wp(2, 200, 200)] });
    expect(planKey(useFleetMission.getState().plan)).not.toBe(sent);
  });

  it("lays the routes out again from where they landed", () => {
    const st = useFleetMission.getState();
    const sent = planKey(st.plan);
    st.set({ sent });
    useFleet.setState({ vehicles: [veh(1, 30, { armed: true }), veh(2, 60, { armed: true }), veh(3, 90, { armed: true })] });
    useFleet.setState({ vehicles: [veh(1, 300), veh(2, 320), veh(3, 340)] });
    expect(planKey(useFleetMission.getState().plan)).not.toBe(sent);
  });
});

describe("the start slide", () => {
  it("shows once every vehicle has the plan, and stays while the start runs", () => {
    expect(offerStart(3, false, false, false, false)).toBe(true);
    expect(offerStart(3, false, true, true, false)).toBe(true);
  });
  it("goes once they are flying, after a change and before every upload is done", () => {
    expect(offerStart(3, false, false, true, true)).toBe(false);
    expect(offerStart(3, true, false, false, false)).toBe(false);
    expect(offerStart(0, false, false, false, false)).toBe(false);
  });
  it("stays away after a start, before the fleet list shows them armed", () => {
    expect(offerStart(3, false, false, false, true)).toBe(false);
  });
});

describe("starting the fleet", () => {
  it("sends nothing while a target is already armed", async () => {
    useFleet.setState({ vehicles: [veh(1, 0), veh(2, 20)], selection: [], jobs: {} });
    useApp.setState({ mission: [home, wp(1, 0, 200), wp(2, 200, 200)] });
    openFleetMission();
    const st = useFleetMission.getState();
    const done = { state: "done" as const, text: { key: "fleet.step.done" }, notes: [], attempt: 0, started: 0 };
    useFleet.setState({ jobs: { 7: { rows: { 1: { ...done, sysid: 1 }, 2: { ...done, sysid: 2 } } } as never } });
    st.set({ uploadJob: 7, sent: planKey(st.plan) });
    expect(startable()).toEqual([1, 2]);
    const run = vi.spyOn(core, "fleetRun").mockResolvedValue(9);
    useFleet.setState({ vehicles: [veh(1, 0, { armed: true }), veh(2, 20)] });
    await startAll();
    expect(run).not.toHaveBeenCalled();
    run.mockRestore();
  });
});

describe("Send to fleet and the way home", () => {
  const top = (sysid: number) => Math.max(...rowOf(sysid).track.map((p) => p.alt));
  const rowOf = (sysid: number) => useFleetMission.getState().plan!.rows.find((r) => r.sysid === sysid)!;
  const assumed = (sysid: number) => rowOf(sysid).check.warnings.some((w) => w.key === "fleetMission.check.returnGuessed");
  const ask = vi.spyOn(core, "vehicleParams");
  const open = (vehicles: FleetVehicle[], answer: (sysid: number) => Promise<Record<string, number>>) => {
    ask.mockReset().mockImplementation(answer);
    closeFleetMission();
    useApp.setState({ mission: [home, wp(1, 0, 200), { ...wp(2, 0, 0), command: CMD.NAV_RETURN_TO_LAUNCH, x: 0, y: 0, z: 0 }], params: {}, paramsOf: null });
    useFleet.setState({ vehicles, selection: [] });
    openFleetMission();
  };
  afterAll(() => {
    ask.mockRestore();
    vi.useRealTimers();
  });

  it("asks each vehicle for its own return height, and checks with it", async () => {
    open([veh(1, 0), veh(2, 20)], async (sysid) => ({ RTL_ALT: sysid === 2 ? 9000 : 1500 }));
    await vi.waitFor(() => expect(top(2)).toBe(90));
    expect(top(1)).toBeLessThan(40);
    expect([assumed(1), assumed(2)]).toEqual([false, false]);
    expect(ask.mock.calls.map((c) => c[0]).sort()).toEqual([1, 2]);
  });

  it("says when one doesn't answer, and asks it again later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let heard = false;
    open([veh(1, 0), veh(2, 20)], async (sysid): Promise<Record<string, number>> => {
      if (sysid === 1) return heard ? { RTL_ALT: 7000 } : {};
      if (!heard) throw new Error("no link");
      return { RTL_ALT: 8000 };
    });
    await vi.waitFor(() => expect([assumed(1), assumed(2)]).toEqual([true, true]));
    recompute(true);
    expect(ask).toHaveBeenCalledTimes(2);
    heard = true;
    vi.setSystemTime(Date.now() + 11_000);
    recompute(true);
    await vi.waitFor(() => expect([top(1), top(2)]).toEqual([70, 80]));
    expect([assumed(1), assumed(2)]).toEqual([false, false]);
    vi.useRealTimers();
  });

  it("asks a plane again once it turns out to be a QuadPlane", async () => {
    const plane = (vtol: "unknown" | "yes") => veh(1, 0, { class: "plane", vtol });
    open([plane("unknown"), veh(2, 20)], async (): Promise<Record<string, number>> => ({ RTL_ALTITUDE: 50, Q_RTL_MODE: 1 }));
    await vi.waitFor(() => expect(rowOf(1).track.at(-1)!.alt).toBe(50));
    useFleet.setState({ vehicles: [plane("yes"), veh(2, 20)] });
    await vi.waitFor(() => expect(rowOf(1).track.at(-1)!.alt).toBe(0));
    expect(ask.mock.calls.filter((c) => c[0] === 1).map((c) => c[1].includes("Q_RTL_MODE"))).toEqual([false, true]);
  });
});
