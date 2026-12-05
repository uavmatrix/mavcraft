// Setup sidebar marks: ✓ when the vehicle's parameters show a step was done,
// ! when they show it clearly wasn't, nothing when the vehicle can't tell.
// Every value lives on the flight controller, so a step done once stays done.

export type SetupStep = "frame" | "modes" | "accel" | "compass" | "radio" | "arming";
export type SetupStatus = Partial<Record<SetupStep, boolean | undefined>>;
type Params = Record<string, { value: number } | undefined>;

const has = (p: Params, n: string) => p[n] !== undefined;
const allAt = (p: Params, names: string[], v: number) => names.every((n) => p[n] === undefined || p[n]!.value === v);

/** ArduPilot. FRAME_CLASS 0 ("Undefined") is a board that was never set up. */
export function ardupilotStatus(p: Params): SetupStatus {
  return {
    frame: has(p, "FRAME_CLASS") ? p.FRAME_CLASS!.value > 0 : undefined,
    accel: has(p, "INS_ACCOFFS_X") ? !allAt(p, ["INS_ACCOFFS_X", "INS_ACCOFFS_Y", "INS_ACCOFFS_Z"], 0) : undefined,
    compass: has(p, "COMPASS_OFS_X") ? !allAt(p, ["COMPASS_OFS_X", "COMPASS_OFS_Y", "COMPASS_OFS_Z"], 0) : undefined,
    // 1100-1900 are the firmware defaults: the radio was never calibrated.
    radio: has(p, "RC1_MIN") ? !(p.RC1_MIN!.value === 1100 && p.RC1_MAX?.value === 1900) : undefined,
    arming: armingStatus(p),
  };
}

/** Before 4.7 ARMING_CHECK lists the checks to run (0 = none); from 4.7
 *  ARMING_SKIPCHK lists the checks to skip (-1 = all of them). */
function armingStatus(p: Params): boolean | undefined {
  if (has(p, "ARMING_CHECK")) return p.ARMING_CHECK!.value !== 0;
  if (has(p, "ARMING_SKIPCHK")) return p.ARMING_SKIPCHK!.value !== -1;
  return undefined;
}

/** The arming-checks parameter this firmware has, and its "all" / "none" values. */
export function armingParam(p: Params): { name: string; all: number; none: number } {
  return has(p, "ARMING_SKIPCHK") && !has(p, "ARMING_CHECK")
    ? { name: "ARMING_SKIPCHK", all: 0, none: -1 }
    : { name: "ARMING_CHECK", all: 1, none: 0 };
}

/** PX4. */
export function px4Status(p: Params): SetupStatus {
  const nonZero = (names: string[]) => names.some((n) => (p[n]?.value ?? 0) !== 0);
  return {
    frame: has(p, "SYS_AUTOSTART") ? p.SYS_AUTOSTART!.value > 0 : undefined,
    accel: has(p, "CAL_ACC0_XOFF") ? nonZero(["CAL_ACC0_XOFF", "CAL_ACC0_YOFF", "CAL_ACC0_ZOFF"]) : undefined,
    compass: has(p, "CAL_MAG0_XOFF")
      ? nonZero(["CAL_MAG0_XOFF", "CAL_MAG0_YOFF", "CAL_MAG0_ZOFF"]) || (p.CAL_MAG0_ID?.value ?? 0) === 0
      : undefined,
    radio: has(p, "RC1_MIN") ? !(p.RC1_MIN!.value === 1000 && p.RC1_MAX?.value === 2000) : undefined,
    modes: has(p, "RC_MAP_FLTMODE") ? p.RC_MAP_FLTMODE!.value > 0 : undefined,
  };
}
