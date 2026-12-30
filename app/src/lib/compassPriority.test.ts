import { describe, expect, it } from "vitest";
import { busText, compassOrder, decodeDevId, moveEntry, needsReboot, priorityWrites, rowAt, sensorName } from "./compassPriority";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
const t = (key: string, o: Record<string, string | number>) => `${key.split(".").pop()} ${Object.values(o).join(" ")}`;

// ArduCopter SITL's three simulated compasses.
const CAN = 97539; // DroneCAN, node 125
const LSM = 131874; // SPI bus 4, device 3, LSM303D
const AK = 263178; // SPI bus 1, device 4, AK8963

const sitl = {
  COMPASS_PRIO1_ID: CAN,
  COMPASS_PRIO2_ID: LSM,
  COMPASS_PRIO3_ID: AK,
  COMPASS_DEV_ID: CAN,
  COMPASS_DEV_ID2: LSM,
  COMPASS_DEV_ID3: AK,
  COMPASS_DEV_ID4: 0,
  COMPASS_USE: 1,
  COMPASS_USE2: 1,
  COMPASS_USE3: 0,
  COMPASS_EXTERNAL: 1,
  COMPASS_EXTERN2: 0,
  COMPASS_EXTERN3: 0,
  COMPASS_OFS_X: 5,
  COMPASS_OFS_Y: 13,
  COMPASS_OFS_Z: -18,
  COMPASS_OFS2_X: 0,
  COMPASS_OFS2_Y: 0,
  COMPASS_OFS2_Z: 0,
  COMPASS_OFS3_X: 1,
  COMPASS_OFS3_Y: 0,
  COMPASS_OFS3_Z: 0,
};

describe("decodeDevId", () => {
  it("splits bus type, bus, address and device type", () => {
    expect(decodeDevId(LSM)).toEqual({ id: LSM, bus: "spi", busNum: 4, address: 3, devtype: 2 });
    expect(decodeDevId(AK)).toEqual({ id: AK, bus: "spi", busNum: 1, address: 4, devtype: 4 });
    expect(decodeDevId(CAN)).toEqual({ id: CAN, bus: "dronecan", busNum: 0, address: 125, devtype: 1 });
    // External RM3100 on I2C bus 0 at 0x20.
    const rm = 1 | (0 << 3) | (0x20 << 8) | (0x11 << 16);
    expect(decodeDevId(rm)).toMatchObject({ bus: "i2c", busNum: 0, address: 0x20, devtype: 0x11 });
  });

  it("is null for empty ids", () => {
    expect(decodeDevId(0)).toBeNull();
    expect(decodeDevId(-1)).toBeNull();
    expect(decodeDevId(NaN)).toBeNull();
  });

  it("names the chip, except where the id holds a node or port", () => {
    expect(sensorName(decodeDevId(LSM)!)).toBe("LSM303D");
    expect(sensorName(decodeDevId(AK)!)).toBe("AK8963");
    expect(sensorName(decodeDevId(1 | (0x0e << 8) | (0x0a << 16))!)).toBe("IST8310");
    expect(sensorName(decodeDevId(CAN)!)).toBeNull();
    expect(sensorName(decodeDevId(1 | (0x99 << 16))!)).toBeNull();
  });

  it("says where it is connected", () => {
    expect(busText(decodeDevId(1 | (1 << 3) | (0x0e << 8) | (0x0a << 16))!, t)).toBe("i2c I2C 1 0x0E");
    expect(busText(decodeDevId(LSM)!, t)).toBe("other SPI 4 3");
    expect(busText(decodeDevId(CAN)!, t)).toBe("can 125");
    expect(busText(decodeDevId(3 | (10 << 8) | (2 << 16))!, t)).toBe("canSensor 10 2");
  });
});

