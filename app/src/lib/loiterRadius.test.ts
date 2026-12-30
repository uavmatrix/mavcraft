import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FleetVehicle, Firmware, VehicleClass, VehicleCommands, Vtol } from "./core";
import { planAction } from "./fleetPlan";
import {
  clampLoiter,
  circlesNow,
  loiterCentre,
  loiterRange,
  loiterTargets,
  checkLoiterRestore,
  forgetOldRadius,
  onLoiterParam,
  rememberOldRadius,
  restoresDue,
  signedRadius,
  useLoiterPrefs,
} from "./loiterRadius";
import { distanceM } from "./geo";
import { useLogbook } from "./logbook";
// Written by the core's own tests from its per-vehicle tables (autopilot.rs).
import table from "./vehicleCommands.fixture.json";

function veh(sysid: number, firmware: Firmware, cls: VehicleClass, vtol: Vtol = "no", p: Partial<FleetVehicle> = {}): FleetVehicle {
  const row = table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === vtol)!;
  return {
    sysid,
    firmware,
    class: cls,
    vtol,
    commands: row.commands as VehicleCommands,
    mode: "LOITER",
    armed: true,
    health: "ok",
    lat: 59.9,
    lon: 10.7,
    has_position: true,
    has_nav: true,
    wp_dist: 150,
    target_bearing: 90,
    ...p,
  } as FleetVehicle;
}

