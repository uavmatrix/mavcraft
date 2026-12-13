// Parameter documentation for ACFLY flight controllers, which say PX4 in
// their heartbeat but have their own parameter names: PX4's metadata says
// nothing about them. The limits match crates/mavcraft-core/src/acfly.rs,
// which checks every write; the meanings come from ACFLY's sources (see
// app/src/views/setup/acfly/). Parameters not listed here have no docs, and
// the assistant says so instead of guessing.
import { ACFLY_CONFIG_BITS, ACFLY_SWITCH_MODES } from "../acfly";
import type { Docs } from "../paramDocs";

const SWITCH_LABELS: Record<number, string> = {
  1: "Altitude hold (ALTCTL)",
  2: "Position hold (POSCTL)",
  3: "Loiter / Hold",
  5: "Circle",
  6: "Manual",
  7: "Stabilized",
  8: "Rattitude",
  11: "Position with avoidance",
  12: "Headless",
  13: "Headless with avoidance",
  16: "Follow",
  22: "Mission",
  23: "Return home (RTL)",
  24: "Land",
  36: "Return to a point",
};

const CONFIG_TEXT: Record<string, string> = {
  noArmHeading: "Block arming while the heading is abnormal",
  noArmNoPosition: "Block arming without a position",
  armBadVoltage: "Allow arming with an abnormal voltage",
  armBadPosition: "Allow arming with an abnormal position estimate",
  noArmSdFull: "Block arming when the SD card is full",
  noMissionNoFix: "Block missions without a GPS fix",
  resetWp0: "Restart the mission from the first waypoint after arming",
  missionRcLossRtl: "Return home when RC is lost during a mission",
  noSticksInAuto: "Ignore the sticks in automatic modes",
  resumeAuto: "Resume the automatic mode 3 s after the sticks are released",
  posRcLossHold: "Hold position when RC is lost in position mode",
};

const switchValues = Object.fromEntries(ACFLY_SWITCH_MODES.map((m) => [String(m.v), SWITCH_LABELS[m.v] ?? m.mode ?? String(m.v)]));

function slot(n: number) {
  return {
    g: "Mode switch",
    t: "e" as const,
    s: `Flight mode for mode-switch position ${n} (channel 5) after arming`,
    l: "The six positions of the mode switch each get a mode once the vehicle is armed. MFunc_Bt1PAF* are the positions before arming.",
    v: switchValues,
  };
}

export const ACFLY_DOCS: Docs = {
  Sf_SfRtMode: { g: "Safety", t: "m", s: "What to do when the RC signal is lost", l: "Bit 0 set: return home. Clear: hover in place.", min: 0, max: 3, b: { "0": "Return home on RC loss (else hover)" } },
  Sf_RtSpeed: { g: "Safety", t: "f", s: "Return-home speed", u: "cm/s", min: 100, max: 2000 },
  Sf_GbRtHRange: { g: "Safety", t: "f", s: "Climb before returning when farther from home than this", u: "cm", min: 0, max: 100000 },
  Sf_GbRtHeight: { g: "Safety", t: "f", s: "Height above the ground to climb to before flying home", u: "cm", min: 0, max: 50000 },
  Sf_AlarmVolt: { g: "Battery", t: "f", s: "Low-battery warning voltage (held 3 s); 5 V or less is off", u: "V", min: 0, max: 100 },
  Sf_FcRTLVolt: { g: "Battery", t: "f", s: "Battery voltage that makes it return home (held 3 s); 5 V or less is off", u: "V", min: 0, max: 100 },
  Sf_FcLandVolt: { g: "Battery", t: "f", s: "Battery voltage that makes it land (held 3 s); 5 V or less is off", u: "V", min: 0, max: 100 },
  FENCE_ENABLE: { g: "Fence", t: "m", s: "Which fences are on", l: "ACFLY stops the vehicle at the fence edge; it does not return home.", min: 0, max: 3, b: { "0": "Radius and height fence", "1": "Uploaded polygon fences" } },
  FENCE_RADIUS: { g: "Fence", t: "f", s: "Fence radius from home", u: "m", min: 0, max: 100000 },
  FENCE_ALT_MIN: { g: "Fence", t: "f", s: "Lowest height of the fence", u: "m", min: -1000, max: 10000 },
  FENCE_ALT_MAX: { g: "Fence", t: "f", s: "Highest height of the fence", u: "m", min: 0, max: 10000 },
  Bat_Capacity: { g: "Battery", t: "f", s: "Battery capacity", u: "Wh", min: 0, max: 100000 },
  Bat_STVoltage: { g: "Battery", t: "f", s: "Nominal (standard) pack voltage; the charge estimate is measured from it", u: "V", min: 0, max: 100 },
  MFunc_Configs: {
    g: "Arming and modes",
    t: "m",
    s: "Arming rules and automatic-mode options",
    min: 0,
    max: 4294967295,
    b: Object.fromEntries(ACFLY_CONFIG_BITS.map((c) => [String(c.bit), CONFIG_TEXT[c.key] ?? c.key])),
  },
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`MFunc_Bt1AF${n}`, slot(n)])),
  Init_Firmware_V: { g: "Info", t: "f", s: "Firmware version", ro: 1 },
  Init_Boot_Count: { g: "Info", t: "i", s: "How many times the board has booted", ro: 1 },
};
