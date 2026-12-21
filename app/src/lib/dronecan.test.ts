import { describe, expect, it } from "vitest";
import type { CanParam, CanValue, CanState, CanTrafficRow } from "./core";
import { applyState, canPorts, dronecanBuses, filterTraffic, fmtUptime, forgetUnwritten, fwProgress, healthTone, keepUnwritten, modeKey, parseValue, sameValue, shortName, showValue, typeLabel, unwrittenEdits, writeCanParams } from "./dronecan";
import { hardwarePageApplies } from "./hardware";

const p = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

describe("CAN ports", () => {
  it("lists ports with their driver's protocol", () => {
    const params = p({ CAN_P1_DRIVER: 1, CAN_P1_BITRATE: 1000000, CAN_P2_DRIVER: 0, CAN_D1_PROTOCOL: 1 });
    expect(canPorts(params)).toEqual([
      { bus: 0, driver: 1, bitrate: 1000000, protocol: 1 },
      { bus: 1, driver: 0, bitrate: undefined, protocol: undefined },
    ]);
    expect(dronecanBuses(params)).toEqual([0]);
  });

  it("watches only ports whose driver speaks DroneCAN", () => {
    expect(dronecanBuses(p({ CAN_P1_DRIVER: 1, CAN_D1_PROTOCOL: 4, CAN_P2_DRIVER: 2, CAN_D2_PROTOCOL: 1 }))).toEqual([1]);
    // Both ports on one driver: both buses.
    expect(dronecanBuses(p({ CAN_P1_DRIVER: 1, CAN_P2_DRIVER: 1, CAN_D1_PROTOCOL: 1 }))).toEqual([0, 1]);
  });

  it("shows the page on ArduPilot boards with a CAN port only", () => {
    expect(hardwarePageApplies("can", "ardupilot", "copter", p({ CAN_P1_DRIVER: 0 }))).toBe(true);
    expect(hardwarePageApplies("can", "ardupilot", "copter", p({}))).toBe(false);
    expect(hardwarePageApplies("can", "px4", "copter", p({ CAN_P1_DRIVER: 1 }))).toBe(false);
  });
});

const intParam: CanParam = { name: "GPS_TYPE", value: { type: "int", value: 1 }, default: { type: "int", value: 1 }, min: { type: "int", value: 0 }, max: { type: "int", value: 30 } };
const realParam: CanParam = { name: "X", value: { type: "real", value: 0.5 }, default: { type: "empty" }, min: { type: "empty" }, max: { type: "empty" } };

describe("node parameter values", () => {
  it("parses into the parameter's own type, inside its range", () => {
    expect(parseValue(intParam, "17")).toEqual({ ok: true, value: { type: "int", value: 17 } });
    expect(parseValue(intParam, "1.5")).toEqual({ ok: false, why: "whole" });
    expect(parseValue(intParam, "31")).toEqual({ ok: false, why: "range" });
    expect(parseValue(intParam, "abc")).toEqual({ ok: false, why: "number" });
    expect(parseValue(realParam, "0,25")).toEqual({ ok: true, value: { type: "real", value: 0.25 } });
    const b: CanParam = { ...realParam, value: { type: "bool", value: false } };
    expect(parseValue(b, "1")).toEqual({ ok: true, value: { type: "bool", value: true } });
  });

  it("shows floats without float noise", () => {
    expect(showValue({ type: "real", value: 0.10000000149011612 })).toBe("0.1");
    expect(showValue({ type: "empty" })).toBe("");
    expect(sameValue({ type: "int", value: 3 }, { type: "int", value: 3 })).toBe(true);
    expect(sameValue({ type: "int", value: 3 }, { type: "real", value: 3 })).toBe(false);
  });
});

