// Package delivery in the Plan view: one point on the map, and the mission
// rows that fly there, bring the package down and let it go, then climb back
// out. Everything here follows ArduCopter's own code (Copter 4.6):
//
//  - "place"   MAV_CMD_NAV_PAYLOAD_PLACE (94). The copter flies to the point at
//              its current altitude, descends until it feels the package touch
//              down (thrust falls below PLDP_THRESH of the descent thrust, or
//              the rangefinder reads under PLDP_RNG_MAX), opens the gripper,
//              waits PLDP_DELAY and climbs back to where the descent began.
//              param1 is the most it may descend, m (0 = no limit); past it,
//              it climbs back without releasing ("Reached maximum descent").
//              Needs the gripper library (GRIP_ENABLE 1).
//  - "gripper" hover at the drop height and open the gripper (MAV_CMD_DO_GRIPPER
//              211, param2 0 = release).
//  - "servo"   hover and move an output (MAV_CMD_DO_SET_SERVO 183). ArduPilot
//              only moves outputs whose SERVOn_FUNCTION is free (0), and says
//              "Channel n is already in use" otherwise.
//  - "winch"   hover and lower the package on the winch (MAV_CMD_DO_WINCH 42600,
//              ArduCopter only, WINCH_TYPE > 0). Copter handles actions 0
//              (relax), 1 (relative length: param3 m, + lowers, - winds in) and
//              2 (rate: param4 m/s); the others are ignored. A length is flown
//              at WINCH_RATE_MAX, slowing near the end (P gain WINCH_POS_P), so
//              the hover holds are worked out from those two parameters.
//              Optionally the gripper opens once the line is out.
//
// ArduPilot runs the DO rows that follow a NAV row when that NAV row is done
// (its hold included), as it moves on to the next NAV row
// (AP_Mission::advance_current_nav_cmd starts the DO rows it passes on the
// way). So a release sits right after the hover waypoint whose hold is the
// settle time, and the next waypoint at the same spot holds for the wait.
// Checked in SITL (crates/mavcraft-core/tests/ardupilot_sitl_delivery.rs).
// Waypoint holds (param1) are whole seconds (AP_Mission keeps an integer).
import type { MissionItem } from "./core";
import { CMD, FRAME_MISSION, FRAME_RELATIVE } from "./mission";
import { framesFor, type LatLon, type SurveyVehicle } from "./survey";

export const CMD_PAYLOAD_PLACE = 94;
export const CMD_DO_SET_SERVO = 183;
export const CMD_DO_GRIPPER = 211;
export const CMD_DO_WINCH = 42600;

/** MAV_CMD_DO_GRIPPER param2 (GRIPPER_ACTIONS). */
export const GRIPPER_RELEASE = 0;
export const GRIPPER_GRAB = 1;
/** MAV_CMD_DO_WINCH param2 (WINCH_ACTIONS) that ArduCopter acts on. */
export const WINCH_RELAXED = 0;
export const WINCH_RELATIVE_LENGTH = 1;
export const WINCH_RATE = 2;

/** SERVOn_FUNCTION values ArduPilot uses here. */
export const FN_GRIPPER = 28;
export const FN_WINCH = 88;

export type DropMethod = "place" | "gripper" | "servo" | "winch";
export const METHODS: DropMethod[] = ["place", "gripper", "winch", "servo"];

export interface Delivery {
  /** Where the package goes. */
  at: LatLon;
  method: DropMethod;
  /** Altitude flown in and out at, m (in the frame of the settings). */
  cruiseAlt: number;
  /** Hover height for the release (gripper, servo, winch), m. */
  dropAlt: number;
  /** Seconds to hover at the drop height before releasing (lets the swing settle). */
  settle: number;
  /** Seconds to stay after the release before climbing away. */
  wait: number;
  /** Payload place: the most it may descend, m. 0 = no limit. */
  maxDescent: number;
  /** Servo: output (1-based) and the release PWM; `closePwm` moves it back after the climb (null: leave it). */
  servo: { channel: number; pwm: number; closePwm: number | null };
  /** Winch: line to lower, m; open the gripper at the bottom. */
  winch: { length: number; gripper: boolean };
  /** After the delivery: carry on with the mission, or Return. */
  after: "continue" | "rtl";
}

export interface DeliverySettings {
  /** Altitude frame: 3 relative to home, 10 above terrain (ArduPilot). */
  frame: number;
}

export const DELIVERY_SETTINGS: DeliverySettings = { frame: FRAME_RELATIVE };

