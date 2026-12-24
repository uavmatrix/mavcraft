// ArduPilot rangefinders: how each RNGFNDn_TYPE is wired, and what still has
// to be set before the driver can start. A rangefinder on the wrong port, or
// on a CAN port without its protocol, fails silently: it just never reads.
//
// Every rule is from ArduPilot's own code (4.6 and 4.7):
// AP_RangeFinder.cpp detect_instance() (which driver each type starts, the
// serial instance order, the I2C addresses), AP_SerialManager.h (protocol 9),
// AP_CAN.h (protocol numbers), AP_RangeFinder_PWM.cpp and _HC_SR04.cpp (pins).
import { canPorts } from "./dronecan";
import type { Firmware } from "./core";
import { isMavlink, portRows } from "./serialPorts";

type Params = Record<string, { value: number } | undefined>;

/** ArduPilot reads up to 10 rangefinders; the page lists the ones the firmware has. */
export const RANGEFINDER_MAX = 10;

export type RangeLink = "serial" | "i2c" | "can" | "dronecan" | "pwm" | "echo" | "analog" | "mavlink" | "msp" | "lua" | "sitl";

const SERIAL = new Set([8, 11, 12, 13, 17, 18, 19, 20, 23, 26, 27, 29, 31, 35, 37, 41, 42, 43, 45, 47]);
const I2C = new Set([2, 3, 7, 14, 15, 16, 21, 25, 28, 40, 46, 48]);
/** CAN types that need their own CAN_Dn_PROTOCOL (DroneCAN is 1). */
const CAN_PROTOCOL: Record<number, number> = { 24: 1, 33: 7, 34: 11, 38: 13, 39: 14, 44: 14 };

/** How a type is wired, or null for None and types this list doesn't know. */
export function rangeLink(type: number | undefined): RangeLink | null {
  if (!type) return null;
  if (SERIAL.has(type)) return "serial";
  if (I2C.has(type)) return "i2c";
  if (type === 24) return "dronecan";
  if (type in CAN_PROTOCOL) return "can";
  switch (type) {
    case 1:
      return "analog";
    case 5:
    case 22:
      return "pwm";
    case 30:
      return "echo";
    case 10:
      return "mavlink";
    case 32:
      return "msp";
    case 36:
      return "lua";
    case 100:
      return "sitl";
  }
  return null;
}

/** Types whose I2C driver ignores ADDR (LidarLite answers on one fixed address). */
const FIXED_ADDRESS = new Set([3, 15, 21]);
/** Types that never start with ADDR 0: the driver skips them or asks address 0. The sensor's factory address is offered. */
const NEEDS_ADDRESS: Record<number, number> = { 7: 0x66, 14: 0x30, 16: 0x29, 28: 0x29 };

/** Whether the type reads RNGFNDn_ADDR: an I2C address, or a DroneCAN sensor id. */
export function usesAddress(type: number | undefined): boolean {
  return type !== undefined && ((I2C.has(type) && !FIXED_ADDRESS.has(type)) || type === 24);
}

/** Drivers that open the port at their own baud, so SERIALn_BAUD is not used. */
export const FIXED_BAUD: Record<number, number> = { 11: 115200, 18: 115200, 26: 115200, 29: 115200, 31: 9600, 42: 115200, 47: 921600 };

/** Rangefinder numbers (1-based) the firmware has. */
export function rangeInstances(p: Params): number[] {
  const out: number[] = [];
  for (let n = 1; n <= RANGEFINDER_MAX; n++) if (p[`RNGFND${rangeSuffix(n)}_TYPE`]) out.push(n);
  return out;
}

/** ArduPilot names the tenth one RNGFNDA. */
export const rangeSuffix = (n: number) => (n === 10 ? "A" : String(n));

const typeOf = (p: Params, n: number) => p[`RNGFND${rangeSuffix(n)}_TYPE`]?.value ?? 0;

/** Ports set to protocol 9 (Rangefinder), lowest first: the order the drivers take them in. */
export const rangePorts = (p: Params) =>
  portRows(p)
    .filter((r) => r.protocol === 9)
    .map((r) => r.n);

/** The port serial rangefinder `n` reads: the first serial one takes the first rangefinder port, and so on. */
export function rangePort(p: Params, n: number): number | null {
  let k = 0;
  for (let i = 1; i < n; i++) if (rangeLink(typeOf(p, i)) === "serial") k++;
  return rangePorts(p)[k] ?? null;
}

/**
 * Unused ports that can become the port of a new rangefinder. Only ones after
 * the rangefinder ports already set, as an earlier one would move the
 * sensors on them along; never a port that speaks MAVLink or anything else.
 */
