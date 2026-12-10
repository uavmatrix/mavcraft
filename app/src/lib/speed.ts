// Change speed in flight (MAV_CMD_DO_CHANGE_SPEED): the rules shared by the
// Fly view control, the vehicle drawer, the ⌘K "speed 8" command and action
// buttons. Which speed a vehicle takes (airspeed or ground speed) comes from
// the core (`VehicleCommands.speed`), never from a guess here.
import type { SpeedType, Telemetry } from "./core";

/** Highest speed accepted, m/s (the core refuses above the same). */
export const MAX_SPEED = 100;

/** Whether `ms` (m/s) is a speed the core will send. */
export const validSpeed = (ms: number) => Number.isFinite(ms) && ms > 0 && ms <= MAX_SPEED;

/** The vehicle's speed now of the kind Change speed sets, m/s. */
export function speedNow(type: SpeedType | null | undefined, t: Pick<Telemetry, "airspeed" | "groundspeed"> | null | undefined): number | null {
  if (!t || !type) return null;
  return type === "air" ? t.airspeed : t.groundspeed;
}

/**
 * Whether a change is big enough to ask about while armed: more than double
 * the speed now and at least 5 m/s faster. A slower speed never asks.
 */
export function bigJump(to: number, now: number | null): boolean {
  if (now === null || !Number.isFinite(now)) return false;
  return to > Math.max(now, 1) * 2 && to - now >= 5;
}

/**
 * Whether ArduPilot acts on a speed change in `mode`: only Auto and Guided
 * take it (ArduPlane refuses it anywhere else; a copter in Loiter ignores it).
 * PX4 keeps it for its mission and hold.
 */
export function speedTakesEffect(firmware: string | undefined, mode: string | undefined): boolean {
  return firmware !== "ardupilot" || mode === "AUTO" || mode === "GUIDED";
}

/** The i18n key naming the speed a vehicle sets ("Airspeed", "Ground speed"). */
export const speedLabelKey = (type: SpeedType | null | undefined) => (type === "air" ? "speed.air" : type === "ground" ? "speed.ground" : "speed.title");