/** The winch numbers that set how long the line takes (WINCH_RATE_MAX, WINCH_POS_P, ArduPilot defaults 1 and 1). */
export interface WinchTiming {
  rateMax: number;
  posP: number;
}
export const WINCH_DEFAULTS: WinchTiming = { rateMax: 1, posP: 1 };

export function defaultDelivery(at: LatLon, method: DropMethod, cruiseAlt: number): Delivery {
  const cruise = Math.max(10, Math.round(cruiseAlt));
  return {
    at,
    method,
    cruiseAlt: cruise,
    dropAlt: method === "winch" ? Math.min(cruise, 15) : Math.min(cruise, 5),
    settle: 3,
    wait: 3,
    maxDescent: Math.max(5, cruise + 5),
    servo: { channel: 9, pwm: 1900, closePwm: 1100 },
    winch: { length: 10, gripper: false },
    after: "continue",
  };
}

// ------------------------------------------------------------------ vehicles

/**
 * What a vehicle can deliver with. Only ArduPilot copters (heli included):
 * payload place and DO_WINCH are ArduCopter's. Planes, rovers and PX4 get none
 * (not built or tested yet), and say so in the UI.
 */
export function methodsFor(v: SurveyVehicle | null): DropMethod[] {
  if (!v || v.firmware !== "ardupilot" || v.family !== "multirotor") return [];
  return METHODS;
}

/** Parameters as the store keeps them ({ value }) or plain numbers. */
type Params = Record<string, number | { value: number }> | null | undefined;

/** A parameter's value, or undefined. */
export function pv(params: Params, name: string): number | undefined {
  const x = params?.[name];
  return x === undefined ? undefined : typeof x === "number" ? x : x.value;
}

/**
 * The gripper library drives a gripper: on, and of some type. With GRIP_TYPE 0
 * (None), which it has when only GRIP_ENABLE was set, ArduPilot accepts every
 * gripper command and does nothing. Not known yet counts as set.
 */
export const gripperOn = (params: Params) => pv(params, "GRIP_ENABLE") === 1 && pv(params, "GRIP_TYPE") !== 0;

/** Outputs (1-based) whose SERVOn_FUNCTION is `fn`. */
export function outputsWith(params: Params, fn: number): number[] {
  if (!params) return [];
  const out: number[] = [];
  for (let n = 1; n <= 32; n++) if (pv(params, `SERVO${n}_FUNCTION`) === fn) out.push(n);
  return out;
}

export type Readiness =
  | { ok: true }
  | { ok: false; why: "noParams" | "gripperOff" | "gripperNoOutput" | "winchOff" | "winchNoOutput" | "servoInUse" | "servoMissing"; n?: number; fn?: number };

/**
 * Whether the vehicle is set up for `method`, from its parameters (as the
 * firmware reads them: AP_Gripper::enabled, AP_Gripper_Servo::valid,
 * AP_Winch_PWM::update, AP_ServoRelayEvents::do_set_servo).
 */
export function readiness(method: DropMethod, d: Pick<Delivery, "servo" | "winch">, params: Params): Readiness {
  if (!params || !Object.keys(params).length) return { ok: false, why: "noParams" };
  const gripper = (): Readiness => {
    if (!gripperOn(params)) return { ok: false, why: "gripperOff" };
    // A servo gripper (GRIP_TYPE 1) needs an output set to Gripper.
    if (pv(params, "GRIP_TYPE") === 1 && !outputsWith(params, FN_GRIPPER).length) return { ok: false, why: "gripperNoOutput" };
    return { ok: true };
  };
  switch (method) {
    case "place":
    case "gripper":
      return gripper();
    case "winch": {
      if (!((pv(params, "WINCH_TYPE") ?? 0) > 0)) return { ok: false, why: "winchOff" };
      if (pv(params, "WINCH_TYPE") === 1 && !outputsWith(params, FN_WINCH).length) return { ok: false, why: "winchNoOutput" };
      return d.winch.gripper ? gripper() : { ok: true };
    }
    case "servo": {
      const fn = pv(params, `SERVO${d.servo.channel}_FUNCTION`);
      if (fn === undefined) return { ok: false, why: "servoMissing", n: d.servo.channel };
      if (fn !== 0) return { ok: false, why: "servoInUse", n: d.servo.channel, fn };
      return { ok: true };
    }
  }
}

export function winchTiming(params: Params): WinchTiming {
  const r = pv(params, "WINCH_RATE_MAX");
  const p = pv(params, "WINCH_POS_P");
  return { rateMax: r && r > 0 ? r : WINCH_DEFAULTS.rateMax, posP: p && p > 0 ? p : WINCH_DEFAULTS.posP };
}