export function freeRangePorts(p: Params): number[] {
  const last = Math.max(-1, ...rangePorts(p));
  return portRows(p)
    .filter((r) => r.n > last && r.n > 0 && r.protocol <= 0 && !isMavlink(r.protocol))
    .map((r) => r.n);
}

/** Whether a CAN port that is on runs `protocol`, in either protocol slot of its driver. */
export function canRuns(p: Params, protocol: number): boolean {
  return canPorts(p).some((c) => c.driver > 0 && (c.protocol === protocol || p[`CAN_D${c.driver}_PROTOCOL2`]?.value === protocol));
}

export type RangeIssue =
  /** No serial port left with protocol 9 for this one. */
  | { id: "noPort" }
  /** No CAN port runs the protocol it needs. */
  | { id: "noCan"; protocol: number }
  /** The driver needs an I2C address and has none. */
  | { id: "noAddress"; use: number }
  /** The pin it is read on isn't set. */
  | { id: "noPin" }
  /** HC-SR04: the trigger pin isn't set. */
  | { id: "noTrigger" }
  /** The minimum range is not below the maximum. */
  | { id: "limits" };

/** What stops rangefinder `n` from reading. Empty when nothing is known to. */
export function rangeIssues(p: Params, n: number): RangeIssue[] {
  const type = typeOf(p, n);
  const link = rangeLink(type);
  const get = (s: string) => p[`RNGFND${rangeSuffix(n)}_${s}`]?.value;
  const out: RangeIssue[] = [];
  // Boards without SERIALn_PROTOCOL parameters in the list say nothing.
  if (link === "serial" && portRows(p).length > 0 && rangePort(p, n) === null) out.push({ id: "noPort" });
  if (link === "can" || link === "dronecan") {
    const protocol = CAN_PROTOCOL[type];
    if (!canRuns(p, protocol)) out.push({ id: "noCan", protocol });
  }
  if (type in NEEDS_ADDRESS && get("ADDR") === 0) out.push({ id: "noAddress", use: NEEDS_ADDRESS[type] });
  if ((link === "analog" || link === "pwm" || link === "echo") && get("PIN") === -1) out.push({ id: "noPin" });
  // The driver wants a trigger pin above 0.
  if (link === "echo" && (get("STOP_PIN") ?? 1) <= 0) out.push({ id: "noTrigger" });
  const min = get("MIN") ?? get("MIN_CM");
  const max = get("MAX") ?? get("MAX_CM");
  if (link && min !== undefined && max !== undefined && min >= max) out.push({ id: "limits" });
  return out;
}

/** Any rangefinder that is switched on and can't read: false; otherwise the parameters can't tell. */
export function rangefinderCheck(p: Params): false | undefined {
  return rangeInstances(p).some((n) => typeOf(p, n) > 0 && rangeIssues(p, n).length > 0) ? false : undefined;
}

// ----------------------------------------------------------- plane landing

/** RNGFND_LANDING bits from ArduPlane 4.7. "All" makes the others count for nothing. */
export const LANDING_BITS = [
  { bit: 0, key: "all" },
  { bit: 1, key: "land" },
  { bit: 2, key: "assist" },
  { bit: 3, key: "climb" },
] as const;

/** ArduPlane 4.7 made RNGFND_LANDING a bitmask (4.6: off or on). 4.7 is told by its renamed system id. */
export const landingIsMask = (p: Params) => p.MAV_SYSID !== undefined;

/**
 * Plane only: whether a rangefinder that is set up is used for landing.
 * `off`: RNGFND_LANDING is 0, or on 4.7 has neither the All nor the landing bit. `orient`: no rangefinder points the way
 * RNGFND_LND_ORNT says, so landing never sees one.
 */
export function planeLanding(p: Params): "off" | "orient" | "on" | null {
  const use = p.RNGFND_LANDING?.value;
  const on = rangeInstances(p).filter((n) => typeOf(p, n) > 0);
  if (use === undefined || on.length === 0) return null;
  // On 4.7 the assistance and climb bits alone leave landing without it.
  if (use === 0 || (landingIsMask(p) && (use & 3) === 0)) return "off";
  const want = p.RNGFND_LND_ORNT?.value ?? 25;
  const points = on.map((n) => p[`RNGFND${rangeSuffix(n)}_ORIENT`]?.value);
  // An orientation the list doesn't have yet (read after a reboot) can't be judged.
  return points.includes(undefined) || points.includes(want) ? "on" : "orient";
}

/** The type list for this firmware: 4.7 added 45 to 48, which 4.6 would accept and never start. */
export function typesFor(list: [number, string][], fw: Firmware | null | undefined, p: Params, now: number | undefined): [number, string][] {
  const is47 = fw !== "ardupilot" || p.MAV_SYSID !== undefined;
  return list.filter(([v]) => is47 || v < 45 || v > 48 || v === now);
}
