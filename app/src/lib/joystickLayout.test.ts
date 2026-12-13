import { describe, expect, it } from "vitest";
import { channelButtonUses, channelOfAxis, detectDrawing, gimbalUse, inputOn, normalizeAxis, partsFor, setAxisTarget, shapeValue } from "./joystickLayout";
import type { ChannelMap, Profile } from "./joystick";

const inp = (id: string, label = "") => ({ id, label });

// Xbox pad as Windows' XInput reader reports it.
const xAxes = [inp("a65536", "LeftStickX"), inp("a65537", "LeftStickY"), inp("a65538", "RightStickX"), inp("a65541", "RightStickY")];
const xButtons = [
  inp("b0", "West"),
  inp("b1", "South"),
  inp("b2", "East"),
  inp("b3", "North"),
  inp("b4", "LeftTrigger"),
  inp("b5", "RightTrigger"),
  inp("b8", "Select"),
  inp("b9", "Start"),
  inp("b10", "LeftThumb"),
  inp("b11", "RightThumb"),
  inp("b65539", "LeftTrigger2"),
  inp("b65540", "RightTrigger2"),
  inp("b4294967292", "DPadUp"),
  inp("b4294967293", "DPadRight"),
  inp("b4294967294", "DPadDown"),
  inp("b4294967295", "DPadLeft"),
];

describe("detectDrawing", () => {
  it("knows gamepads by name or by their face buttons", () => {
    expect(detectDrawing("Xbox 360 Controller for Windows", xAxes, xButtons)).toBe("gamepad");
    expect(detectDrawing("DualSense Wireless Controller", [inp("a0", "LeftStickX")], [inp("b0", "South")])).toBe("gamepad");
    expect(detectDrawing("Some Pad", xAxes, xButtons)).toBe("gamepad");
  });
  it("knows RC transmitters and flight sticks by name", () => {
    expect(detectDrawing("RadioMaster TX16S Joystick", [], [])).toBe("transmitter");
    expect(detectDrawing("EdgeTX Radio", [], [])).toBe("transmitter");
    expect(detectDrawing("Logitech Extreme 3D Pro", [], [])).toBe("flightstick");
    expect(detectDrawing("Thrustmaster T.16000M", [], [])).toBe("flightstick");
  });
  it("doesn't draw a pad whose inputs have no gamepad names (Windows raw HID)", () => {
    expect(detectDrawing("DualSense Wireless Controller", [inp("a0", "X"), inp("a1", "Y")], [inp("b0"), inp("b1")])).toBe("plain");
  });
  it("doesn't take a generic controller name for a gamepad", () => {
    expect(detectDrawing("USB Controller", [inp("a0", "X")], [inp("b0")])).toBe("plain");
    expect(detectDrawing("Flight Stick Controller", [inp("a0", "X")], [inp("b0")])).toBe("flightstick");
  });
  it("gives anything else the plain layout, never a made-up picture", () => {
    expect(detectDrawing("USB Joystick", [inp("a0", "X"), inp("a1", "Y")], [inp("b0")])).toBe("plain");
    expect(detectDrawing("", [], [])).toBe("plain");
  });
});

describe("partsFor", () => {
  it("puts an Xbox pad's inputs on the gamepad drawing", () => {
    const m = partsFor("gamepad", xAxes, xButtons);
    expect(m.parts).toMatchObject({ a: "b1", x: "b0", lb: "b4", lt: "b65539", lsX: "a65536", rsY: "a65541", du: "b4294967292", back: "b8" });
    expect(m.extra).toEqual([]);
  });
  it("uses a hat axis for the d-pad, up and right positive", () => {
    const m = partsFor("gamepad", [inp("a6", "DPadX"), inp("a7", "DPadY")], [inp("b1", "South")]);
    expect(m.parts).toMatchObject({ du: "a7+", dd: "a7-", dr: "a6+", dl: "a6-" });
  });
  it("lists what the drawing has no place for", () => {
    const m = partsFor("gamepad", xAxes, [...xButtons, inp("b20", "C")]);
    expect(m.extra).toEqual(["b20"]);
  });
  it("finds a flight stick's grip, twist, throttle, hat and buttons", () => {
    const axes = [inp("a0", "X"), inp("a1", "Y"), inp("a2", "Rz"), inp("a3", "Slider"), inp("a4", "HatX"), inp("a5", "HatY")];
    const buttons = Array.from({ length: 12 }, (_, i) => inp(`b${i}`));
    const m = partsFor("flightstick", axes, buttons);
    expect(m.parts).toMatchObject({ fx: "a0", fy: "a1", twist: "a2", throttle: "a3", hu: "a5+", hl: "a4-", trigger: "b0", b2: "b1", b6: "b5" });
    expect(m.base).toEqual(["b6", "b7", "b8", "b9", "b10", "b11"]);
    expect(m.extra).toEqual([]);
  });
  it("takes a transmitter's axes in AETR order and its switches as buttons", () => {
    const axes = Array.from({ length: 9 }, (_, i) => inp(`a${i}`));
    const buttons = Array.from({ length: 10 }, (_, i) => inp(`b${i}`));
    const m = partsFor("transmitter", axes, buttons);
    expect(m.parts).toMatchObject({ rsX: "a0", rsY: "a1", lsY: "a2", lsX: "a3", k1: "a4", sl2: "a7", sw1: "b0", sw8: "b7" });
    expect(m.extra).toEqual(["a8", "b8", "b9"]);
  });
  it("leaves every input to the plain layout", () => {
    expect(partsFor("plain", [inp("a0")], [inp("b0")]).extra).toEqual(["a0", "b0"]);
  });
});

