// The delivery as one thing in the plan, through the edits a user makes:
// insert from the card, add waypoints after it (map click, + buttons), move
// rows around it, move it, delete rows above it, open it again and change it.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { MissionItem } from "./core";
import { CMD, moveRows, newWaypoint, renumber } from "./mission";
import { useApp } from "./store";
import { useSurveyPrefs } from "./surveyState";
import { addWaypointAt } from "./planClick";
import { blockAt, deliveryBlocks, gapOutsideBlocks, moveDelivery, nudgeTarget, withWholeBlocks, type DropMethod } from "./delivery";
import { cancelDelivery, commitDelivery, deliveryInsertion, editDeliveryAt, editedBlockStart, startDelivery, useDelivery } from "./deliveryState";
import { currentVehicle } from "./surveyState";

const HOME: MissionItem = { seq: 0, frame: 0, command: CMD.NAV_WAYPOINT, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 58.2859278, y: 8.2949117, z: 0 };
const wp = (lat: number, lon: number) => newWaypoint(0, lat, lon, 30);
// Bernt's plan from the report: home and four waypoints.
const PLAN = renumber([HOME, wp(58.2871681, 8.2931864), wp(58.2869313, 8.2981002), wp(58.2859669, 8.2992697), wp(58.2861812, 8.3022308)]);
const DROP = { lat: 58.2864812, lon: 8.3022308 };

const mission = () => useApp.getState().mission;
const blocks = () => deliveryBlocks(mission());

function insert(method: DropMethod, at = DROP) {
  startDelivery(currentVehicle().v, at);
  const d = useDelivery.getState().delivery!;
  useDelivery.getState().set({ delivery: { ...d, method } });
  return commitDelivery();
}

beforeEach(() => {
  cancelDelivery();
  useSurveyPrefs.getState().set({ planFor: "ap-copter" });
  useApp.setState({ vehicleSeen: false, profile: null, mission: PLAN, selectedWp: null });
});

describe("a delivery in the plan", () => {
  for (const method of ["place", "gripper", "winch", "servo"] as const) {
    it(`${method}: inserted as one delivery, card closed, first row picked`, () => {
      const r = insert(method);
      expect(r.ok).toBe(true);
      expect(r.updated).toBe(false);
      const b = blocks();
      expect(b).toHaveLength(1);
      expect(b[0].start).toBe(5);
      expect(b[0].count).toBe(r.count);
      expect(b[0].delivery.method).toBe(method);
      expect(b[0].delivery.at).toEqual(DROP);
      expect(useDelivery.getState().delivery).toBeNull();
      expect(useApp.getState().selectedWp).toBe(5);
    });

    it(`${method}: stays one delivery when waypoints are added after it, rows move around it, and rows above go`, () => {
      insert(method);
      const n = blocks()[0].count;
      // A map click adds a waypoint at the end.
      expect(addWaypointAt(58.287, 8.304)).toBe(true);
      expect(blocks()).toHaveLength(1);
      expect(mission()).toHaveLength(5 + n + 1);
      // The new waypoint moved above the delivery (one step up jumps the whole delivery).
      const last = mission().length - 1;
      const up = nudgeTarget([last], -1, mission().length, blocks())!;
      expect(up).toEqual({ to: 5, first: 5 });
      useApp.setState({ mission: moveRows(mission(), [last], up.to) });
      expect(blocks()[0].start).toBe(6);
      // A row above is deleted.
      useApp.setState({ mission: renumber(mission().filter((_, i) => i !== 2)) });
      expect(blocks()[0].start).toBe(5);
      expect(blocks()[0].delivery.method).toBe(method);
    });
  }

  it("Bernt's report: Place gives one delivery of two rows (waypoint overhead + payload place), the waypoint before it stays a plain waypoint", () => {
    insert("place");
    const b = blocks()[0];
    expect(mission().slice(b.start, b.start + b.count).map((x) => x.command)).toEqual([CMD.NAV_WAYPOINT, 94]);
    expect(blockAt(blocks(), 4)).toBeUndefined();
  });

  it("opens again from any of its rows, and Update replaces it in place even after it was moved", () => {
    insert("gripper");
    addWaypointAt(58.287, 8.304);
    const last = mission().length - 1;
    useApp.setState({ mission: moveRows(mission(), [last], 5) });
    const b = blocks()[0];
    expect(editDeliveryAt(b.start + 2)).toBe(true);
    expect(useDelivery.getState().delivery?.method).toBe("gripper");
    expect(editedBlockStart(mission())).toBe(b.start);
    // Moved again while the card is open: still found (not inserted a second time).
    useApp.setState({ mission: moveRows(mission(), [1], mission().length) });
    expect(deliveryInsertion(mission(), useDelivery.getState().block).remove).toBe(b.count);
    const d = useDelivery.getState().delivery!;
    useDelivery.getState().set({ delivery: { ...d, method: "winch" } });
    const r = commitDelivery();
    expect(r.updated).toBe(true);
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0].delivery.method).toBe("winch");
  });

  it("two deliveries: each found, stepped through, and the second opens on its own", () => {
    insert("place");
    insert("servo", { lat: 58.2858, lon: 8.306 });
    expect(blocks().map((b) => b.delivery.method)).toEqual(["place", "servo"]);
    expect(editDeliveryAt(blocks()[1].start)).toBe(true);
    expect(useDelivery.getState().delivery?.method).toBe("servo");
  });

  it("dragging its marker moves all its rows together", () => {
    insert("winch");
    const b = blocks()[0];
    const to = { lat: 58.2866, lon: 8.3031 };
    useApp.setState({ mission: moveDelivery(mission(), b, to) });
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0].delivery.at).toEqual(to);
    expect(blocks()[0].delivery.method).toBe("winch");
  });

  it("a Return after it is part of it", () => {
    startDelivery(currentVehicle().v, DROP);
    const d = useDelivery.getState().delivery!;
    useDelivery.getState().set({ delivery: { ...d, method: "gripper", after: "rtl" } });
    commitDelivery();
    const b = blocks()[0];
    expect(mission()[b.start + b.count - 1].command).toBe(CMD.NAV_RETURN_TO_LAUNCH);
  });
});

