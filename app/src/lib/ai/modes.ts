// Flight modes for the assistant: the active vehicle's own mode list (from
// the core's profile, so ACFLY, PX4 and every ArduPilot vehicle get their
// real names), what each mode does, and which of them a word like "cruise"
// or "position hold" most likely means on this vehicle.
import { ACFLY_SWITCH_MODES } from "../acfly";
import { matchScore } from "./knowledge";

/** What a mode does, by the core's mode name. Shared across firmwares where the name means the same. */
export const MODE_INFO: Record<string, string> = {
  // ArduPilot Copter
  STABILIZE: "Manual: self-levels, pilot controls throttle and heading.",
  ACRO: "Manual rate mode, no self-levelling.",
  ALT_HOLD: "Holds altitude with the barometer; pilot controls position (drifts with wind).",
  AUTO: "Flies the mission uploaded to the vehicle.",
  GUIDED: "Flies to points sent by the ground station (Fly to here, and Orbit on a plane).",
  LOITER: "Copter: holds position and altitude with GPS; sticks move it.",
  RTL: "Returns to home (or rally point) and lands or loiters.",
  CIRCLE: "Circles a point.",
  LAND: "Lands where it is.",
  DRIFT: "Plane-like flying for copters.",
  SPORT: "Rate-controlled with altitude hold.",
  FLIP: "Does a flip.",
  AUTOTUNE: "Tunes its own PID gains in flight.",
  POSHOLD: "Holds position; sticks move it directly, brakes when released.",
  BRAKE: "Stops quickly and holds.",
  THROW: "Arms and starts flying when thrown.",
  SMART_RTL: "Returns home along the path it flew.",
  FOLLOW: "Follows another vehicle or the GCS.",
  ZIGZAG: "Flies back and forth between two points (spraying).",
  TURTLE: "Flips a crashed copter back over. Starts only while disarmed.",
  // ArduPlane
  MANUAL: "Direct control, no stabilisation.",
  TRAINING: "Manual with limits on bank and pitch.",
  FBWA: "Fly-by-wire A: stabilised, pilot controls throttle.",
  FBWB: "Fly-by-wire B: holds altitude and airspeed from the sticks.",
  CRUISE: "Like FBWB, but also holds the ground track (heading) when the sticks are centred. Good for long straight legs.",
  TAKEOFF: "Automatic takeoff to a set height.",
  QSTABILIZE: "QuadPlane hover, self-levelling.",
  QHOVER: "QuadPlane hover with altitude hold.",
  QLOITER: "QuadPlane hover with position hold.",
  QLAND: "QuadPlane vertical landing.",
  QRTL: "QuadPlane return and vertical landing.",
  QAUTOTUNE: "QuadPlane hover autotune.",
  QACRO: "QuadPlane rate mode.",
  THERMAL: "Soaring: circles in rising air.",
  LOITER_ALT_QLAND: "Loiters down to a height, then lands vertically.",
  AUTOLAND: "Lands by itself on the takeoff direction (Plane 4.7 and later).",
  // Rover / Boat
  HOLD: "Stops (rover) or holds position (PX4, ACFLY: Hold/Loiter).",
  STEERING: "Steering with speed control.",
  // PX4 (and ACFLY, which uses PX4's numbers)
  ALTCTL: "Altitude mode: holds altitude, pilot controls horizontal motion.",
  POSCTL: "Position mode: holds position and altitude with GPS; sticks move it.",
  STABILIZED: "Self-levelling manual mode.",
  MISSION: "Flies the uploaded mission.",
  OFFBOARD: "Follows setpoints from a companion computer.",
  ORBIT: "Circles a point.",
  FOLLOW_TARGET: "Follows a target (the GCS or a phone).",
  PRECLAND: "Precision landing on a target.",
  RATTITUDE: "ACFLY: rate mode near centre stick, attitude mode beyond.",
  POSCTL_AVOID: "ACFLY: Position mode with obstacle avoidance.",
  HEADLESS: "ACFLY: Position mode where the sticks are relative to the takeoff heading, not the nose.",
  HEADLESS_AVOID: "ACFLY: headless Position mode with obstacle avoidance.",
  STRIKE: "ACFLY: automatic strike/approach mode.",
  READY: "PX4: ready for takeoff.",
  TERMINATION: "Flight termination: motors stop.",
};

