// Some flight controllers send the PX4 autopilot id in their heartbeat but run
// their own firmware with their own parameter names. MavCraft's PX4 pages read
// and write PX4's parameters, so on such a board they would be empty or, worse,
// write names the board doesn't have. Every PX4 build has SYS_AUTOSTART.

type Params = Record<string, unknown>;

/** True when the vehicle says PX4 but its parameters aren't PX4's. */
export function foreignPx4(firmware: string | null | undefined, params: Params): boolean {
  return firmware === "px4" && Object.keys(params).length > 0 && !("SYS_AUTOSTART" in params);
}

/** Name parts that usually belong to each Setup page, on any autopilot. */
const PAGE_WORDS: Record<string, RegExp> = {
  frame: /(^|_)(FRAME|AIRFRAME|ORIENT|ORIENTATION|ROT|ROTATION|BOARD|VEHICLE|TYPE)(_|\d|$)/i,
  modes: /(^|_)(MODE|MODES|FLTMODE|FMODE)(_|\d|$)/i,
  motors: /(^|_)(MOT|MOTOR|MOTORS|PWM|SERVO|OUT|OUTPUT|THR|SPIN)(_|\d|$)/i,
  esc: /(^|_)(ESC|DSHOT|PWM|ONESHOT|PROTO|PROTOCOL)(_|\d|$)/i,
  arming: /(^|_)(ARM|ARMING|DISARM|PREARM|CHECK|CHK)(_|\d|$)/i,
  tuning: /(^|_)(PID|RATE|ATT|ANG|ANGLE|GAIN|KP|KI|KD|P|I|D|FF|TUNE)(_|\d|$)/i,
};
PAGE_WORDS.tuningExt = PAGE_WORDS.tuning!;

/** Pages that only read and write PX4 parameters (sensor calibrations and radio use MAVLink commands). */
export const FOREIGN_PX4_PAGES = Object.keys(PAGE_WORDS);

/** The board's own parameters that look like they belong on `page`, sorted. */
export function pageParams(page: string, names: string[]): string[] {
  const re = PAGE_WORDS[page];
  return re ? names.filter((n) => re.test(n)).sort() : [];
}
