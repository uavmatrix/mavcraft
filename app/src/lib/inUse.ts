// What an output or an RC channel already does, so that giving it to a gimbal
// or a parachute never takes it from a motor or a stick without a word.
import type { VehicleClass } from "./core";
import { modeParams } from "./modeChannel";
import { auxName, isFlightCritical, servoFunctionName } from "./outputs";

type Params = Record<string, { value: number } | undefined>;

/** A flight control on an RC channel: one of the sticks or the flight mode switch. */
export type StickRole = "roll" | "pitch" | "throttle" | "yaw" | "mode";

export interface InUse {
  /** Name of the function it has now. */
  what?: string;
  /** The vehicle flies with it: a motor, a control surface. */
  critical?: boolean;
  /** It is a flight control, so a switch can't share it. */
  role?: StickRole;
}

/** What output `n` drives now; null when it is free or already does `own`. */
export function outputInUse(p: Params, n: number, own: number): InUse | null {
  const fn = p[`SERVO${n}_FUNCTION`]?.value;
  if (!fn || fn === own) return null;
  return { what: servoFunctionName(fn) ?? undefined, critical: isFlightCritical(fn) };
}

/** The flight controls by RC channel, as the vehicle maps them. */
export function stickChannels(p: Params, cls: VehicleClass | null | undefined): Record<number, StickRole> {
  const out: Record<number, StickRole> = {};
  for (const role of ["roll", "pitch", "throttle", "yaw"] as const) {
    const ch = p[`RCMAP_${role.toUpperCase()}`]?.value;
    if (ch) out[ch] ??= role;
  }
  const mode = p[modeParams(cls).chParam]?.value;
  if (mode) out[mode] ??= "mode";
  return out;
}

/** What RC channel `n` does now; null when it is free or already does `own`. */
export function channelInUse(p: Params, cls: VehicleClass | null | undefined, n: number, own: number): InUse | null {
  const role = stickChannels(p, cls)[n];
  if (role) return { role };
  const fn = p[`RC${n}_OPTION`]?.value;
  return !fn || fn === own ? null : { what: auxName(fn) };
}