/** Where a mode name means something else on planes (they can't hover), ground vehicles and subs. */
const BY_CLASS: Record<string, Record<string, string>> = {
  plane: {
    LOITER: "Circles the point where it entered the mode, at the loiter radius, holding altitude.",
    CIRCLE: "Circles gently with no GPS hold: a fallback mode, it drifts with the wind.",
    RTL: "Flies home and circles above it at the return altitude.",
    GUIDED: "Flies to a point sent by the ground station and circles it.",
    AUTO: "Flies the mission uploaded to the vehicle.",
    TAKEOFF: "Climbs out to the takeoff altitude, then circles.",
    ACRO: "Rate mode, no self-levelling.",
    STABILIZE: "Self-levelling; pilot controls throttle.",
  },
  rover: {
    LOITER: "Holds position (boats drift and come back).",
    HOLD: "Stops and stays stopped.",
    RTL: "Drives home and stops.",
    SMART_RTL: "Drives home along the path it came.",
    ACRO: "Steering by turn rate with speed control.",
    MANUAL: "Direct steering and throttle.",
  },
  sub: {
    STABILIZE: "Self-levels and holds the heading; pilot controls depth (up and down thrust).",
    ACRO: "Rate mode, no self-levelling; pilot controls depth.",
    ALT_HOLD: "Depth hold: self-levels and holds the depth with the pressure sensor. The sticks move it; it drifts with the current.",
    POSHOLD: "Holds position and depth; needs a position (DVL, underwater GPS). The sticks move it.",
    SURFTRAK: "Surface tracking: holds the distance to the bottom with a rangefinder, below the depth in SURFTRAK_DEPTH.",
    SURFACE: "Comes up to the surface, then changes to Depth hold.",
    CIRCLE: "Circles a point at the depth it holds; needs a position.",
    GUIDED: "Goes to points sent by the ground station; needs a position.",
    MANUAL: "Direct control, no stabilisation and no depth hold.",
    MOTOR_DETECT: "Pulses each thruster to find which way it turns and saves the direction. Only for setting up, in the water.",
  },
};

/** Everyday words for modes, and the mode names they can mean (first is best). */
const SYNONYMS: [string, string[]][] = [
  ["cruise cruising straight long leg", ["CRUISE", "FBWB", "POSCTL", "LOITER", "POSHOLD"]],
  ["position hold poshold gps hold hover hold stay", ["POSHOLD", "LOITER", "POSCTL", "QLOITER", "HOLD"]],
  ["loiter hold hover pause", ["LOITER", "HOLD", "POSCTL", "QLOITER", "QHOVER"]],
  ["altitude height alt depth hold", ["ALT_HOLD", "ALTCTL", "QHOVER", "FBWB"]],
  ["return home rth rtl come back", ["RTL", "SMART_RTL", "QRTL"]],
  ["mission auto waypoints autonomous", ["AUTO", "MISSION"]],
  ["land landing", ["LAND", "QLAND"]],
  ["manual stabilize stabilise angle level", ["STABILIZE", "STABILIZED", "MANUAL", "FBWA", "QSTABILIZE"]],
  ["acro rate freestyle", ["ACRO", "QACRO", "RATTITUDE"]],
  ["guided goto fly to offboard", ["GUIDED", "OFFBOARD"]],
  ["circle orbit", ["CIRCLE", "ORBIT"]],
  ["follow me", ["FOLLOW", "FOLLOW_TARGET"]],
  ["brake stop", ["BRAKE", "HOLD", "LOITER", "POSCTL"]],
  ["headless simple", ["HEADLESS", "HEADLESS_AVOID"]],
  ["avoid avoidance obstacle", ["POSCTL_AVOID", "HEADLESS_AVOID"]],
  ["takeoff take off", ["TAKEOFF"]],
  ["surface come go up ascend", ["SURFACE"]],
  ["bottom seafloor seabed distance tracking", ["SURFTRAK"]],
];

export interface ModeRow {
  name: string;
  /** What the app shows for it. */
  label: string;
  what?: string;
  /** ACFLY: the MFunc_Bt1AFn value that puts it on a mode-switch position. */
  acflySwitchValue?: number;
}

export function modeRows(modes: { name: string; label: string }[], acfly: boolean, cls?: string | null): ModeRow[] {
  const own = BY_CLASS[cls === "boat" ? "rover" : (cls ?? "")] ?? {};
  return modes.map((m) => ({
    name: m.name,
    label: m.label,
    what: own[m.name] ?? MODE_INFO[m.name],
    acflySwitchValue: acfly ? ACFLY_SWITCH_MODES.find((s) => s.mode === m.name)?.v : undefined,
  }));
}

/**
 * The modes of this vehicle a word or phrase can mean. `exact` when the
 * vehicle has a mode by that name or label; else the nearest by meaning.
 */
export function matchModes(query: string, rows: ModeRow[]): { exact: ModeRow | null; likely: ModeRow[] } {
  query = query.replace(/\b(flight\s+)?modes?\b/gi, " ").trim();
  const q = query.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const exact = rows.find((r) => r.name.toLowerCase() === q || r.label.toLowerCase().replace(/[\s-]+/g, "_") === q) ?? null;
  if (exact) return { exact, likely: [] };
  const have = new Map(rows.map((r) => [r.name, r]));
  const out: ModeRow[] = [];
  const add = (r: ModeRow | undefined) => r && !out.includes(r) && out.push(r);
  const ranked = SYNONYMS.map(([words, names]) => ({ names, s: matchScore(query, words, "") })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  for (const { names } of ranked) for (const n of names) add(have.get(n));
  for (const r of rows) if (matchScore(query, `${r.name.replace(/_/g, " ")} ${r.label}`, r.what ?? "") >= 1) add(r);
  return { exact: null, likely: out.slice(0, 4) };
}
