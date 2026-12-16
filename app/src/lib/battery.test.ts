import { describe, expect, it } from "vitest";
import type { BatteryView } from "./core";
import { FlightTracker, batteryTone, cellFill, cellRange, cellTone, endFlight, fmtTimeLeft, logRows, meaningful, notePack, packName, spreadTone, tempTone } from "./battery";

const bat = (p: Partial<BatteryView> = {}): BatteryView => ({
  id: 0,
  compid: 1,
  function: "all",
  chemistry: "lipo",
  cells: [4.01, 4.02, 3.98, 4.0],
  cell_min: 3.98,
  cell_max: 4.02,
  cell_spread: 0.04,
  voltage: 16.01,
  current: 12,
  used_mah: 800,
  used_wh: 12,
  remaining: 80,
  time_left: 900,
  time_left_source: "vehicle",
  temperature: 31,
  charge_state: "ok",
  mode: null,
  faults: [],
  capacity_mah: 5200,
  age: 0.4,
  info: null,
  ...p,
});

const info = (p: Partial<NonNullable<BatteryView["info"]>> = {}): NonNullable<BatteryView["info"]> => ({
  source: "battery_info",
  name: "Tattu_Plus 5200",
  serial: "SN1",
  manufacture_date: null,
  cycles: 40,
  health: 92,
  design_capacity_mah: 5200,
  full_capacity_mah: 4900,
  cells_in_series: 4,
  weight_g: null,
  cell_min_v: null,
  cell_max_v: null,
  nominal_v: null,
  ...p,
});

describe("battery panel helpers", () => {
  it("rates the cell spread", () => {
    expect(spreadTone(null)).toBe("dim");
    expect(spreadTone(0.03)).toBe("ok");
    expect(spreadTone(0.12)).toBe("warn");
    expect(spreadTone(0.25)).toBe("bad");
  });
  it("marks low cells and the weak one in an uneven pack", () => {
    const b = bat({ cells: [3.9, 3.75, 3.9], cell_min: 3.75, cell_max: 3.9, cell_spread: 0.15 });
    expect(cellTone(3.9, b)).toBe("ok");
    expect(cellTone(3.75, b)).toBe("warn");
    expect(cellTone(3.45, b)).toBe("warn");
    expect(cellTone(3.25, b)).toBe("bad");
    // The pack's own floor wins over the LiPo default.
    expect(cellTone(3.05, bat({ info: info({ cell_min_v: 3.0 }) }))).toBe("warn");
    expect(cellTone(3.05, bat({ chemistry: "lion" }))).toBe("warn");
  });
  it("fills cell bars between empty and full", () => {
    expect(cellRange(bat())).toEqual([3.3, 4.2]);
    expect(cellRange(bat({ chemistry: "life" }))).toEqual([2.8, 3.65]);
    expect(cellFill(3.75, [3.3, 4.2])).toBeCloseTo(0.5);
    expect(cellFill(5, [3.3, 4.2])).toBe(1);
    expect(cellFill(2, [3.3, 4.2])).toBe(0);
  });
  it("rates temperature and the battery as a whole", () => {
    expect(tempTone(null)).toBe("dim");
    expect(tempTone(30)).toBe("ok");
    expect(tempTone(55)).toBe("warn");
    expect(tempTone(-2)).toBe("warn");
    expect(tempTone(65)).toBe("bad");
    expect(batteryTone(bat())).toBe("ok");
    expect(batteryTone(bat({ charge_state: "low" }))).toBe("warn");
    expect(batteryTone(bat({ faults: ["cell_fail"] }))).toBe("bad");
    expect(batteryTone(bat({ cell_spread: 0.3 }))).toBe("bad");
    // Charge state unknown: the charge left and the cells still count.
    expect(batteryTone(bat({ charge_state: "unknown", remaining: 5 }))).toBe("bad");
    expect(batteryTone(bat({ charge_state: "unknown", cells: [3.2, 3.2], cell_min: 3.2, cell_max: 3.2, cell_spread: 0 }))).toBe("bad");
  });
  it("formats time left", () => {
    expect(fmtTimeLeft(null)).toBe("—");
    expect(fmtTimeLeft(65)).toBe("1:05");
    expect(fmtTimeLeft(3725)).toBe("1:02:05");
  });
  it("names a pack from its info", () => {
    expect(packName(bat())).toBeNull();
    expect(packName(bat({ info: info() }))).toBe("Tattu Plus 5200");
  });
});

