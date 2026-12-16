import { describe, expect, it } from "vitest";
import type { Telemetry } from "./core";
import { FIELDS } from "./fields";
import { STATUS_FIELDS, buildRows, ekfFlagNames, filterRows, knownMav, namedValueKey, namedValueName, rawValues, shapeOf, type Snapshot } from "./status";

const tel = (p: Partial<Telemetry> = {}) =>
  ({
    class: "copter",
    has_battery2: false,
    has_aoa: false,
    rc_count: 8,
    rc: [1500, 1500, 1100, 1500, 1000, 1000, 1000, 1000, 0, 0],
    servo: [1100, 1100, 1100, 1100, 0, 0],
    airspeed: 0,
    ...p,
  }) as Telemetry;

const snap = (p: Partial<Telemetry> = {}): Snapshot => ({
  t: tel(p),
  msgs: [
    { name: "BATTERY_STATUS", fields: [["voltages[0]", 4100], ["voltages[1]", 65535], ["temperature", 2512]] },
    { name: "FOO_BAR", fields: [["baz", 3]] },
  ],
});
const rows = (s: Snapshot) => buildRows(s, (k) => k, (g) => g, [...FIELDS, ...STATUS_FIELDS]);

describe("status rows", () => {
  it("groups telemetry, known raw fields and other MAVLink", () => {
    const r = rows(snap());
    const of = (k: string) => r.find((x) => x.key === k)?.group;
    expect(of("txt:mode")).toBe("flight");
    expect(of("roll")).toBe("attitude");
    expect(of("rc_in8")).toBe("rcin");
    expect(of("rc_in9")).toBeUndefined();
    expect(of("servo4")).toBe("rcout");
    expect(of("servo5")).toBeUndefined();
    expect(of("mav:BATTERY_STATUS.voltages[0]")).toBe("battery");
    expect(of("mav:FOO_BAR.baz")).toBe("mavlink");
    // Copters without an airspeed sensor don't list airspeed; battery 2 only when present.
    expect(of("airspeed")).toBeUndefined();
    expect(of("battery2_voltage")).toBeUndefined();
    expect(rows(snap({ has_battery2: true })).some((x) => x.key === "battery2_voltage")).toBe(true);
    // Groups stay together, in order.
    const groups = r.map((x) => x.group).filter((g, i, a) => a.indexOf(g) === i);
    expect(groups[0]).toBe("flight");
    expect(groups.at(-1)).toBe("mavlink");
  });
  it("lists only telemetry-free raw rows without a vehicle", () => {
    expect(rows({ t: null, msgs: [] })).toEqual([]);
  });
  it("searches every term, by name, source and group", () => {
    const r = rows(snap());
    expect(filterRows(r, "battery voltages", false, new Set()).map((x) => x.key)).toEqual(["mav:BATTERY_STATUS.voltages[0]", "mav:BATTERY_STATUS.voltages[1]"]);
    expect(filterRows(r, "FOO", false, new Set()).length).toBe(1);
    expect(filterRows(r, "", true, new Set(["roll"])).map((x) => x.key)).toEqual(["roll"]);
  });
  it("changes shape only when rows come or go", () => {
    const a = snap();
    const b = snap();
    b.msgs[0].fields[0][1] = 3900;
    expect(shapeOf(a)).toBe(shapeOf(b));
    expect(shapeOf(a)).not.toBe(shapeOf(snap({ has_battery2: true })));
    expect(rawValues(a).get("BATTERY_STATUS.temperature")).toBe(2512);
  });
});

describe("known MAVLink fields", () => {
  it("battery cells per battery, unused cells and temperature", () => {
    const c = knownMav("BATTERY_STATUS#3.voltages_ext[1]")!;
    expect(c.label).toEqual(["status.f.cell", { n: 3, c: 12 }]);
    expect(c.scale).toBe(0.001);
    expect(c.invalid).toContain(0);
    expect(knownMav("BATTERY_STATUS.voltages[0]")!.invalid).toContain(65535);
    expect(knownMav("BATTERY_STATUS.temperature")!.dim).toBe("temp");
  });
  it("ESC numbers continue across messages", () => {
    expect(knownMav("ESC_TELEMETRY_5_TO_8.rpm[2]")!.label).toEqual(["status.f.escRpm", { n: 7 }]);
    expect(knownMav("ESC_TELEMETRY_1_TO_4.nope[0]")).toBeUndefined();
  });
  it("IMU axes in their message units", () => {
    expect(knownMav("SCALED_IMU2.ygyro")).toMatchObject({ group: "imu", unit: "mrad/s", label: ["status.f.imuGyro", { n: 2, axis: "Y" }] });
    expect(knownMav("HIGHRES_IMU.xacc")!.unit).toBe("m/s²");
    expect(knownMav("HIGHRES_IMU.temperature")!.scale).toBeUndefined();
    expect(knownMav("SCALED_IMU.temperature")!.scale).toBe(0.01);
  });
  it("EKF flag names", () => {
    expect(ekfFlagNames(0b101)).toEqual(["attitude", "velVert"]);
    expect(ekfFlagNames(0)).toEqual([]);
  });
});

describe("script values (NAMED_VALUE_FLOAT/INT)", () => {
  it("names each one by its name, in the Script values group", () => {
    expect(knownMav("NAMED_VALUE_FLOAT#batt_temp.value")).toMatchObject({ group: "script", label: ["status.f.named", { name: "batt_temp" }] });
    expect(knownMav("NAMED_VALUE_INT#count.value")?.group).toBe("script");
    // A name with a dot in it.
    expect(knownMav("NAMED_VALUE_FLOAT#rpm.main.value")?.label?.[1]).toEqual({ name: "rpm.main" });
    expect(knownMav("NAMED_VALUE_FLOAT#x.time_boot_ms")).toBeUndefined();
    expect(knownMav("NAMED_VALUE_FLOAT.value")).toBeUndefined();
  });

  it("round-trips a name through its key", () => {
    expect(namedValueKey("a.b")).toBe("mav:NAMED_VALUE_FLOAT#a.b.value");
    expect(namedValueKey("n", true)).toBe("mav:NAMED_VALUE_INT#n.value");
    expect(namedValueName("NAMED_VALUE_INT#n")).toBe("n");
    expect(namedValueName("BATTERY_STATUS#2")).toBeUndefined();
  });
});
