import { describe, expect, it } from "vitest";
import { RANGEFINDER_TYPES } from "./hardware";
import { canRuns, FIXED_BAUD, freeRangePorts, planeLanding, rangefinderCheck, rangeInstances, rangeIssues, rangeLink, rangePort, typesFor, usesAddress } from "./rangefinder";

const ps = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
/** Telemetry on 1 and 2, GPS on 3 and 4, the rest unused: ArduPilot's defaults. */
const ports = { SERIAL0_PROTOCOL: 2, SERIAL1_PROTOCOL: 2, SERIAL2_PROTOCOL: 2, SERIAL3_PROTOCOL: 5, SERIAL4_PROTOCOL: 5, SERIAL5_PROTOCOL: -1, SERIAL6_PROTOCOL: -1, SERIAL7_PROTOCOL: -1 };
const ids = (p: Record<string, number>, n = 1) => rangeIssues(ps(p), n).map((i) => i.id);

describe("rangefinder types", () => {
  it("knows how every listed type is wired", () => {
    expect(RANGEFINDER_TYPES.filter(([v]) => v !== 0 && rangeLink(v) === null)).toEqual([]);
    expect(rangeLink(0)).toBeNull();
    // A type newer than the list.
    expect(rangeLink(77)).toBeNull();
  });

  it("reads the GY-US42 from a serial port, not I2C", () => {
    expect(rangeLink(31)).toBe("serial");
    expect(usesAddress(31)).toBe(false);
    expect(FIXED_BAUD[31]).toBe(9600);
  });

  it("asks for an address only where the driver uses one", () => {
    // LidarLite answers on a fixed address.
    expect([3, 15, 21].some((v) => usesAddress(v))).toBe(false);
    expect([2, 7, 14, 16, 24, 25, 28, 40, 46, 48].every((v) => usesAddress(v))).toBe(true);
  });

  it("offers the 4.7 sensors only on 4.7, and always the one that is set", () => {
    const has = (p: Record<string, number>, now?: number) => typesFor(RANGEFINDER_TYPES, "ardupilot", ps(p), now).some(([v]) => v === 45);
    expect(has({ SYSID_THISMAV: 1 })).toBe(false);
    expect(has({ SYSID_THISMAV: 1 }, 45)).toBe(true);
    expect(has({ MAV_SYSID: 1 })).toBe(true);
  });
});

describe("serial rangefinders", () => {
  it("take the rangefinder ports in order, skipping sensors that aren't serial", () => {
    const p = ps({ ...ports, SERIAL5_PROTOCOL: 9, SERIAL7_PROTOCOL: 9, RNGFND1_TYPE: 20, RNGFND2_TYPE: 7, RNGFND3_TYPE: 27, RNGFND4_TYPE: 8 });
    expect(rangePort(p, 1)).toBe(5);
    expect(rangePort(p, 3)).toBe(7);
    expect(rangePort(p, 4)).toBeNull();
    expect(rangeIssues(p, 4)).toEqual([{ id: "noPort" }]);
  });

  it("offers only unused ports, never one that would move a sensor already set up", () => {
    expect(freeRangePorts(ps(ports))).toEqual([5, 6, 7]);
    expect(freeRangePorts(ps({ ...ports, SERIAL6_PROTOCOL: 9 }))).toEqual([7]);
    // USB is never offered, whatever it is set to.
    expect(freeRangePorts(ps({ SERIAL0_PROTOCOL: -1, SERIAL1_PROTOCOL: 2 }))).toEqual([]);
  });

  it("says nothing about ports the vehicle doesn't list", () => {
    expect(ids({ RNGFND1_TYPE: 20 })).toEqual([]);
  });
});