/**
 * Seconds ArduCopter's winch takes to pay out (or wind in) `length` m in
 * position control: rate = clamp(error × WINCH_POS_P, ±WINCH_RATE_MAX), the
 * same law as AP_Winch_PWM::control_winch, until within 2 cm. Plus 3 s and
 * 20 % for the winch's acceleration limit and a real load (SITL: 6 m took
 * longer than the bare law). Whole seconds.
 */
export function winchSeconds(length: number, w: WinchTiming): number {
  const L = Math.abs(length);
  if (L <= 0.05) return 1;
  // The vehicle's own rate and gain, however small: a floor here would make the hold
  // shorter than the payout and open the hook early. winchTiming never passes 0.
  const r = w.rateMax > 0 ? w.rateMax : WINCH_DEFAULTS.rateMax;
  const p = w.posP > 0 ? w.posP : WINCH_DEFAULTS.posP;
  const knee = r / p; // error below which the rate drops off
  const fast = L > knee ? (L - knee) / r : 0;
  const slow = Math.log(Math.min(L, knee) / 0.02) / p;
  return Math.ceil((fast + Math.max(0, slow)) * 1.2 + 3);
}

// ------------------------------------------------------------------ items

function item(command: number, frame: number, p: [number, number, number, number], x = 0, y = 0, z = 0): MissionItem {
  return { seq: 0, frame, command, autocontinue: true, param1: p[0], param2: p[1], param3: p[2], param4: p[3], x, y, z };
}

const secs = (s: number) => Math.max(0, Math.min(65535, Math.ceil(s)));

/** The mission rows for one delivery. */
export function deliveryItems(d: Delivery, s: DeliverySettings, v: SurveyVehicle, w: WinchTiming = WINCH_DEFAULTS): MissionItem[] {
  const frame = framesFor(v).includes(s.frame) ? s.frame : FRAME_RELATIVE;
  const { lat, lon } = d.at;
  const wp = (z: number, hold = 0) => item(CMD.NAV_WAYPOINT, frame, [secs(hold), 0, 0, 0], lat, lon, z);
  const cruise = Math.max(1, d.cruiseAlt);
  const drop = Math.max(1, Math.min(d.dropAlt, cruise));
  const out: MissionItem[] = [wp(cruise)];
  switch (d.method) {
    case "place":
      // Flies to the point at the current height (the waypoint above), then descends. z is not used.
      out.push(item(CMD_PAYLOAD_PLACE, frame, [Math.max(0, d.maxDescent), 0, 0, 0], lat, lon, 0));
      break;
    case "gripper":
    case "servo":
      out.push(wp(drop, d.settle));
      out.push(
        d.method === "gripper"
          ? item(CMD_DO_GRIPPER, FRAME_MISSION, [1, GRIPPER_RELEASE, 0, 0])
          : item(CMD_DO_SET_SERVO, FRAME_MISSION, [d.servo.channel, d.servo.pwm, 0, 0]),
      );
      out.push(wp(drop, d.wait), wp(cruise));
      // Runs once the climb is done.
      if (d.method === "servo" && d.servo.closePwm !== null) out.push(item(CMD_DO_SET_SERVO, FRAME_MISSION, [d.servo.channel, d.servo.closePwm, 0, 0]));
      break;
    case "winch": {
      const len = Math.max(0.5, d.winch.length);
      const t = winchSeconds(len, w);
      // Settle, start lowering; hold while the line pays out; (open the gripper); wait; start winding in; hold while it comes in; climb.
      out.push(wp(drop, d.settle), item(CMD_DO_WINCH, FRAME_MISSION, [1, WINCH_RELATIVE_LENGTH, len, w.rateMax]));
      out.push(wp(drop, t));
      if (d.winch.gripper) out.push(item(CMD_DO_GRIPPER, FRAME_MISSION, [1, GRIPPER_RELEASE, 0, 0]));
      out.push(wp(drop, d.wait), item(CMD_DO_WINCH, FRAME_MISSION, [1, WINCH_RELATIVE_LENGTH, -len, w.rateMax]));
      out.push(wp(drop, t), wp(cruise));
      break;
    }
  }
  if (d.after === "rtl") out.push(item(CMD.NAV_RETURN_TO_LAUNCH, FRAME_MISSION, [0, 0, 0, 0]));
  return out;
}

/** Seconds spent at the point, from arriving overhead to leaving (place: unknown, it depends on the descent). */
export function hoverSeconds(d: Delivery, w: WinchTiming = WINCH_DEFAULTS): number | null {
  switch (d.method) {
    case "place":
      return null;
    case "gripper":
    case "servo":
      return secs(d.settle) + secs(d.wait);
    case "winch":
      return secs(d.settle) + 2 * winchSeconds(Math.max(0.5, d.winch.length), w) + secs(d.wait);
  }
}

