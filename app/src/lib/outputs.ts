// Servo outputs and relays driven by hand from the Fly view, like Mission
// Planner's Servo/Relay tab. Pure helpers here; the drawer is OutputsDrawer.
import { AUX_FUNCTIONS, SERVO_FUNCTIONS } from "./apFunctions";
import type { Firmware, VehicleClass } from "./core";
import type { Settings } from "./store";

export const SERVO_COUNT = 16;
export const RELAY_COUNT = 16;
export const DEFAULT_LOW = 1100;
export const DEFAULT_HIGH = 1900;
export const PWM_MIN = 800;
export const PWM_MAX = 2200;

/** What the user set up for one vehicle: names and PWM limits per output, names per relay. */
export interface OutputsCfg {
  servo: Record<string, { name?: string; low?: number; high?: number }>;
  relay: Record<string, { name?: string }>;
  /** Aux function rows: the RCn_OPTION value each row runs. */
  aux: number[];
}

/** Mission Planner shows seven aux function rows. */
export const AUX_ROWS_DEFAULT = 7;
export const AUX_ROWS_MAX = 16;

export const emptyOutputs = (): OutputsCfg => ({ servo: {}, relay: {}, aux: [] });

/** Settings for vehicle `sysid`, filled in where nothing was saved. */
export function outputsFor(settings: Pick<Settings, "outputs">, sysid: number): OutputsCfg {
  const c = settings.outputs?.[sysid];
  return { servo: c?.servo ?? {}, relay: c?.relay ?? {}, aux: c?.aux ?? Array(AUX_ROWS_DEFAULT).fill(0) };
}

export function servoLimits(cfg: OutputsCfg, ch: number): { low: number; high: number; mid: number } {
  const low = cfg.servo[ch]?.low ?? DEFAULT_LOW;
  const high = cfg.servo[ch]?.high ?? DEFAULT_HIGH;
  return { low, high, mid: Math.round((low + high) / 2) };
}

/** A PWM value typed by the user, or null when it is not a usable one. */
export function parsePwm(text: string): number | null {
  if (!/^\s*\d+\s*$/.test(text)) return null;
  const v = Number(text);
  return v >= PWM_MIN && v <= PWM_MAX ? v : null;
}

/** Toggle goes to whichever end the output is further from right now. */
export function togglePwm(current: number | undefined, low: number, high: number): number {
  if (!current) return high;
  return Math.abs(current - high) < Math.abs(current - low) ? low : high;
}

/** ArduPilot drives outputs with these functions itself: motors, control
 *  surfaces, throttle. Setting one by hand can move the vehicle. */
export function isFlightCritical(fn: number): boolean {
  return (
    (fn >= 2 && fn <= 4) || // flaps, aileron
    fn === 16 || fn === 17 || // differential spoilers 1
    fn === 19 || fn === 21 || // elevator, rudder
    (fn >= 24 && fn <= 26) || // flaperons, ground steering
    (fn >= 31 && fn <= 41) || // heli RSC and tail, motors 1-8, tilt front
    (fn >= 45 && fn <= 47) || // tilt rear
    fn === 67 || fn === 69 || fn === 70 || // ignition, starter, throttle
    (fn >= 73 && fn <= 87) || // throttle L/R, tilt, elevons, V-tail, boost, motors 9-12, spoilers 2
    fn === 89 || fn === 110 || // main sail, airbrakes
    (fn >= 124 && fn <= 128) || // rate outputs, wing sail elevator
    fn === 137 || // sail mast
    (fn >= 160 && fn <= 179) // motors 13-32
  );
}

/** ArduPilot only takes MAV_CMD_DO_SET_SERVO on outputs nothing else drives
 *  (AP_ServoRelayEvents::do_set_servo); others are "already in use". */
export function acceptsSetServo(fn: number): boolean {
  return fn === 0 || fn === 1 || fn === 22 || fn === 23 || fn === 28 || (fn >= 51 && fn <= 66) || (fn >= 140 && fn <= 155);
}

export function servoFunctionName(fn: number | undefined): string | null {
  if (fn === undefined) return null;
  return SERVO_FUNCTIONS[fn] ?? `#${fn}`;
}

/** Outputs to list: every output when asked or the functions are unknown
 *  (5-16, as Mission Planner shows), else all but the flight-critical ones. */
export function visibleServos(functionOf: (ch: number) => number | undefined, showAll: boolean): number[] {
  const all = Array.from({ length: SERVO_COUNT }, (_, i) => i + 1);
  if (showAll) return all;
  const known = all.some((ch) => functionOf(ch) !== undefined);
  if (!known) return all.filter((ch) => ch >= 5);
  return all.filter((ch) => !isFlightCritical(functionOf(ch) ?? 0));
}

/** Relay instances (0-based) to list: those the vehicle reports, else those
 *  with a RELAYn_FUNCTION, else the first six. */
export function visibleRelays(present: number, hasParam: (n: number) => boolean | undefined): number[] {
  const all = Array.from({ length: RELAY_COUNT }, (_, i) => i);
  if (present) return all.filter((i) => present & (1 << i));
  const known = all.map((i) => hasParam(i + 1));
  if (known.some((k) => k !== undefined)) return all.filter((i) => known[i]);
  return all.slice(0, 6);
}

const AUX_VEHICLE: Record<VehicleClass, string | null> = { copter: "C", plane: "P", rover: "R", boat: "R", sub: "S", other: null };

/**
 * Whether aux function `fn` exists on this vehicle (mirrors the core's
 * aux_allowed, which refuses the rest). Unknown vehicles and PX4 have none.
 */
export function auxAllowed(fw: Firmware | null, cls: VehicleClass | null, fn: number): boolean {
  const letter = fw === "ardupilot" && cls ? AUX_VEHICLE[cls] : null;
  if (!letter) return false;
  const row = AUX_FUNCTIONS.find(([v]) => v === fn);
  return !!row && (row[2] === "*" || row[2].includes(letter));
}

/** Aux functions this kind of vehicle has, "Do Nothing" first, then by name.
 *  None while the vehicle type is unknown: the same number does different
 *  things on different vehicles, so nothing is offered on a guess. */
export function auxOptions(fw: Firmware | null, cls: VehicleClass | null): { v: number; name: string }[] {
  return AUX_FUNCTIONS.filter(([v]) => v === 0 || auxAllowed(fw, cls, v))
    .map(([v, name]) => ({ v, name }))
    .sort((a, b) => (a.v === 0 ? -1 : b.v === 0 ? 1 : a.name.localeCompare(b.name)));
}

export function auxName(fn: number): string {
  return AUX_FUNCTIONS.find(([v]) => v === fn)?.[1] ?? `#${fn}`;
}