describe("other connections", () => {
  it("needs the sensor's CAN protocol on a port that is on, in either slot", () => {
    const base = { RNGFND1_TYPE: 39, CAN_P1_DRIVER: 1, CAN_D1_PROTOCOL: 1 };
    expect(rangeIssues(ps(base), 1)).toEqual([{ id: "noCan", protocol: 14 }]);
    expect(ids({ ...base, CAN_D1_PROTOCOL: 14 })).toEqual([]);
    expect(ids({ ...base, CAN_D1_PROTOCOL2: 14 })).toEqual([]);
    // The driver has the protocol, but no port uses that driver.
    expect(canRuns(ps({ CAN_P1_DRIVER: 0, CAN_D1_PROTOCOL: 14 }), 14)).toBe(false);
    expect(ids({ RNGFND1_TYPE: 24, CAN_P1_DRIVER: 1, CAN_D1_PROTOCOL: 1 })).toEqual([]);
  });

  it("needs an address for the sensors that never start on 0", () => {
    expect(rangeIssues(ps({ RNGFND1_TYPE: 7, RNGFND1_ADDR: 0 }), 1)).toEqual([{ id: "noAddress", use: 102 }]);
    expect(rangeIssues(ps({ RNGFND1_TYPE: 16, RNGFND1_ADDR: 0 }), 1)).toEqual([{ id: "noAddress", use: 41 }]);
    expect(ids({ RNGFND1_TYPE: 7, RNGFND1_ADDR: 102 })).toEqual([]);
    // TFmini has a default address in the driver.
    expect(ids({ RNGFND1_TYPE: 25, RNGFND1_ADDR: 0 })).toEqual([]);
  });

  it("needs its pins", () => {
    expect(ids({ RNGFND1_TYPE: 1, RNGFND1_PIN: -1 })).toEqual(["noPin"]);
    expect(ids({ RNGFND1_TYPE: 30, RNGFND1_PIN: 54, RNGFND1_STOP_PIN: -1 })).toEqual(["noTrigger"]);
    expect(ids({ RNGFND1_TYPE: 5, RNGFND1_PIN: 54, RNGFND1_STOP_PIN: -1 })).toEqual([]);
  });

  it("wants the minimum below the maximum, in 4.6's cm and 4.7's metres", () => {
    expect(ids({ RNGFND1_TYPE: 10, RNGFND1_MIN_CM: 700, RNGFND1_MAX_CM: 700 })).toEqual(["limits"]);
    expect(ids({ RNGFND1_TYPE: 10, RNGFND1_MIN: 0.2, RNGFND1_MAX: 7 })).toEqual([]);
  });

  it("judges only sensors that are on, the tenth one too", () => {
    expect(rangefinderCheck(ps({ RNGFND1_TYPE: 0, RNGFND1_PIN: -1 }))).toBeUndefined();
    const p = ps({ RNGFND1_TYPE: 0, RNGFNDA_TYPE: 1, RNGFNDA_PIN: -1 });
    expect(rangeInstances(p)).toEqual([1, 10]);
    expect(rangefinderCheck(p)).toBe(false);
  });
});

describe("plane landing", () => {
  const p = { RNGFND1_TYPE: 8, RNGFND1_ORIENT: 25, RNGFND_LANDING: 1, RNGFND_LND_ORNT: 25 };
  it("says when the sensor is not used, or points another way", () => {
    expect(planeLanding(ps(p))).toBe("on");
    expect(planeLanding(ps({ ...p, RNGFND_LANDING: 0 }))).toBe("off");
    // 4.7: a bitmask. Assistance (4) and climb (8) don't land with it.
    for (const v of [4, 8, 12]) expect(planeLanding(ps({ ...p, MAV_SYSID: 1, RNGFND_LANDING: v }))).toBe("off");
    for (const v of [1, 2, 6]) expect(planeLanding(ps({ ...p, MAV_SYSID: 1, RNGFND_LANDING: v }))).toBe("on");
    expect(planeLanding(ps({ ...p, RNGFND1_ORIENT: 0 }))).toBe("orient");
    expect(planeLanding(ps({ ...p, RNGFND2_TYPE: 7, RNGFND2_ORIENT: 25, RNGFND1_ORIENT: 0 }))).toBe("on");
  });
  it("has nothing to say without a sensor, or on a copter", () => {
    expect(planeLanding(ps({ ...p, RNGFND1_TYPE: 0 }))).toBeNull();
    expect(planeLanding(ps({ RNGFND1_TYPE: 8 }))).toBeNull();
  });
});
