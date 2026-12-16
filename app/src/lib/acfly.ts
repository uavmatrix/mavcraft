// ACFLY flight controllers: they say PX4 in the heartbeat; the core tells
// them apart (Telemetry.flavor, Kind.flavor) and checks every parameter write
// (crates/mavcraft-core/src/acfly.rs, which holds the same tables).
import type { Firmware, Flavor } from "./core";

/** What a slot of ACFLY's six-position mode switch can hold (AFunc in its Modes.hpp). */
export const ACFLY_SWITCH_MODES: { v: number; mode?: string }[] = [
  { v: 1, mode: "ALTCTL" },
  { v: 2, mode: "POSCTL" },
  { v: 11, mode: "POSCTL_AVOID" },
  { v: 12, mode: "HEADLESS" },
  { v: 13, mode: "HEADLESS_AVOID" },
  { v: 3, mode: "HOLD" },
  { v: 5, mode: "CIRCLE" },
  { v: 6, mode: "MANUAL" },
  { v: 7, mode: "STABILIZED" },
  { v: 8, mode: "RATTITUDE" },
  { v: 16, mode: "FOLLOW_TARGET" },
  { v: 22, mode: "MISSION" },
  { v: 23, mode: "RTL" },
  { v: 24, mode: "LAND" },
  { v: 36 },
];

/** MFunc_Configs bits: arming rules and automatic-mode options. */
export const ACFLY_CONFIG_BITS: { bit: number; key: string }[] = [
  { bit: 8, key: "noArmHeading" },
  { bit: 9, key: "noArmNoPosition" },
  { bit: 10, key: "armBadVoltage" },
  { bit: 11, key: "armBadPosition" },
  { bit: 12, key: "noArmSdFull" },
  { bit: 24, key: "noMissionNoFix" },
  { bit: 0, key: "resetWp0" },
  { bit: 1, key: "missionRcLossRtl" },
  { bit: 2, key: "noSticksInAuto" },
  { bit: 3, key: "resumeAuto" },
  { bit: 6, key: "posRcLossHold" },
];

/** `value` with `bit` set or cleared, as an unsigned 32-bit number. */
export function setBit(value: number, bit: number, on: boolean): number {
  const mask = (1 << bit) >>> 0;
  return (on ? (value | mask) : (value & ~mask)) >>> 0;
}

/** ACFLY's low-battery voltages do nothing at 5 V or less (MSafe.cpp). */
export function acflyVoltOff(v: number): boolean {
  return v <= 5;
}

/** The autopilot's name for people: ACFLY says PX4 in its heartbeat. */
export function autopilotLabel(fw: Firmware | null | undefined, flavor: Flavor | null | undefined): string {
  if (fw === "px4") return flavor === "acfly" ? "ACFLY" : "PX4";
  if (fw === "ardupilot") return "ArduPilot";
  return "—";
}

/** The `firmware.*` translation key for a vehicle: ACFLY gets its own name. */
export function firmwareKey(fw: Firmware | null | undefined, flavor: Flavor | null | undefined): string {
  return fw === "px4" && flavor === "acfly" ? "acfly" : (fw ?? "generic");
}