export type DeliveryWarning = "lineShort" | "lowDrop" | "lowCruise" | "noMaxDescent";

/** Things worth a second look, for the card. */
export function deliveryWarnings(d: Delivery): DeliveryWarning[] {
  const out: DeliveryWarning[] = [];
  if (d.cruiseAlt < 10) out.push("lowCruise");
  if (d.method === "winch" && d.winch.length < d.dropAlt - 0.5) out.push("lineShort");
  if ((d.method === "gripper" || d.method === "servo") && d.dropAlt < 2) out.push("lowDrop");
  if (d.method === "place" && d.maxDescent <= 0) out.push("noMaxDescent");
  return out;
}

// ------------------------------------------------------------------ reading a mission

export interface FoundDelivery {
  start: number;
  count: number;
  delivery: Delivery;
  frame: number;
}

const same = (a: MissionItem, b: MissionItem) => a.x === b.x && a.y === b.y;
const isWp = (it: MissionItem | undefined): it is MissionItem => !!it && it.command === CMD.NAV_WAYPOINT && (it.x !== 0 || it.y !== 0);

/**
 * The delivery blocks in a mission (as deliveryItems writes them), so a
 * downloaded or opened plan can be edited. Each candidate is rebuilt from what
 * was read and only counts if the rebuilt rows match exactly.
 */
export function findDeliveries(mission: MissionItem[], w: WinchTiming = WINCH_DEFAULTS): FoundDelivery[] {
  const out: FoundDelivery[] = [];
  const v: SurveyVehicle = { firmware: "ardupilot", family: "multirotor", vtol: false };
  for (let i = 1; i < mission.length; i++) {
    const head = mission[i];
    if (!isWp(head)) continue;
    const next = mission[i + 1];
    if (!next) break;
    const base = defaultDelivery({ lat: head.x, lon: head.y }, "gripper", head.z);
    base.cruiseAlt = head.z;
    let guess: Delivery | null = null;
    if (next.command === CMD_PAYLOAD_PLACE && same(head, next)) {
      guess = { ...base, method: "place", maxDescent: next.param1 };
    } else if (isWp(next) && same(head, next)) {
      // head (cruise), next (settle hold), then the release or the winch.
      const third = mission[i + 2];
      const after = mission[i + 3];
      if (third?.command === CMD_DO_GRIPPER && isWp(after)) {
        guess = { ...base, method: "gripper", dropAlt: next.z, settle: next.param1, wait: after.param1 };
      } else if (third?.command === CMD_DO_SET_SERVO && isWp(after)) {
        const close = mission[i + 5]?.command === CMD_DO_SET_SERVO && mission[i + 5].param1 === third.param1 ? mission[i + 5].param2 : null;
        guess = { ...base, method: "servo", dropAlt: next.z, settle: next.param1, wait: after.param1, servo: { channel: third.param1, pwm: third.param2, closePwm: close } };
      } else if (third?.command === CMD_DO_WINCH) {
        const grip = mission[i + 4]?.command === CMD_DO_GRIPPER;
        const waitRow = mission[i + (grip ? 5 : 4)];
        guess = { ...base, method: "winch", dropAlt: next.z, settle: next.param1, wait: waitRow?.param1 ?? 0, winch: { length: third.param3, gripper: grip } };
      }
    }
    if (!guess) continue;
    const timing = guess.method === "winch" ? { ...w, rateMax: mission[i + 2].param4 || w.rateMax } : w;
    for (const after of ["rtl", "continue"] as const) {
      const d = { ...guess, after };
      const rows = deliveryItems(d, { frame: head.frame }, v, timing);
      const got = mission.slice(i, i + rows.length);
      // The winch holds follow the vehicle's winch parameters, which may have changed since: not compared.
      const timed = (k: number) => rows[k].command === CMD.NAV_WAYPOINT && rows[k - 1]?.command === CMD_DO_WINCH;
      if (got.length === rows.length && got.every((it, k) => sameRow(it, rows[k], timed(k)))) {
        out.push({ start: i, count: rows.length, delivery: d, frame: head.frame });
        i += rows.length - 1;
        break;
      }
    }
  }
  return out;
}

/**
 * The mission with every winch delivery rebuilt for this vehicle's winch
 * (`WINCH_RATE_MAX`, `WINCH_POS_P`): the holds while the line goes out and
 * comes in, and the rate in DO_WINCH. A delivery planned offline or for
 * another winch gets holds long enough for this one. `changed` counts the
 * deliveries whose rows differed.
 */
