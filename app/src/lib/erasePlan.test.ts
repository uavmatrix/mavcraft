import { beforeEach, expect, it, vi } from "vitest";
import { core } from "./core";
import { erasePlan } from "./erasePlan";
import { useResume, EMPTY } from "./missionResume";
import { usePlanOnVehicle } from "./planOnVehicle";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";

const vehicle = (sysid: number, armed = false) => useApp.setState({ t: { sysid, armed } as never });
const clear = vi.spyOn(core, "missionClear");

beforeEach(() => {
  clear.mockReset().mockResolvedValue(undefined);
  useApp.setState({ mission: [{ seq: 0 }, { seq: 1 }] as never, missionDirty: false });
  usePlanOnVehicle.setState({ synced: {}, writing: null, failed: null, epoch: 0 });
  vehicle(1);
});

it("asks, erases the vehicle's plan and keeps the one on screen", async () => {
  useResume.getState().set({ records: { 1: EMPTY } });
  const p = erasePlan();
  expect(useConfirm.getState().pending).toMatchObject({ key: "eraseMission", danger: true, vehicle: 1 });
  expect(clear).not.toHaveBeenCalled();
  answer(true);
  expect(await p).toBe(true);
  expect(clear).toHaveBeenCalledExactlyOnceWith("mission", 1);
  expect(useApp.getState().mission).toHaveLength(2);
  expect(useApp.getState().missionDirty).toBe(true);
  expect(usePlanOnVehicle.getState().synced[1].count).toBe(0);
  expect(useResume.getState().records[1]).toBeUndefined();
});

it("sends nothing when cancelled, armed meanwhile, or asked about another vehicle", async () => {
  const erase = (sysid: number, armed: boolean, yes: boolean) => {
    vehicle(1);
    const p = erasePlan();
    vehicle(sysid, armed);
    answer(yes);
    return p;
  };
  expect(await erase(1, false, false)).toBe(false);
  expect(await erase(1, true, true)).toBe(false);
  expect(await erase(2, false, true)).toBe(false);
  expect(clear).not.toHaveBeenCalled();
});

it("leaves everything as it was when the vehicle refuses", async () => {
  clear.mockRejectedValue({ code: "rejected", detail: "MAV_MISSION_ERROR" });
  const p = erasePlan();
  answer(true);
  expect(await p).toBe(false);
  expect(usePlanOnVehicle.getState().synced[1]).toBeUndefined();
});