const ch = (source: ChannelMap["source"]): ChannelMap => ({ source, reverse: false, expo: 0.2, deadzone: 0.05, min: 1000, max: 2000, vehicle_range: true });
const profile = (): Profile => ({
  name: "",
  output: "auto",
  rate_hz: 25,
  channels: [ch({ type: "axis", input: "a0" }), ch({ type: "axis", input: "a1" }), ch({ type: "none" }), ch({ type: "buttons", up: "b1", down: "a5-", latch: false })],
  cal: {},
  buttons: [],
  elevons: false,
  focus: "neutral",
  loss_mode: "",
  axes: ["a0", "a1"],
  button_ids: ["b1"],
  gimbal: { pitch: "a3", yaw: null, reverse_pitch: false, reverse_yaw: false, rate: 60, deadzone: 0.08 },
});

describe("what an input does", () => {
  it("finds an axis' channel, gimbal use and button channel uses", () => {
    const p = profile();
    expect(channelOfAxis(p, "a1")).toBe(1);
    expect(channelOfAxis(p, "a9")).toBe(-1);
    expect(gimbalUse(p, "a3")).toBe("pitch");
    expect(channelButtonUses(p, "b1")).toEqual([{ ch: 3, dir: "up" }]);
    expect(channelButtonUses(p, "a5-")).toEqual([{ ch: 3, dir: "down" }]);
  });
  it("moves an axis to another channel and lets go of the old one", () => {
    const p = setAxisTarget(profile(), "a0", 2);
    expect(p.channels[0].source).toEqual({ type: "none" });
    expect(p.channels[2].source).toEqual({ type: "axis", input: "a0" });
    expect(p.channels[2].expo).toBe(0.2);
  });
  it("moves an axis between a channel and the gimbal", () => {
    let p = setAxisTarget(profile(), "a1", "yaw");
    expect(p.channels[1].source).toEqual({ type: "none" });
    expect(p.gimbal?.yaw).toBe("a1");
    p = setAxisTarget(p, "a3", 0);
    expect(p.gimbal?.pitch).toBeNull();
    expect(p.channels[0].source).toEqual({ type: "axis", input: "a3" });
    p = setAxisTarget(p, "a3", null);
    expect(channelOfAxis(p, "a3")).toBe(-1);
  });
});

describe("inputOn and shapeValue", () => {
  it("reads buttons and axis directions", () => {
    expect(inputOn("b1", { b1: 1 })).toBe(true);
    expect(inputOn("a5+", { a5: 1 })).toBe(true);
    expect(inputOn("a5-", { a5: 1 })).toBe(false);
    expect(inputOn("a5-", { a5: -0.9 })).toBe(true);
  });
  it("normalizes with the axis calibration like the core", () => {
    expect(normalizeAxis(0.5)).toBe(0.5);
    expect(normalizeAxis(0.1, { min: -0.8, center: 0.1, max: 0.6 })).toBe(0);
    expect(normalizeAxis(0.6, { min: -0.8, center: 0.1, max: 0.6 })).toBeCloseTo(1);
    expect(normalizeAxis(-0.35, { min: -0.8, center: 0.1, max: 0.6 })).toBeCloseTo(-0.5);
  });
  it("matches the core's deadzone, expo and reverse", () => {
    expect(shapeValue(0.04, 0, 0.05, false)).toBe(0);
    expect(shapeValue(1, 0.5, 0.05, false)).toBeCloseTo(1);
    expect(shapeValue(0.5, 1, 0, false)).toBeCloseTo(0.125);
    expect(shapeValue(0.5, 0, 0, true)).toBeCloseTo(-0.5);
  });
});