describe("loiter radius", () => {
  beforeEach(() => useLoiterPrefs.getState().reset());

  it("is offered on planes only, from the core's table", () => {
    const vs = [veh(1, "ardupilot", "plane"), veh(2, "ardupilot", "copter"), veh(3, "px4", "plane", "yes"), veh(4, "ardupilot", "rover")];
    expect(loiterTargets(vs).map((v) => v.sysid)).toEqual([1, 3]);
    expect(vs[0].commands.loiter_radius?.param).toBe("WP_LOITER_RAD");
    expect(vs[2].commands.loiter_radius?.param).toBe("NAV_LOITER_RAD");
  });

  it("does not apply while a QuadPlane hovers", () => {
    expect(circlesNow(veh(1, "ardupilot", "plane", "yes", { mode: "QLOITER" }))).toBe(false);
    expect(circlesNow(veh(1, "ardupilot", "plane", "yes", { mode: "LOITER" }))).toBe(true);
  });

  it("offers the range every target takes", () => {
    expect(loiterRange([veh(1, "ardupilot", "plane")])).toEqual({ min: 10, max: 5000, sliderMax: 1000, direction: true });
    expect(loiterRange([veh(1, "ardupilot", "plane"), veh(2, "px4", "plane")])).toEqual({ min: 25, max: 1000, sliderMax: 1000, direction: true });
    expect(loiterRange([veh(2, "px4", "plane")]).direction).toBe(false);
    expect(clampLoiter(3, 10, 1000)).toBe(10);
    expect(clampLoiter(-152.4, 10, 1000)).toBe(152);
    expect(clampLoiter(NaN, 25, 1000)).toBe(25);
    expect(signedRadius(150, false)).toBe(-150);
    expect(signedRadius(-150, true)).toBe(150);
  });

  it("finds the loiter centre from the nav target", () => {
    const v = veh(1, "ardupilot", "plane");
    const c = loiterCentre(v)!;
    expect(distanceM(v.lat, v.lon, c.lat, c.lon)).toBeCloseTo(150, 0);
    expect(c.lon).toBeGreaterThan(v.lon);
    expect(loiterCentre({ ...v, has_nav: false })).toBeNull();
  });

  it("plans the write per vehicle", () => {
    const vs = [veh(1, "ardupilot", "plane"), veh(2, "px4", "plane"), veh(3, "ardupilot", "copter")];
    const p = planAction("loiterRadius", vs, { loiterRadius: -150 });
    expect(p.action).toEqual({ kind: "loiterRadius", radius: -150 });
    expect(p.risky).toBe(false);
    expect(p.rows[0].impact?.key).toBe("fleet.impact.loiterRadiusCcw");
    // PX4 can't circle anticlockwise by parameter: clockwise, with a warning.
    expect(p.rows[1].impact?.key).toBe("fleet.impact.loiterRadius");
    expect(p.rows[1].warnings.map((w) => w.key)).toContain("fleet.warn.noLoiterDirection");
    expect(p.rows[2].skip?.key).toBe("fleet.skip.notForVehicle");
    expect(p.sends).toBe(2);
  });

  it("remembers the first old value for only this flight and puts it back on disarm", async () => {
    // Not asked for: nothing remembered.
    await onLoiterParam(1, "WP_LOITER_RAD", 60);
    expect(useLoiterPrefs.getState().restore).toEqual({});
    rememberOldRadius([1]);
    await onLoiterParam(1, "RTL_ALTITUDE", 100);
    await onLoiterParam(1, "WP_LOITER_RAD", 60);
    rememberOldRadius([1]);
    await onLoiterParam(1, "WP_LOITER_RAD", 150);
    expect(useLoiterPrefs.getState().restore).toEqual({ "id:1": 60 });
    const r = useLoiterPrefs.getState().restore;
    expect(restoresDue(r, [{ sysid: 1, armed: true, health: "ok" }])).toEqual([]);
    expect(restoresDue(r, [{ sysid: 1, armed: false, health: "lost" }])).toEqual([]);
    expect(restoresDue(r, [{ sysid: 1, armed: false, health: "ok" }])).toEqual([[1, "id:1", 60]]);
  });

  it("belongs to one flight controller, not to its id", async () => {
    rememberOldRadius([1]);
    await onLoiterParam(1, "WP_LOITER_RAD", 60, undefined, async () => "fc:aa");
    const r = useLoiterPrefs.getState().restore;
    expect(r).toEqual({ "fc:aa": 60 });
    const down = [{ sysid: 1, armed: false, health: "ok" as const }];
    expect(restoresDue(r, down, () => "fc:bb")).toEqual([]);
    expect(restoresDue(r, down, () => null)).toEqual([]);
    expect(restoresDue(r, down, () => "fc:aa")).toEqual([[1, "fc:aa", 60]]);
    // It moved to another id: still its own.
    expect(restoresDue(r, [{ ...down[0], sysid: 5 }], () => "fc:aa")).toEqual([[5, "fc:aa", 60]]);
  });

  it("waits for the serial of a plane that just took over the id", async () => {
    vi.useFakeTimers();
    try {
      useLogbook.setState({ view: { fleet: { "1": "fc:aa" }, asking: [1], unsure: [] } as never });
      rememberOldRadius([1]);
      const kept = onLoiterParam(1, "WP_LOITER_RAD", 200);
      await vi.advanceTimersByTimeAsync(700);
      expect(useLoiterPrefs.getState().restore).toEqual({});
      useLogbook.setState({ view: { fleet: { "1": "fc:bb" }, asking: [], unsure: [] } as never });
      await vi.advanceTimersByTimeAsync(700);
      await kept;
      expect(useLoiterPrefs.getState().restore).toEqual({ "fc:bb": 200 });
    } finally {
      vi.useRealTimers();
      useLogbook.setState({ view: null });
    }
  });

  it("asks who it is before the write: the last answer can be the plane's before it", async () => {
    useLogbook.setState({ view: { fleet: { "1": "fc:aa" }, asking: [], unsure: [] } as never });
    useLoiterPrefs.getState().set({ restore: { "fc:aa": 60 } });
    const send = vi.fn(async () => true);
    const down = [{ sysid: 1, armed: false, health: "ok" as const }];
    checkLoiterRestore(down, send, 1000, async () => "fc:bb");
    await new Promise((r) => setTimeout(r, 0));
    expect(send).not.toHaveBeenCalled();
    expect(useLoiterPrefs.getState().restore).toEqual({ "fc:aa": 60 });
    checkLoiterRestore(down, send, Date.now() + 20_000, async () => "fc:aa");
    await new Promise((r) => setTimeout(r, 0));
    expect(send).toHaveBeenCalledWith(1, 60);
    expect(useLoiterPrefs.getState().restore).toEqual({});
    useLogbook.setState({ view: null });
  });

  it("forgets a request whose write failed or never came", async () => {
    rememberOldRadius([2], 0);
    forgetOldRadius(2);
    await onLoiterParam(2, "WP_LOITER_RAD", 60, 1);
    rememberOldRadius([3], 0);
    // Long after: an unrelated later write is not undone.
    await onLoiterParam(3, "WP_LOITER_RAD", 60, 60_000);
    expect(useLoiterPrefs.getState().restore).toEqual({});
  });

  it("keeps the old value until the vehicle took it back, and retries later", async () => {
    useLoiterPrefs.getState().set({ restore: { "id:4": 0 } });
    const down = [{ sysid: 4, armed: false, health: "ok" as const }];
    const sent: number[] = [];
    let ok = false;
    const send = async (_s: number, v: number) => (sent.push(v), ok);
    checkLoiterRestore(down, send, 1000);
    // Still running: not sent twice.
    checkLoiterRestore(down, send, 1001);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([0]);
    expect(useLoiterPrefs.getState().restore).toEqual({ "id:4": 0 });
    // Failed: waits before the next try, then succeeds and forgets it.
    checkLoiterRestore(down, send, Date.now());
    expect(sent).toEqual([0]);
    ok = true;
    checkLoiterRestore(down, send, Date.now() + 20_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([0, 0]);
    expect(useLoiterPrefs.getState().restore).toEqual({});
  });
});
