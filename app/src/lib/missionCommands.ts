// Mission command catalog, from the public MAVLink common/ardupilotmega
// definitions: which params a command uses, their units, and whether it has a
// position. Labels are translation keys under `plan.p.*`.

export type Category = "nav" | "condition" | "do" | "camera";

export interface ParamDef {
  key: string;
  unit?: string;
  /** Value set when the command is chosen. */
  def?: number;
}

export interface CommandDef {
  id: number;
  name: string;
  cat: Category;
  /** Uses x/y (lat/lon). */
  pos: boolean;
  /** Uses z (altitude) even without a position (takeoff). */
  alt?: boolean;
  /** Seconds the vehicle stays here, from the params (for ETA). */
  holdS?: (p: [number, number, number, number]) => number;
  params: [ParamDef | null, ParamDef | null, ParamDef | null, ParamDef | null];
  /** Replaced by newer commands: shown and edited in a plan that has it, not offered for a new row. */
  old?: boolean;
  /** Parameter 5, kept in `x`, of a command without a position. */
  p5?: ParamDef;
}

const P = (key: string, unit?: string, def?: number): ParamDef => ({ key, unit, def });
const _ = null;

export const COMMANDS: CommandDef[] = [
  // Navigation
  { id: 16, name: "WAYPOINT", cat: "nav", pos: true, holdS: (p) => p[0], params: [P("delay", "s"), P("acceptRadius", "m"), P("passRadius", "m"), P("yaw", "°")] },
  { id: 82, name: "SPLINE_WAYPOINT", cat: "nav", pos: true, holdS: (p) => p[0], params: [P("delay", "s"), _, _, _] },
  { id: 22, name: "TAKEOFF", cat: "nav", pos: false, alt: true, params: [P("pitch", "°"), _, _, P("yaw", "°")] },
  { id: 84, name: "VTOL_TAKEOFF", cat: "nav", pos: false, alt: true, params: [_, P("transitionHeading"), _, P("yaw", "°")] },
  { id: 17, name: "LOITER_UNLIM", cat: "nav", pos: true, params: [_, _, P("radius", "m"), P("yaw", "°")] },
  { id: 18, name: "LOITER_TURNS", cat: "nav", pos: true, params: [P("turns", "", 1), P("headingRequired"), P("radius", "m"), P("xtrack")] },
  { id: 19, name: "LOITER_TIME", cat: "nav", pos: true, holdS: (p) => p[0], params: [P("time", "s", 10), P("headingRequired"), P("radius", "m"), P("xtrack")] },
  { id: 31, name: "LOITER_TO_ALT", cat: "nav", pos: true, params: [P("headingRequired"), P("radius", "m"), _, P("xtrack")] },
  { id: 30, name: "CONTINUE_AND_CHANGE_ALT", cat: "nav", pos: false, alt: true, params: [P("climbAction"), _, _, _] },
  { id: 93, name: "DELAY", cat: "nav", pos: false, holdS: (p) => Math.max(0, p[0]), params: [P("delay", "s", 5), P("hourUtc"), P("minuteUtc"), P("secondUtc")] },
  { id: 92, name: "GUIDED_ENABLE", cat: "nav", pos: false, params: [P("enable", "", 1), _, _, _] },
  { id: 94, name: "PAYLOAD_PLACE", cat: "nav", pos: true, params: [P("maxDescent", "m"), _, _, _] },
  { id: 21, name: "LAND", cat: "nav", pos: true, params: [P("abortAlt", "m"), P("precisionLand"), _, P("yaw", "°")] },
  { id: 85, name: "VTOL_LAND", cat: "nav", pos: true, params: [P("landOptions"), _, P("approachAlt", "m"), P("yaw", "°")] },
  { id: 20, name: "RETURN_TO_LAUNCH", cat: "nav", pos: false, params: [_, _, _, _] },
  // Conditions
  { id: 112, name: "CONDITION_DELAY", cat: "condition", pos: false, params: [P("delay", "s", 5), _, _, _] },
  { id: 113, name: "CONDITION_CHANGE_ALT", cat: "condition", pos: false, alt: true, params: [P("rate", "m/s"), _, _, _] },
  { id: 114, name: "CONDITION_DISTANCE", cat: "condition", pos: false, params: [P("distance", "m", 10), _, _, _] },
  { id: 115, name: "CONDITION_YAW", cat: "condition", pos: false, params: [P("angle", "°"), P("yawRate", "°/s"), P("direction", "", 1), P("relative")] },
  // Do
  { id: 177, name: "DO_JUMP", cat: "do", pos: false, params: [P("jumpTo", "#", 1), P("repeat", "×", 1), _, _] },
  { id: 178, name: "DO_CHANGE_SPEED", cat: "do", pos: false, params: [P("speedType", "", 1), P("speed", "m/s", 5), P("throttle", "%", -1), _] },
  { id: 179, name: "DO_SET_HOME", cat: "do", pos: true, params: [P("useCurrent", "", 1), _, _, _] },
  { id: 189, name: "DO_LAND_START", cat: "do", pos: false, params: [_, _, _, _] },
  { id: 181, name: "DO_SET_RELAY", cat: "do", pos: false, params: [P("relay"), P("state", "", 1), _, _] },
  { id: 182, name: "DO_REPEAT_RELAY", cat: "do", pos: false, params: [P("relay"), P("count", "", 1), P("cycle", "s", 1), _] },
  { id: 183, name: "DO_SET_SERVO", cat: "do", pos: false, params: [P("servo", "", 9), P("pwm", "µs", 1500), _, _] },
  { id: 184, name: "DO_REPEAT_SERVO", cat: "do", pos: false, params: [P("servo", "", 9), P("pwm", "µs", 1500), P("count", "", 1), P("cycle", "s", 1)] },
  { id: 195, name: "DO_SET_ROI_LOCATION", cat: "do", pos: true, params: [_, _, _, _] },
  { id: 197, name: "DO_SET_ROI_NONE", cat: "do", pos: false, params: [_, _, _, _] },
  // What Mission Planner writes. ArduPilot ignores the mode; for PX4 it must be 3, a place.
  { id: 201, name: "DO_SET_ROI", cat: "do", pos: true, old: true, params: [P("roiMode", "", 3), _, _, _] },
  { id: 205, name: "DO_MOUNT_CONTROL", cat: "do", pos: false, params: [P("pitch", "°"), P("roll", "°"), P("yaw", "°"), _] },
  { id: 1000, name: "DO_GIMBAL_MANAGER_PITCHYAW", cat: "do", pos: false, params: [P("pitch", "°"), P("yaw", "°"), P("pitchRate", "°/s"), P("yawRate", "°/s")] },
  { id: 207, name: "DO_FENCE_ENABLE", cat: "do", pos: false, params: [P("enable", "", 1), _, _, _] },
  { id: 208, name: "DO_PARACHUTE", cat: "do", pos: false, params: [P("action", "", 2), _, _, _] },
  { id: 211, name: "DO_GRIPPER", cat: "do", pos: false, params: [P("gripper", "", 1), P("action"), _, _] },
  { id: 212, name: "DO_AUTOTUNE_ENABLE", cat: "do", pos: false, params: [P("enable", "", 1), _, _, _] },
  { id: 210, name: "DO_INVERTED_FLIGHT", cat: "do", pos: false, params: [P("inverted"), _, _, _] },
  { id: 222, name: "DO_GUIDED_LIMITS", cat: "do", pos: false, params: [P("timeout", "s"), P("minAlt", "m"), P("maxAlt", "m"), P("maxDist", "m")] },
  { id: 3000, name: "DO_VTOL_TRANSITION", cat: "do", pos: false, params: [P("vtolState", "", 3), _, _, _] },
  { id: 42600, name: "DO_WINCH", cat: "do", pos: false, params: [P("winch", "", 1), P("action"), P("length", "m"), P("rate", "m/s")] },
  // Camera
  { id: 206, name: "DO_SET_CAM_TRIGG_DIST", cat: "camera", pos: false, params: [P("distance", "m", 10), P("shutter"), P("triggerNow", "", 1), _] },
  { id: 203, name: "DO_DIGICAM_CONTROL", cat: "camera", pos: false, params: [P("session"), P("zoomPos"), P("zoomStep"), P("focusLock")], p5: P("shutter", "", 1) },
  { id: 2000, name: "IMAGE_START_CAPTURE", cat: "camera", pos: false, params: [_, P("interval", "s", 2), P("total"), P("sequence")] },
  { id: 2001, name: "IMAGE_STOP_CAPTURE", cat: "camera", pos: false, params: [_, _, _, _] },
  { id: 2500, name: "VIDEO_START_CAPTURE", cat: "camera", pos: false, params: [P("stream"), P("statusHz", "Hz"), _, _] },
  { id: 2501, name: "VIDEO_STOP_CAPTURE", cat: "camera", pos: false, params: [P("stream"), _, _, _] },
];

