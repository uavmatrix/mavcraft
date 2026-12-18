// Plan › Fly in simulator adds a takeoff as row 1: the row picked in the
// Plan view moves down with its item.
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));

import type { MissionItem } from "./core";
import { useApp } from "./store";
import { placePx4Takeoff, prepareSimPlan, px4StartExtra } from "./sitl";

const item = (seq: number, command: number, x = 0, y = 0, frame = 3): MissionItem => ({ seq, frame, command, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z: 30 });
// Home and three waypoints, no takeoff.
const plan = [item(0, 16, 59.9, 10.7, 0), item(1, 16, 59.901, 10.7), item(2, 16, 59.902, 10.7), item(3, 16, 59.903, 10.7)];

function run(selectedWp: number | null, shown: MissionItem[] = plan) {
  useApp.setState({ mission: shown, missionDirty: false, selectedWp });
  const out = prepareSimPlan(plan, "multirotor");
  return { out, selectedWp: useApp.getState().selectedWp, mission: useApp.getState().mission };
}

describe("Fly in simulator adds a takeoff", () => {
  it("moves the picked waypoint's row down with it", () => {
    const r = run(3);
    expect(r.out[1].command).toBe(22);
    expect(r.mission).toBe(r.out);
    expect(r.selectedWp).toBe(4);
    expect(r.mission[r.selectedWp!].x).toBe(plan[3].x);
  });

  it("keeps no selection and a selected home as they are", () => {
    expect(run(null).selectedWp).toBeNull();
    expect(run(0).selectedWp).toBe(0);
  });

  it("leaves the Plan alone when it shows another route", () => {
    const other = [plan[0], item(1, 16, 50, 5)];
    const r = run(1, other);
    expect(r.mission).toBe(other);
    expect(r.selectedWp).toBe(1);
  });
});

describe("Fly in simulator says which aircraft gets the takeoff", () => {
  function toastFor(cls: "multirotor" | "plane" | "vtol") {
    const toast = vi.fn();
    useApp.setState({ mission: plan, missionDirty: false, selectedWp: null, toast });
    const out = prepareSimPlan(plan, cls);
    const call = toast.mock.calls.find(([kind]) => kind === "info");
    return { text: String(call?.[1] ?? ""), alt: out[1].z };
  }

  it("names a plane, not a copter", () => {
    const { text, alt } = toastFor("plane");
    expect(text).toContain("plane");
    expect(text).not.toContain("copter");
    expect(text).toContain(`${alt} m`);
  });

  it("names a QuadPlane VTOL takeoff", () => {
    const { text, alt } = toastFor("vtol");
    expect(text).toContain("VTOL takeoff");
    expect(text).toContain("QuadPlane");
    expect(text).toContain(`${alt} m`);
  });

  it("keeps the copter wording for multirotors", () => {
    const { text, alt } = toastFor("multirotor");
    expect(text).toContain("copter");
    expect(text).toContain(`${alt} m`);
  });
});

describe("Fly in simulator on PX4", () => {
  it("leaves a multicopter plan alone: PX4 takes off into it by itself", () => {
    useApp.setState({ mission: [], toast: vi.fn() });
    expect(prepareSimPlan(plan, "multirotor", "px4")).toBe(plan);
  });

  it("gives a plane and a VTOL their takeoff", () => {
    useApp.setState({ mission: [], toast: vi.fn() });
    const out = prepareSimPlan(plan, "plane", "px4");
    expect(out[1].command).toBe(22);
    // Towards the first waypoint, not 0°, 0°.
    expect([out[1].x, out[1].y]).toEqual([plan[1].x, plan[1].y]);
    expect(prepareSimPlan(plan, "vtol", "px4")[1].command).toBe(84);
  });

  it("keeps a plan whose takeoff has a position, places one without at the first waypoint", () => {
    const toast = vi.fn();
    useApp.setState({ mission: [], toast });
    const withOne = [plan[0], item(1, 22, 59.95, 10.75), ...plan.slice(1).map((it, i) => ({ ...it, seq: i + 2 }))];
    expect(prepareSimPlan(withOne, "plane", "px4")).toBe(withOne);
    const unplaced = withOne.map((it, i) => (i === 1 ? { ...it, x: 0, y: 0 } : it));
    const out = prepareSimPlan(unplaced, "plane", "px4");
    expect(out).toHaveLength(unplaced.length);
    expect([out[1].x, out[1].y]).toEqual([plan[1].x, plan[1].y]);
    expect(toast).not.toHaveBeenCalledWith("info", expect.anything());
  });
});

describe("PX4 takeoff position and landing rule", () => {
  it("places a takeoff without a position at the first waypoint, keeps one the user placed", () => {
    const withTo = [plan[0], item(1, 22), ...plan.slice(1).map((it, i) => ({ ...it, seq: i + 2 }))];
    const out = placePx4Takeoff(withTo);
    expect([out[1].x, out[1].y]).toEqual([plan[1].x, plan[1].y]);
    const placed = withTo.map((it, i) => (i === 1 ? { ...it, x: 59.95, y: 10.75 } : it));
    expect(placePx4Takeoff(placed)).toBe(placed);
    expect(placePx4Takeoff(plan)).toBe(plan);
  });

  it("starts PX4 with the landing rule off for a plan without a landing, unless the user set it", () => {
    expect(px4StartExtra("", plan)).toEqual({ extra: "MIS_TKO_LAND_REQ=0", relaxed: true });
    expect(px4StartExtra("MPC_XY_VEL_MAX=8", plan).extra).toBe("MPC_XY_VEL_MAX=8 MIS_TKO_LAND_REQ=0");
    expect(px4StartExtra("MIS_TKO_LAND_REQ=2", plan)).toEqual({ extra: "MIS_TKO_LAND_REQ=2", relaxed: false });
    expect(px4StartExtra("", undefined).relaxed).toBe(false);
    const full = [plan[0], item(1, 22, 59.901, 10.7), ...plan.slice(1).map((it, i) => ({ ...it, seq: i + 2 })), item(5, 21, 59.9, 10.7)];
    expect(px4StartExtra("", full).relaxed).toBe(false);
  });
});