describe("node display", () => {
  it("formats health, mode, uptime and names", () => {
    expect(healthTone({ online: true, status: { health: 0 } as never })).toBe("ok");
    expect(healthTone({ online: true, status: { health: 2 } as never })).toBe("bad");
    expect(healthTone({ online: false, status: { health: 0 } as never })).toBe("off");
    expect(modeKey(3)).toBe("softwareUpdate");
    expect(modeKey(7)).toBe("offline");
    expect(fmtUptime(3725)).toBe("01:02:05");
    expect(fmtUptime(90061)).toBe("1d 01:01");
    expect(shortName("com.cubepilot.here4")).toBe("here4");
    expect(shortName("org.ardupilot:0")).toBe("0");
    expect(typeLabel("uavcan.equipment.gnss.Fix2", 1063)).toBe("gnss.Fix2");
    expect(typeLabel(null, 20007)).toBe("#20007");
    expect(fwProgress(150, 300)).toBe(0.5);
    expect(fwProgress(1, 0)).toBe(0);
  });
});

const row = (seq: number, source: number, name: string | null, dest: number | null = null): CanTrafficRow => ({
  seq,
  t_ms: seq,
  bus: 0,
  source,
  dest,
  kind: dest === null ? "msg" : "req",
  type_id: 341,
  name,
  frames: 1,
  data: "",
});

describe("traffic", () => {
  it("filters by node or type name", () => {
    const rows = [row(1, 124, "uavcan.protocol.NodeStatus"), row(2, 10, "uavcan.equipment.esc.RawCommand"), row(3, 127, "uavcan.protocol.param.GetSet", 124)];
    expect(filterTraffic(rows, "#124").map((r) => r.seq)).toEqual([1, 3]);
    expect(filterTraffic(rows, "esc").map((r) => r.seq)).toEqual([2]);
    expect(filterTraffic(rows, " ")).toHaveLength(3);
  });

  it("appends rows and rate history, and keeps rows while paused", () => {
    const s = { buses: [{ bus: 0, rate: 100 }], traffic: [row(5, 1, null)] } as CanState;
    const a = applyState({ rates: {}, traffic: [], paused: false }, s);
    expect(a.rates[0]).toEqual([100]);
    expect(a.traffic.map((r) => r.seq)).toEqual([5]);
    const b = applyState({ ...a, paused: true }, { ...s, traffic: [row(6, 1, null)] });
    expect(b.traffic.map((r) => r.seq)).toEqual([5]);
    expect(b.rates[0]).toEqual([100, 100]);
  });
});

describe("writing a node's parameters", () => {
  const int = (v: number): CanValue => ({ type: "int", value: v }) as CanValue;
  const par = (name: string, v: number) => ({ name, value: int(v), default: int(0), min: int(0), max: int(9) }) as CanParam;
  const list = [par("A", 1), par("B", 1), par("C", 1)];
  const edits = ["A", "B", "C"].map((name) => ({ name, value: int(5) }));

  it("keeps the edits that failed and shows what the node stored", async () => {
    const r = await writeCanParams(list, edits, async (name) => {
      if (name === "B") throw { code: "timeout" };
      return par(name, 4);
    });
    expect(r.left).toEqual(["B"]);
    expect(r.list).toEqual([par("A", 4), par("B", 1), par("C", 4)]);
    expect(r.errors.map((e) => e.name)).toEqual(["B"]);
  });

  it("stops when another drone became active", async () => {
    const sent: string[] = [];
    const r = await writeCanParams(list, edits, async (name) => {
      sent.push(name);
      if (name === "B") throw { code: "wrong_vehicle" };
      return par(name, 5);
    });
    expect(sent).toEqual(["A", "B"]);
    expect(r.left).toEqual(["B", "C"]);
    expect(r.errors).toHaveLength(1);
  });
});

it("keeps what an interrupted write left over for that drone, bus and node only", () => {
  const node = { bus: 0, id: 10 };
  keepUnwritten(1, node, { GPS_TYPE: "3" });
  expect(unwrittenEdits(1, node)).toEqual({ GPS_TYPE: "3" });
  expect(unwrittenEdits(2, node)).toEqual({});
  expect(unwrittenEdits(1, { bus: 1, id: 10 })).toEqual({});
  expect(unwrittenEdits(1, { bus: 0, id: 11 })).toEqual({});
  forgetUnwritten(1, node);
  expect(unwrittenEdits(1, node)).toEqual({});
});
