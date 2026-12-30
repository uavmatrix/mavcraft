import { beforeEach, describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { forgetVehicle, forgetVehicles, holdsPlan, lacksLanding, missionRefusalText, planSignature, readFrom, saysNoMission, startWrite, syncView, usePlanOnVehicle, vehiclePlan, writeFailed, wrote } from "./planOnVehicle";

const wp = (seq: number, x: number, y: number, z = 20): MissionItem => ({ seq, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });
const home = { ...wp(0, 59.9, 10.7, 0), frame: 0 };
const plan = [home, wp(1, 59.91, 10.71), wp(2, 59.92, 10.72)];
const view = (items = plan, sysid: number | null = 1, missionId = 0, total: number | null = null, now = 1e12) => syncView(items, sysid, { missionId, total }, usePlanOnVehicle.getState(), now);

describe("plan on the vehicle", () => {
  beforeEach(() => usePlanOnVehicle.setState({ synced: {}, writing: null, failed: null, epoch: 0 }));

  it("means the same item by a row number only while the vehicle holds this plan", () => {
    const holds = (items: MissionItem[], sysid?: number) => holdsPlan(usePlanOnVehicle.getState().synced, sysid, items);
    expect(holds(plan, 1)).toBe(false);
    wrote(1, plan, 0);
    expect(holds(plan, 1)).toBe(true);
    expect(holds(plan, 2)).toBe(false);
    expect(holds(plan)).toBe(false);
    // A point put in between: the vehicle's item 2 is now row 3.
    expect(holds([home, plan[1], wp(2, 59.915, 10.715), wp(3, 59.92, 10.72)], 1)).toBe(false);
  });

  it("knows nothing before a write or read", () => {
    expect(view().kind).toBe("unknown");
    expect(view(plan, null).kind).toBe("unknown");
  });

  it("shows the write while it runs, then the plan as on the vehicle", () => {
    startWrite(1);
    expect(view().kind).toBe("writing");
    // Another vehicle's view is not affected.
    expect(view(plan, 2).kind).toBe("unknown");
    wrote(1, plan, 0, 1000);
    expect(view()).toEqual({ kind: "onVehicle", count: 2, at: 1000, how: "written" });
  });

  it("has nothing to say about an erased plan until there is one on screen", () => {
    wrote(1, [], 0, 1000);
    expect(view([home]).kind).toBe("unknown");
    expect(view([]).kind).toBe("unknown");
    expect(view().kind).toBe("edited");
    // Written again from another ground station.
    expect(view([home], 1, 0, 3).kind).toBe("changedOnVehicle");
    expect(view([home], 1, 77, 3).kind).toBe("changedOnVehicle");
    expect(view(plan, 1, 77, 3).kind).toBe("changedOnVehicle");
  });

  it("goes back to matching when an edit is undone", () => {
    wrote(1, plan, 0, 1000);
    const moved = [home, wp(1, 59.91, 10.71), wp(2, 59.93, 10.72)];
    expect(view(moved).kind).toBe("edited");
    expect(view(plan.map((x) => ({ ...x }))).kind).toBe("onVehicle");
  });

  it("ignores home, which the vehicle replaces with its own", () => {
    wrote(1, plan, 0);
    expect(view([{ ...home, x: 59.95, z: 123 }, ...plan.slice(1)]).kind).toBe("onVehicle");
  });

  it("sees the plan replaced on the vehicle by its id, once settled", () => {
    wrote(1, plan, 0xabc, 1000);
    expect(view(plan, 1, 0xabc).kind).toBe("onVehicle");
    expect(view(plan, 1, 0).kind).toBe("onVehicle");
    // The old plan's id can still be in telemetry just after the write.
    expect(view(plan, 1, 0xdef, null, 2000).kind).toBe("onVehicle");
    expect(view(plan, 1, 0xdef).kind).toBe("changedOnVehicle");
    // With an id, the count is not used (PX4 may hold another count).
    expect(view(plan, 1, 0xabc, 9).kind).toBe("onVehicle");
  });

  it("forgets everything when links close, and ignores writes that finish after", () => {
    wrote(1, plan, 0, 1000);
    const epoch = startWrite(1);
    forgetVehicles();
    expect(view().kind).toBe("unknown");
    wrote(1, plan, 0, 2000, epoch);
    writeFailed({ sysid: 1, text: "x", item: null }, epoch);
    expect(view().kind).toBe("unknown");
  });

  it("sees the plan replaced on the vehicle by its item count, once settled", () => {
    wrote(1, plan, 0, 1000);
    expect(view(plan, 1, 0, 2, 5000).kind).toBe("onVehicle");
    // Just after the write the vehicle may still report the old plan's count.
    expect(view(plan, 1, 0, 7, 2000).kind).toBe("onVehicle");
    expect(view(plan, 1, 0, 7, 5000).kind).toBe("changedOnVehicle");
  });

  it("sees that the vehicle holds no mission any more, once settled", () => {
    wrote(1, plan, 0, 1000);
    const st = () => usePlanOnVehicle.getState();
    // ArduPilot with an empty mission: no total (the core gives null), mission_state 1.
    const empty = vehiclePlan({ firmware: "ardupilot", mission_id: 0, mission_total: null, mission_state: 1 });
    expect(empty).toEqual({ missionId: 0, total: null, empty: true });
    // Just after the write the vehicle may still say what it said before it.
    expect(syncView(plan, 1, empty, st(), 2000).kind).toBe("onVehicle");
    expect(syncView(plan, 1, empty, st(), 5000).kind).toBe("changedOnVehicle");
    // Holding one, or not saying: as before.
    for (const mission_state of [0, 2, 3, 4, 5, undefined]) {
      expect(syncView(plan, 1, vehiclePlan({ firmware: "ardupilot", mission_id: 0, mission_total: 2, mission_state }), st(), 5000).kind, String(mission_state)).toBe("onVehicle");
    }
    expect(syncView(plan, 1, vehiclePlan(null), st(), 5000).kind).toBe("onVehicle");
    // PX4 is told apart by its plan id: it can say "no mission" of a plan it holds but won't fly.
    expect(vehiclePlan({ firmware: "px4", mission_id: 7, mission_total: null, mission_state: 1 }).empty).toBe(false);
    // A row number means nothing on a vehicle that lost the plan ("fly to this waypoint" in the map menus).
    const holds = (empty: boolean, now: number) => holdsPlan(st().synced, 1, plan, empty, now);
    expect(holds(false, 5000)).toBe(true);
    expect(holds(true, 2000)).toBe(true);
    expect(holds(true, 5000)).toBe(false);
    expect(saysNoMission({ firmware: "ardupilot", mission_state: 1 })).toBe(true);
    expect(saysNoMission({ firmware: "ardupilot", mission_state: 2 })).toBe(false);
    expect(saysNoMission({ firmware: "px4", mission_state: 1 })).toBe(false);
    expect(saysNoMission(undefined)).toBe(false);
    // Erased from here: an empty vehicle is what was asked for.
    wrote(1, [home], 0, 1000);
    expect(syncView([home], 1, empty, st(), 5000).kind).toBe("unknown");
  });

  it("forgets the plan of a vehicle that was swapped for another on the same id", () => {
    wrote(1, plan, 0, 1000);
    wrote(2, plan, 0, 1000);
    startWrite(1);
    writeFailed({ sysid: 1, text: "Not written", item: 2 });
    forgetVehicle(1);
    expect(view(plan, 1).kind).toBe("unknown");
    expect(holdsPlan(usePlanOnVehicle.getState().synced, 1, plan)).toBe(false);
    // The other vehicle keeps its own.
    expect(view(plan, 2).kind).toBe("onVehicle");
    expect(holdsPlan(usePlanOnVehicle.getState().synced, 2, plan)).toBe(true);
  });

  it("keeps a refusal up until the next write or a read", () => {
    wrote(1, plan, 0);
    startWrite(1);
    writeFailed({ sysid: 1, text: "Not written", item: 2 });
    expect(view().kind).toBe("failed");
    startWrite(1);
    expect(view().kind).toBe("writing");
    writeFailed({ sysid: 1, text: "Not written", item: 2 });
    readFrom(1, plan, 0, 5);
    expect(view()).toEqual({ kind: "onVehicle", count: 2, at: 5, how: "read" });
  });

  it("signature covers what makes items differ", () => {
    expect(planSignature(plan)).not.toBe(planSignature([home, wp(1, 59.91, 10.71, 30), wp(2, 59.92, 10.72)]));
    expect(planSignature(plan)).toBe(planSignature([home, { ...wp(1, 59.91, 10.71), seq: 7, current: true }, wp(2, 59.92, 10.72)]));
    // A yaw that isn't set comes back from the vehicle as 0.
    expect(planSignature([home, { ...wp(1, 59.91, 10.71), param4: null as unknown as number }, wp(2, 59.92, 10.72)])).toBe(planSignature(plan));
  });
});

describe("a mission without a landing sequence", () => {
  const items = [0, 1, 2].map((seq) => ({ seq, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 60 + seq, y: 10, z: 50 })) as MissionItem[];
  const landing = [...items, { ...items[1], seq: 3, command: 189 }];
  const t = (o = {}) => ({ sysid: 1, firmware: "ardupilot", mission_id: 0, mission_total: 2, mission_state: 3, ...o }) as Parameters<typeof lacksLanding>[0];
  beforeEach(() => forgetVehicles());

  it("is known after a write or a read, also while another plan is on screen", () => {
    expect(lacksLanding(t())).toBe(false);
    wrote(1, items, 0, 1000);
    expect(lacksLanding(t())).toBe(true);
    readFrom(1, landing, 0, 1000);
    expect(lacksLanding(t({ mission_total: 3 }))).toBe(false);
  });

  it("isn't claimed of another vehicle, nor of a mission put there from elsewhere", () => {
    wrote(1, items, 0, 1000);
    expect(lacksLanding(null)).toBe(false);
    expect(lacksLanding(t({ sysid: 2 }))).toBe(false);
    expect(lacksLanding(t({ mission_total: 5 }))).toBe(false);
    // It sends neither a count nor an id: a mission put there from elsewhere wouldn't show.
    expect(lacksLanding(t({ mission_total: null }))).toBe(false);
    startWrite(1);
    expect(lacksLanding(t())).toBe(false);
  });
});

describe("refusal text", () => {
  it("names the item, what was wrong and the vehicle's reason", () => {
    expect(missionRefusalText(["MAV_MISSION_INVALID_PARAM5_X", 3, "Mission: bad lat"])).toEqual({ text: "Not written: item 3, latitude is not valid: Mission: bad lat", item: 3 });
    expect(missionRefusalText(["MAV_MISSION_NO_SPACE", null, null])).toEqual({ text: "Not written: too many items for the vehicle", item: null });
    expect(missionRefusalText(["MAV_MISSION_INVALID", 0, null]).text).toBe("Not written: Home, invalid item");
    expect(missionRefusalText(["MAV_MISSION_SOMETHING_NEW", null, null]).text).toBe("Not written: something new");
    // As the app shell delivers it: the detail array as JSON text.
    expect(missionRefusalText('["MAV_MISSION_INVALID_PARAM7",2,null]')).toEqual({ text: "Not written: item 2, altitude is not valid", item: 2 });
  });
});

it("the map menu checks the plan again when a row is clicked", () => {
  const menu = Object.values(import.meta.glob<string>("../components/MapMenu.tsx", { query: "?raw", import: "default", eager: true }))[0];
  expect(menu).toContain("jumpToRow(i)");
  expect(menu).not.toContain('mapCommand("missionCurrent"');
});
