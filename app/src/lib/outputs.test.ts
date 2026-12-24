import { describe, expect, it } from "vitest";
import { auxAllowed, auxName, auxOptions, acceptsSetServo, isFlightCritical, outputsFor, parsePwm, servoFunctionName, servoLimits, togglePwm, visibleRelays, visibleServos } from "./outputs";

describe("servo outputs", () => {
  it("knows which functions move the vehicle", () => {
    for (const f of [4, 19, 21, 33, 40, 70, 82, 85, 160, 179]) expect(isFlightCritical(f)).toBe(true);
    for (const f of [0, 1, 6, 10, 22, 28, 51, 94, 181]) expect(isFlightCritical(f)).toBe(false);
  });

  it("mirrors which outputs ArduPilot lets DO_SET_SERVO drive", () => {
    expect(acceptsSetServo(0)).toBe(true);
    expect(acceptsSetServo(28)).toBe(true);
    expect(acceptsSetServo(55)).toBe(true);
    expect(acceptsSetServo(33)).toBe(false);
    expect(acceptsSetServo(10)).toBe(false);
  });

  it("names functions from the ArduPilot metadata", () => {
    expect(servoFunctionName(33)).toBe("Motor1");
    expect(servoFunctionName(28)).toBe("Gripper");
    expect(servoFunctionName(9999)).toBe("#9999");
    expect(servoFunctionName(undefined)).toBeNull();
  });

  it("toggles to the far end", () => {
    expect(togglePwm(1100, 1100, 1900)).toBe(1900);
    expect(togglePwm(1880, 1100, 1900)).toBe(1100);
    expect(togglePwm(undefined, 1100, 1900)).toBe(1900);
    expect(togglePwm(0, 1100, 1900)).toBe(1900);
  });

  it("parses typed PWM values", () => {
    expect(parsePwm("1500")).toBe(1500);
    expect(parsePwm(" 1100 ")).toBe(1100);
    expect(parsePwm("15a")).toBeNull();
    expect(parsePwm("3000")).toBeNull();
    expect(parsePwm("")).toBeNull();
  });

  it("keeps settings per vehicle with Mission Planner defaults", () => {
    const settings = { outputs: { 2: { servo: { 9: { name: "Drop", low: 1000, high: 2000 } }, relay: {}, aux: [] } } };
    expect(servoLimits(outputsFor(settings, 2), 9)).toEqual({ low: 1000, high: 2000, mid: 1500 });
    expect(servoLimits(outputsFor(settings, 1), 9)).toEqual({ low: 1100, high: 1900, mid: 1500 });
  });

  it("lists 5-16 until functions are known, then hides motors", () => {
    expect(visibleServos(() => undefined, false)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const fn = (ch: number) => (ch <= 4 ? 32 + ch : 0);
    expect(visibleServos(fn, false)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(visibleServos(fn, true)).toHaveLength(16);
  });

  it("lists the relays the vehicle has", () => {
    expect(visibleRelays(0b101, () => undefined)).toEqual([0, 2]);
    expect(visibleRelays(0, (n) => n === 2)).toEqual([1]);
    expect(visibleRelays(0, () => undefined)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("offers the aux functions the vehicle has", () => {
    const copter = auxOptions("ardupilot", "copter");
    expect(copter[0]).toEqual({ v: 0, name: "Do Nothing" });
    expect(copter.some((o) => o.name === "FLIP Mode")).toBe(true);
    expect(auxOptions("ardupilot", "plane").some((o) => o.name === "FLIP Mode")).toBe(false);
    expect(auxOptions("ardupilot", "boat").some((o) => o.v === 4)).toBe(true);
    expect(auxName(9)).toBe("Camera Trigger");
  });

  it("offers no aux function on an unknown vehicle or PX4", () => {
    for (const [fw, cls] of [
      [null, null],
      ["ardupilot", null],
      ["ardupilot", "other"],
      ["px4", "copter"],
      ["generic", "copter"],
    ] as const) {
      expect(auxOptions(fw, cls)).toEqual([{ v: 0, name: "Do Nothing" }]);
      expect(auxAllowed(fw, cls, 4)).toBe(false);
    }
  });

  it("starts with seven empty aux rows", () => {
    expect(outputsFor({ outputs: {} }, 1).aux).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});

it("shows a relay as switched only when the vehicle took the command", () => {
  const drawer = Object.values(import.meta.glob<string>("../components/OutputsDrawer.tsx", { query: "?raw", import: "default", eager: true }))[0];
  const row = drawer.slice(drawer.indexOf("function RelayRow"));
  expect(row).toMatch(/const ok = await run\(core\.setRelay\(instance, v\)\);\s*if \(ok !== undefined\) setSent\(v\);/);
});
