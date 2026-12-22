// What the 3D drone looks like: which kind of vehicle, where its motors are
// and which way they turn, and what is fitted. From the vehicle's parameters
// when they are known, else from its type alone. Pure (tested); the shapes
// are built in components/drone3d/build.ts.
import { frameLayout, type MotorPos } from "./calibration";
import type { Firmware, VehicleClass, Vtol } from "./core";
import { frameIcon } from "../components/vehicleIcon";
import { frameLayoutParams, frameSetup } from "./frameSetup";
import { rotorLayout } from "./px4";

export type DroneKind = "copter" | "plane" | "vtol" | "heli" | "rover" | "boat" | "sub";

export interface Rotor {
  /** Right and back from the middle, as part of the arm's length (nose is -z). */
  x: number;
  z: number;
  /** Turns clockwise from above; null when the layout isn't known. */
  cw: boolean | null;
  /** Its number in the motor test; null when the layout isn't known. */
  test: number | null;
  /** The output it is on. */
  out: number | null;
  /** Under another one on the same arm. */
  below: boolean;
}

export interface DroneModel {
  kind: DroneKind;
  rotors: Rotor[];
  /** Extras drawn on it. */
  gimbal: boolean;
  airspeed: boolean;
  rangefinder: boolean;
  parachute: boolean;
}

export interface DroneInfo {
  firmware?: Firmware | null;
  class: VehicleClass | null | undefined;
  mav_type?: number;
  vtol?: Vtol;
}

type Params = Record<string, { value: number } | undefined>;

const place = (m: MotorPos, seen: Map<string, number>): Rotor => {
  const a = (m.angle * Math.PI) / 180;
  const key = String(Math.round(m.angle));
  const n = seen.get(key) ?? 0;
  seen.set(key, n + 1);
  return { x: Math.sin(a), z: -Math.cos(a), cw: m.cw, test: m.test, out: m.out, below: n > 0 };
};

/** Rotors evenly round the frame, nothing known about each: a drone seen by its type only. */
function evenly(n: number): Rotor[] {
  // An arm on each side of the nose, except with three motors: two in front, one behind.
  const first = n === 3 ? 60 : 180 / n;
  return Array.from({ length: n }, (_, i) => {
    const a = ((first + (360 / n) * i) * Math.PI) / 180;
    return { x: Math.sin(a), z: -Math.cos(a), cw: null, test: null, out: null, below: false };
  });
}

const COUNT: Partial<Record<string, number>> = { quad: 4, tri: 3, hexa: 6, octo: 8 };

/** The model for a vehicle; null for kinds with nothing to draw (balloons, rockets, unknown ones). */
export function droneModel(v: DroneInfo, params: Params | null = null): DroneModel | null {
  const icon = frameIcon(v.class, v.mav_type, v.vtol);
  const on = (names: string[], off = 0) => !!params && names.some((n) => params[n] !== undefined && params[n]!.value !== off);
  const extras = {
    gimbal: on(["MNT1_TYPE"]) || on(["MNT_MODE_IN"], -1),
    airspeed: on(["ARSPD_TYPE"]),
    rangefinder: on(["RNGFND1_TYPE", "RNGFND2_TYPE"]),
    parachute: on(["CHUTE_ENABLED"]),
  };
  const known = (): Rotor[] | null => {
    if (!params) return null;
    const lp = v.firmware === "px4" ? null : frameLayoutParams(frameSetup(v.class, v.vtol), params);
    const layout = v.firmware === "px4" ? rotorLayout(params as Record<string, { value: number }>) : lp ? frameLayout(lp.fc, lp.ft) : null;
    if (!layout || layout.length < 3) return null;
    const seen = new Map<string, number>();
    return layout.map((m) => place(m, seen));
  };
  switch (icon) {
    case "quad":
    case "tri":
    case "hexa":
    case "octo":
      return { kind: "copter", rotors: known() ?? evenly(COUNT[icon]!), ...extras };
    case "vtol":
      return { kind: "vtol", rotors: known() ?? evenly(4), ...extras };
    case "plane":
    case "heli":
    case "rover":
    case "boat":
    case "sub":
      return { kind: icon, rotors: [], ...extras };
    default:
      return null;
  }
}

/** Which servo output (1-based) drives each motor, by its test number: ArduPilot SERVOn_FUNCTION, PX4 PWM_MAIN_FUNCn. */
export function motorChannels(rotors: Rotor[], params: Params, firmware: Firmware | null | undefined): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of rotors) {
    if (r.test === null || r.out === null) continue;
    const px4 = firmware === "px4";
    // Motor1-8 are functions 33-40, Motor9-12 are 82-85.
    const fn = px4 ? 100 + r.out : r.out <= 8 ? 32 + r.out : 73 + r.out;
    for (let n = 1; n <= 32; n++)
      if (params[`${px4 ? "PWM_MAIN_FUNC" : "SERVO"}${n}${px4 ? "" : "_FUNCTION"}`]?.value === fn) {
        out.set(r.test, n);
        break;
      }
  }
  return out;
}

/** How fast an output turns its motor, 0 to 1, from its pulse in µs. */
export const spinLevel = (pwm: number | undefined) => (!pwm || pwm < 1050 ? 0 : Math.min(1, (pwm - 1000) / 900));