export function fitWinchHolds(mission: MissionItem[], w: WinchTiming): { mission: MissionItem[]; changed: number } {
  const v: SurveyVehicle = { firmware: "ardupilot", family: "multirotor", vtol: false };
  const found = findDeliveries(mission, w).filter((f) => f.delivery.method === "winch");
  if (!found.length) return { mission, changed: 0 };
  const out = mission.slice();
  let changed = 0;
  // From the end, so earlier starts stay valid while blocks are replaced.
  for (const f of found.reverse()) {
    const rows = deliveryItems(f.delivery, { frame: f.frame }, v, w);
    const old = out.slice(f.start, f.start + f.count);
    if (rows.length === old.length && rows.every((r, k) => sameRow(old[k], r))) continue;
    out.splice(f.start, f.count, ...rows.map((r, k) => ({ ...r, seq: old[k]?.seq ?? r.seq })));
    changed++;
  }
  if (!changed) return { mission, changed };
  return { mission: out.map((it, i) => ({ ...it, seq: i })), changed };
}

function sameRow(a: MissionItem, b: MissionItem, anyHold = false): boolean {
  // ArduPilot hands DO rows back in frame 0 (MAV_FRAME_GLOBAL) whatever was sent.
  const frameOk = a.frame === b.frame || (b.frame === FRAME_MISSION && a.frame === 0);
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  return a.command === b.command && frameOk && (anyHold || near(a.param1, b.param1)) && near(a.param2, b.param2) && near(a.param3, b.param3) && near(a.param4, b.param4) && near(a.x, b.x) && near(a.y, b.y) && near(a.z, b.z);
}

// ------------------------------------------------------------------ the rows as one delivery

/**
 * The deliveries in a mission, worked out once per mission array (the table,
 * every map and the card all ask for the same mission). Winch holds are not
 * compared (see findDeliveries), so the default timing finds every block.
 */
const blockCache = new WeakMap<MissionItem[], FoundDelivery[]>();
export function deliveryBlocks(mission: MissionItem[]): FoundDelivery[] {
  let got = blockCache.get(mission);
  if (!got) {
    got = findDeliveries(mission);
    blockCache.set(mission, got);
  }
  return got;
}

/** The delivery that row `i` belongs to, if any. */
export function blockAt(blocks: FoundDelivery[], i: number): FoundDelivery | undefined {
  return blocks.find((b) => i >= b.start && i < b.start + b.count);
}

/** Rows `sel` grown to whole deliveries: a delivery is picked, moved and deleted as one. */
export function withWholeBlocks(sel: number[], blocks: FoundDelivery[]): number[] {
  const out = new Set(sel);
  for (const i of sel) {
    const b = blockAt(blocks, i);
    if (b) for (let k = b.start; k < b.start + b.count; k++) out.add(k);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * A gap between rows (as moveRows takes it: rows before index `gap`) moved out
 * of any delivery it falls inside, to the nearer edge of it, so nothing is ever
 * dropped between a delivery's own rows.
 */
export function gapOutsideBlocks(gap: number, blocks: FoundDelivery[]): number {
  const b = blocks.find((x) => gap > x.start && gap < x.start + x.count);
  if (!b) return gap;
  return gap - b.start <= b.start + b.count - gap ? b.start : b.start + b.count;
}

/**
 * Move a selection one place up or down, jumping a whole delivery in its way.
 * Returns the gap for moveRows and the selection's new first row, or null at
 * the ends.
 */
export function nudgeTarget(sel: number[], d: -1 | 1, length: number, blocks: FoundDelivery[]): { to: number; first: number } | null {
  const sorted = [...sel].sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (d < 0) {
    const above = sorted[0] - 1;
    if (above < 1) return null;
    const b = blockAt(blocks, above);
    const to = b ? b.start : above;
    return { to, first: to };
  }
  const below = sorted[sorted.length - 1] + 1;
  if (below >= length) return null;
  const b = blockAt(blocks, below);
  const skip = b ? b.count : 1;
  return { to: below + skip, first: sorted[0] + skip };
}

/** The mission with delivery `f` moved to `at`: every row at its point goes along. */
export function moveDelivery(mission: MissionItem[], f: FoundDelivery, at: LatLon): MissionItem[] {
  const head = mission[f.start];
  if (!head) return mission;
  return mission.map((it, i) =>
    i >= f.start && i < f.start + f.count && (it.x !== 0 || it.y !== 0) && it.x === head.x && it.y === head.y ? { ...it, x: at.lat, y: at.lon } : it,
  );
}