describe("battery logbook", () => {
  it("keeps only packs with a serial number", () => {
    expect(notePack(undefined, bat(), false, 1)).toBeNull();
    expect(notePack(undefined, bat({ info: info({ serial: null }) }), false, 1)).toBeNull();
  });
  it("notes cycles on the ground and the worsts in flight, then counts the flight", () => {
    let e = notePack(undefined, bat({ info: info(), cell_spread: 0.3 }), false, 1000)!;
    expect(e).toMatchObject({ serial: "SN1", name: "Tattu Plus 5200", cycles: 40, health: 92, flights: 0, worstSpread: null, firstSeen: 1000 });
    e = notePack(e, bat({ info: info(), cell_spread: 0.05, cell_min: 3.7, temperature: 41, used_mah: 900 }), true, 2000)!;
    e = notePack(e, bat({ info: info(), cell_spread: 0.12, cell_min: 3.8, temperature: 38, used_mah: 1500 }), true, 3000)!;
    expect(e).toMatchObject({ worstSpread: 0.12, lowestCell: 3.7, maxTemp: 41, lastUsedMah: 1500, lastSeen: 3000 });
    e = endFlight(e, 4000);
    expect(e).toMatchObject({ flights: 1, lastFlown: 4000, firstSeen: 1000 });
    // A later charge cycle shows up.
    e = notePack(e, bat({ info: info({ cycles: 41 }) }), false, 5000)!;
    expect(e.cycles).toBe(41);
    expect(e.worstSpread).toBe(0.12);
  });
  it("saves only real changes, or once a minute", () => {
    const a = notePack(undefined, bat({ info: info() }), false, 0)!;
    expect(meaningful(a, { ...a, lastSeen: 1000 })).toBe(false);
    expect(meaningful(a, { ...a, lastSeen: 61_000 })).toBe(true);
    expect(meaningful(a, { ...a, cycles: 41, lastSeen: 1000 })).toBe(true);
  });
  it("lists the most recently seen pack first", () => {
    const a = notePack(undefined, bat({ info: info({ serial: "A" }) }), false, 1)!;
    const b = notePack(undefined, bat({ info: info({ serial: "B" }) }), false, 2)!;
    expect(logRows({ A: a, B: b }).map((r) => r.serial)).toEqual(["B", "A"]);
  });
});

describe("flight tracking for the logbook", () => {
  it("counts a disarm of the same vehicle", () => {
    const f = new FlightTracker();
    expect(f.step({ sysid: 1, armed: false }, ["A"])).toEqual([]);
    expect(f.step({ sysid: 1, armed: true }, ["A"])).toEqual([]);
    expect(f.step({ sysid: 1, armed: false }, ["A"])).toEqual(["A"]);
    expect(f.step({ sysid: 1, armed: false }, ["A"])).toEqual([]);
  });
  it("does not count switching to a disarmed vehicle, a lost link or a replay", () => {
    const f = new FlightTracker();
    f.step({ sysid: 1, armed: true }, ["A"]);
    expect(f.step({ sysid: 2, armed: false }, ["B"])).toEqual([]);
    expect(f.step({ sysid: 1, armed: true }, ["A"])).toEqual([]);
    expect(f.step(null, [])).toEqual([]);
    expect(f.step({ sysid: 1, armed: false }, ["A"])).toEqual([]);
  });
  it("counts a flight of a vehicle that was already armed when it was picked", () => {
    const f = new FlightTracker();
    f.step({ sysid: 3, armed: true }, ["C"]);
    expect(f.step({ sysid: 3, armed: false }, ["C"])).toEqual(["C"]);
  });
});