const BY_ID = new Map(COMMANDS.map((c) => [c.id, c]));

/**
 * What an INAV board flies, with INAV's meaning of each parameter (the core's
 * `msp/mission.rs` turns these into INAV waypoints: WAYPOINT, HOLD_TIME, RTH,
 * SET_POI, JUMP, SET_HEAD, LAND, and a speed per waypoint from
 * DO_CHANGE_SPEED). RETURN_TO_LAUNCH param 1 is INAV's "land at home" and
 * NAV_LAND param 3 its ground elevation; parameters INAV doesn't use are off.
 */
const INAV_COMMANDS: CommandDef[] = [
  { id: 16, name: "WAYPOINT", cat: "nav", pos: true, params: [_, _, _, _] },
  { id: 19, name: "LOITER_TIME", cat: "nav", pos: true, holdS: (p) => p[0], params: [P("time", "s", 10), _, _, _] },
  { id: 21, name: "LAND", cat: "nav", pos: true, params: [_, _, P("groundElev", "m"), _] },
  { id: 20, name: "RETURN_TO_LAUNCH", cat: "nav", pos: false, params: [P("landAtHome", "", 1), _, _, _] },
  { id: 115, name: "CONDITION_YAW", cat: "condition", pos: false, params: [P("angle", "°"), _, _, _] },
  { id: 177, name: "DO_JUMP", cat: "do", pos: false, params: [P("jumpTo", "#", 1), P("repeat", "×", 1), _, _] },
  { id: 178, name: "DO_CHANGE_SPEED", cat: "do", pos: false, params: [_, P("speed", "m/s", 5), _, _] },
  { id: 195, name: "DO_SET_ROI_LOCATION", cat: "do", pos: true, params: [_, _, _, _] },
  { id: 197, name: "DO_SET_ROI_NONE", cat: "do", pos: false, params: [_, _, _, _] },
];
const INAV_BY_ID = new Map(INAV_COMMANDS.map((c) => [c.id, c]));