describe("rows as whole deliveries", () => {
  const b = [{ start: 3, count: 4 }] as Parameters<typeof withWholeBlocks>[1];
  it("picking one row picks the whole delivery", () => {
    expect(withWholeBlocks([4], b)).toEqual([3, 4, 5, 6]);
    expect(withWholeBlocks([1, 6], b)).toEqual([1, 3, 4, 5, 6]);
  });
  it("nothing drops between a delivery's rows", () => {
    expect(gapOutsideBlocks(4, b)).toBe(3);
    expect(gapOutsideBlocks(6, b)).toBe(7);
    expect(gapOutsideBlocks(3, b)).toBe(3);
    expect(gapOutsideBlocks(7, b)).toBe(7);
  });
  it("one step jumps a whole delivery", () => {
    expect(nudgeTarget([2], 1, 9, b)).toEqual({ to: 7, first: 6 });
    expect(nudgeTarget([7], -1, 9, b)).toEqual({ to: 3, first: 3 });
    expect(nudgeTarget([3, 4, 5, 6], 1, 9, b)).toEqual({ to: 8, first: 4 });
    expect(nudgeTarget([3, 4, 5, 6], -1, 9, b)).toEqual({ to: 2, first: 2 });
    expect(nudgeTarget([1], -1, 9, b)).toBeNull();
    expect(nudgeTarget([8], 1, 9, b)).toBeNull();
  });
});

describe("a map's right-click menu on a delivery", () => {
  it("deletes, moves and inserts around the whole delivery, and leaves its heights and commands to the card", async () => {
    const { deleteItem, insertNear, moveItem, setItemAlt, setItemCommand } = await import("./missionEdit");
    insert("gripper");
    addWaypointAt(58.287, 8.304);
    const b = blocks()[0];
    const n = mission().length;
    // Insert after any of its rows: after the delivery.
    await insertNear(b.start + 1, "after");
    expect(blocks()[0].start).toBe(b.start);
    expect(useApp.getState().selectedWp).toBe(b.start + b.count);
    expect(mission()).toHaveLength(n + 1);
    // Insert before the waypoint right after it: still after the delivery, not inside.
    await insertNear(b.start - 1, "after");
    expect(blocks()[0].start).toBe(b.start + 1);
    // Move earlier: the whole delivery jumps the waypoint above it.
    await moveItem(blocks()[0].start, -1);
    expect(blocks()[0].start).toBe(b.start);
    // A waypoint moved later jumps the whole delivery.
    await moveItem(b.start - 1, 1);
    expect(blocks()[0].start).toBe(b.start - 1);
    expect(blocks()[0].delivery.method).toBe("gripper");
    // Height and type of a delivery row: not from the menu.
    const before = mission();
    await setItemAlt(blocks()[0].start + 1, 50);
    await setItemCommand(blocks()[0].start, CMD.NAV_LAND);
    expect(mission()).toBe(before);
    // Delete: all its rows, nothing else.
    const len = mission().length;
    await deleteItem(blocks()[0].start + 2);
    expect(blocks()).toHaveLength(0);
    expect(mission()).toHaveLength(len - b.count);
    expect(mission().every((x) => x.command === CMD.NAV_WAYPOINT)).toBe(true);
  });
});