describe("compassOrder", () => {
  it("is null without a priority list (PX4, old ArduPilot)", () => {
    expect(compassOrder(P({ COMPASS_USE: 1, COMPASS_DEV_ID: CAN }))).toBeNull();
  });

  it("lists the compasses in priority order with their slot's settings", () => {
    const o = compassOrder(P(sitl))!;
    expect(o.rebootNeeded).toBe(false);
    expect(o.entries.map((e) => [e.id, e.state, e.use, e.external, e.calibrated])).toEqual([
      [CAN, "ok", true, true, true],
      [LSM, "ok", true, false, false],
      [AK, "ok", false, false, true],
    ]);
  });

  it("marks a listed compass that wasn't found at boot as missing", () => {
    const o = compassOrder(P({ ...sitl, COMPASS_DEV_ID2: 0 }))!;
    expect(o.entries[1]).toMatchObject({ id: LSM, state: "missing", external: null, calibrated: null });
    expect(o.rebootNeeded).toBe(false);
  });

  it("adds compasses found beyond the three slots as spares", () => {
    const o = compassOrder(P({ ...sitl, COMPASS_DEV_ID4: 97283, COMPASS_DEV_ID5: 97283 }))!;
    expect(o.entries.map((e) => [e.id, e.state])).toEqual([
      [CAN, "ok"],
      [LSM, "ok"],
      [AK, "ok"],
      [97283, "spare"],
    ]);
  });

  it("asks for a reboot when the order changed since boot", () => {
    const o = compassOrder(P({ ...sitl, COMPASS_PRIO1_ID: LSM, COMPASS_PRIO2_ID: CAN }))!;
    expect(o.entries.map((e) => e.id)).toEqual([LSM, CAN, AK]);
    // Each still shows its own calibration from the slot it is in now.
    expect(o.entries[0]).toMatchObject({ external: false, calibrated: false });
    expect(o.rebootNeeded).toBe(true);
  });

  it("shows a found compass with an empty slot as a spare", () => {
    const o = compassOrder(P({ ...sitl, COMPASS_PRIO3_ID: 0 }))!;
    expect(o.entries[2]).toMatchObject({ id: AK, state: "spare", use: true });
  });
});

describe("priorityWrites", () => {
  it("writes nothing when nothing changed", () => {
    const o = compassOrder(P(sitl))!;
    expect(priorityWrites(P(sitl), o.entries)).toEqual([]);
  });

  it("swaps the first two", () => {
    const o = compassOrder(P(sitl))!;
    expect(priorityWrites(P(sitl), moveEntry(o.entries, 1, 0))).toEqual([
      ["COMPASS_PRIO1_ID", LSM],
      ["COMPASS_PRIO2_ID", CAN],
    ]);
  });

  it("moves Use with the compass", () => {
    const o = compassOrder(P(sitl))!;
    // AK8963 (not used, third) to the top.
    expect(priorityWrites(P(sitl), moveEntry(o.entries, 2, 0))).toEqual([
      ["COMPASS_PRIO1_ID", AK],
      ["COMPASS_USE", 0],
      ["COMPASS_PRIO2_ID", CAN],
      ["COMPASS_PRIO3_ID", LSM],
      ["COMPASS_USE3", 1],
    ]);
  });

  it("removes a missing compass and lets the next ones move up", () => {
    const p = P({ ...sitl, COMPASS_DEV_ID: 0 });
    const o = compassOrder(p)!;
    expect(o.entries[0].state).toBe("missing");
    const w = priorityWrites(p, o.entries.slice(1));
    expect(w).toEqual([
      ["COMPASS_PRIO1_ID", LSM],
      ["COMPASS_PRIO2_ID", AK],
      ["COMPASS_USE2", 0],
      ["COMPASS_PRIO3_ID", 0],
    ]);
  });

  it("brings a spare into the list and ignores duplicates", () => {
    const p = P({ ...sitl, COMPASS_DEV_ID4: 97283 });
    const o = compassOrder(p)!;
    const order = moveEntry(o.entries, 3, 2).map((e) => ({ id: e.id, use: true }));
    expect(priorityWrites(p, [...order, order[0]])).toEqual([
      ["COMPASS_PRIO3_ID", 97283],
      ["COMPASS_USE3", 1],
    ]);
  });
});

describe("needsReboot", () => {
  it("only for a new order: ArduPilot follows the Use switches at once", () => {
    const o = compassOrder(P(sitl))!;
    expect(needsReboot(priorityWrites(P(sitl), moveEntry(o.entries, 1, 0)))).toBe(true);
    const off = priorityWrites(P(sitl), o.entries.map((e, i) => ({ ...e, use: i === 1 ? false : e.use })));
    expect(off).toEqual([["COMPASS_USE2", 0]]);
    expect(needsReboot(off)).toBe(false);
  });
});

describe("moveEntry", () => {
  it("moves a row and leaves the input alone", () => {
    const a = [1, 2, 3, 4];
    expect(moveEntry(a, 3, 0)).toEqual([4, 1, 2, 3]);
    expect(moveEntry(a, 0, 9)).toEqual([2, 3, 4, 1]);
    expect(moveEntry(a, 5, 0)).toBe(a);
    expect(a).toEqual([1, 2, 3, 4]);
  });
});

describe("dragging a row", () => {
  it("lands on the row under the pointer, or the nearest one", () => {
    const rows = [
      { top: 10, bottom: 50 },
      { top: 50, bottom: 90 },
      // The "not used" line sits between the third slot and the spares.
      { top: 110, bottom: 150 },
    ];
    expect(rowAt(rows, 60)).toBe(1);
    expect(rowAt(rows, -5)).toBe(0);
    expect(rowAt(rows, 100)).toBe(2);
    expect(rowAt(rows, 999)).toBe(2);
  });
});