/**
 * A command's definition. With the connected vehicle's firmware, INAV gets
 * its own catalog (undefined for a command INAV can't fly).
 */
export function commandDef(id: number, firmware?: string | null): CommandDef | undefined {
  if (firmware === "inav") return INAV_BY_ID.get(id);
  return BY_ID.get(id);
}

/** The yaw a plan has for north: 0 is what it has where none was chosen. */
const YAW_NORTH = 360;

/**
 * How the field of parameter `n` (0 to 3) shows and sets its value. PX4 turns
 * a multirotor to a yaw that is set and otherwise lets it look along the
 * route, so the field is empty for none and says 0 for north.
 */
export function paramField(def: CommandDef | undefined, n: number, firmware?: string | null) {
  if (firmware !== "px4" || n !== 3 || def?.params[n]?.key !== "yaw") return { show: (v: number | null) => v, store: (v: number) => v };
  return {
    show: (v: number | null) => (v === 0 ? null : v === YAW_NORTH ? 0 : v),
    store: (v: number) => (v === 0 ? YAW_NORTH : v),
    /** What an emptied field stores. */
    empty: 0,
  };
}

/** The commands the editor offers for a vehicle's firmware. */
export function commandsFor(firmware?: string | null): CommandDef[] {
  return firmware === "inav" ? INAV_COMMANDS : COMMANDS;
}

/** Frames the editor offers for positioned items. */
export const FRAMES = [
  { id: 3, key: "plan.frame.relative" },
  { id: 0, key: "plan.frame.absolute" },
  { id: 10, key: "plan.frame.terrain" },
] as const;

/**
 * The frame new items get: the user's default, unless this vehicle can't use
 * it (terrain on INAV), then relative to home.
 */
export function defaultFrameFor(setting: number, firmware?: string | null): number {
  return framesFor(firmware).some((f) => f.id === setting) ? setting : 3;
}

/** INAV altitudes are relative to home or above sea level, never terrain. */
export function framesFor(firmware?: string | null): readonly (typeof FRAMES)[number][] {
  return firmware === "inav" ? FRAMES.filter((f) => f.id !== 10) : FRAMES;
}

export const CATEGORIES: Category[] = ["nav", "condition", "do", "camera"];
