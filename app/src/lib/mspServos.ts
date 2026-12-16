// Servos on INAV boards (Setup › Servos over MSP). Limits are INAV's CLI
// checks (cliServo, cliServoMix in fc/cli.c); the core checks them again.
import type { MspServoConfig, MspServoRule } from "./core";

export const OUTPUT_MIN = 500;
export const OUTPUT_MAX = 2500;
export const RATE_MAX = 125;
export const RULE_RATE_MAX = 1000;
export const LOGIC_CONDITIONS = 64;

/**
 * Servo mixer inputs by id (inputSource_e in INAV 9.1 flight/servos.h), as
 * i18n keys under setup.msp.servos.input. "rc" entries carry their channel.
 */
export const INPUTS: { id: number; key: string; ch?: number }[] = (() => {
  const named: Record<number, string> = {
    0: "stabRoll",
    1: "stabPitch",
    2: "stabYaw",
    3: "stabThrottle",
    4: "rcRoll",
    5: "rcPitch",
    6: "rcYaw",
    7: "rcThrottle",
    12: "gimbalPitch",
    13: "gimbalRoll",
    14: "flaps",
    23: "stabRollPlus",
    24: "stabRollMinus",
    25: "stabPitchPlus",
    26: "stabPitchMinus",
    27: "stabYawPlus",
    28: "stabYawMinus",
    29: "max",
    38: "mixerTransition",
    39: "headPan",
    40: "headTilt",
    41: "headRoll",
  };
  const out: { id: number; key: string; ch?: number }[] = [];
  for (let id = 0; id <= 59; id++) {
    if (named[id]) out.push({ id, key: named[id] });
    else if (id >= 8 && id <= 11) out.push({ id, key: "rc", ch: id - 3 });
    else if (id >= 15 && id <= 22) out.push({ id, key: "rc", ch: id - 6 });
    else if (id >= 30 && id <= 37) out.push({ id, key: "gvar", ch: id - 30 });
    else if (id >= 42 && id <= 59) out.push({ id, key: "rc", ch: id - 25 });
  }
  // 60 (mixer switch helper) is internal: not offered.
  return out;
})();

/** A servo setting INAV takes. */
export function configOk(c: MspServoConfig): boolean {
  const inRange = (v: number) => Number.isInteger(v) && v >= OUTPUT_MIN && v <= OUTPUT_MAX;
  return inRange(c.min) && inRange(c.max) && inRange(c.middle) && c.min <= c.middle && c.middle <= c.max && Number.isInteger(c.rate) && Math.abs(c.rate) <= RATE_MAX;
}

/** A rule INAV takes, for a board with `servos` servos (rate 0 would end the table). */
export function ruleOk(r: MspServoRule, servos: number): boolean {
  return (
    Number.isInteger(r.target) && r.target >= 0 && r.target < servos &&
    INPUTS.some((i) => i.id === r.input) &&
    Number.isInteger(r.rate) && r.rate !== 0 && Math.abs(r.rate) <= RULE_RATE_MAX &&
    Number.isInteger(r.speed) && r.speed >= 0 && r.speed <= 255 &&
    Number.isInteger(r.condition) && r.condition >= -1 && r.condition < LOGIC_CONDITIONS
  );
}

const sameConfig = (a: MspServoConfig, b: MspServoConfig) => a.min === b.min && a.max === b.max && a.middle === b.middle && a.rate === b.rate;
const sameRule = (a: MspServoRule, b: MspServoRule) => a.target === b.target && a.input === b.input && a.rate === b.rate && a.speed === b.speed && a.condition === b.condition;

/** Servo settings that differ from the board's, as [index, setting]. */
export function changedConfigs(board: MspServoConfig[], edit: MspServoConfig[]): [number, MspServoConfig][] {
  return edit.flatMap((c, i) => (board[i] && sameConfig(board[i], c) ? [] : [[i, c] as [number, MspServoConfig]]));
}

export function sameRules(a: MspServoRule[], b: MspServoRule[]): boolean {
  return a.length === b.length && a.every((r, i) => sameRule(r, b[i]));
}

/** Servos to list: those a rule drives, and at least the first eight. */
export function shownServos(rules: MspServoRule[], configs: MspServoConfig[], all: boolean): number[] {
  if (all) return configs.map((_, i) => i);
  const used = new Set(rules.map((r) => r.target));
  return configs.map((_, i) => i).filter((i) => i < 8 || used.has(i));
}
