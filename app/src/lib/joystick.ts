// Joystick: types and calls for the core's joystick engine, the status store
// (top bar, palette) and the pure helpers the Joystick page uses.
import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./vehicleInvoke";
import { listen } from "@tauri-apps/api/event";
import { useMemo } from "react";
import { create } from "zustand";
import i18n from "../i18n";
import { inTauri, type VehicleCommands, type VehicleProfile } from "./core";
import { waitsForArming, type ArmIntent } from "./armIntent";
import { openArmFirst } from "./armFirst";
import { errorText } from "./actions";
import { useApp } from "./store";
import { paramValue } from "./paramNames";
import { useFleet, vehicleName } from "./fleet";
import { modeLabelOf } from "./modeLabel";
import { arrow } from "./bidi";

export const CHANNELS = 18;

export type OutputMode = "auto" | "rc_override" | "manual_control";
export type FocusPolicy = "neutral" | "hold" | "release";
export type StopReason = "user" | "button" | "device_lost" | "link_lost" | "vehicle_changed" | "replay" | "shutdown";

/** Why the joystick, moved to a newly active vehicle, doesn't drive it yet. */
export interface JoyWait {
  code: "armed_needs_confirm" | "sticks_off" | "params_loading" | "throttle_high" | "unsupported_vehicle" | "my_gcs" | string;
  detail?: number | null;
}

export type Source =
  | { type: "none" }
  | { type: "axis"; input: string }
  | { type: "buttons"; up: string | null; down: string | null; latch: boolean };

export interface ChannelMap {
  source: Source;
  reverse: boolean;
  expo: number;
  deadzone: number;
  min: number;
  max: number;
  vehicle_range: boolean;
}

export interface AxisCal {
  min: number;
  center: number;
  max: number;
}

export type Action =
  | { type: "none" }
  | { type: "mode"; mode: string }
  | { type: "arm" }
  | { type: "disarm" }
  | { type: "rtl" }
  | { type: "land" }
  | { type: "start_mission" }
  | { type: "relay"; relay: number; on: boolean }
  | { type: "relay_toggle"; relay: number }
  | { type: "relay_repeat"; relay: number; count: number; period_s: number }
  | { type: "servo"; servo: number; pwm: number }
  | { type: "servo_hold"; servo: number; pwm: number; release_pwm: number }
  | { type: "servo_repeat"; servo: number; pwm: number; count: number; period_s: number }
  | { type: "camera_trigger" }
  | { type: "gimbal_mode"; mode: number }
  | { type: "gimbal_center" }
  | { type: "gimbal_nadir" }
  | { type: "gimbal_retract" }
  | { type: "video_toggle" }
  | { type: "zoom_in" }
  | { type: "zoom_out" }
  | { type: "disable_joystick" };

/** Gimbal pitch and yaw from two axes, as rates (full deflection = `rate` °/s). */
export interface GimbalSticks {
  pitch: string | null;
  yaw: string | null;
  reverse_pitch: boolean;
  reverse_yaw: boolean;
  rate: number;
  deadzone: number;
}

export const DEFAULT_GIMBAL_STICKS: GimbalSticks = { pitch: null, yaw: null, reverse_pitch: false, reverse_yaw: false, rate: 60, deadzone: 0.08 };

/** Axes that drive an RC channel too: a gimbal axis there moves both. */
export function gimbalAxisClash(p: Profile): string[] {
  const g = p.gimbal ?? DEFAULT_GIMBAL_STICKS;
  const used = new Set(p.channels.flatMap((c) => (c.source.type === "axis" ? [c.source.input] : [])));
  return [g.pitch, g.yaw].filter((a): a is string => !!a && used.has(a));
}

export type ActionType = Action["type"];

export interface ButtonBinding {
  input: string;
  action: Action;
  hold_ms: number;
}

export interface Profile {
  name: string;
  output: OutputMode;
  rate_hz: number;
  channels: ChannelMap[];
  cal: Record<string, AxisCal>;
  buttons: ButtonBinding[];
  elevons: boolean;
  focus: FocusPolicy;
  loss_mode: string;
  axes: string[];
  button_ids: string[];
  /** Absent in profiles saved before gimbal axes existed. */
  gimbal?: GimbalSticks;
}

export interface JoyStatus {
  enabled: boolean;
  device: string | null;
  device_name: string | null;
  connected: boolean;
  output: OutputMode | null;
  focus_paused: boolean;
  stopped: StopReason | null;
  error: string | null;
  /** System id of the vehicle the joystick drives (or waits to drive). Absent from older cores. */
  vehicle?: number | null;
  /** Set while on but waiting before driving the vehicle it moved to. */
  waiting?: JoyWait | null;
}

export interface InputView {
  id: string;
  label: string;
  value: number;
}

export interface DeviceView {
  key: string;
  name: string;
  connected: boolean;
  has_profile: boolean;
}

export interface JoyLive {
  status: JoyStatus;
  devices: DeviceView[];
  axes: InputView[];
  buttons: InputView[];
  norm: (number | null)[];
  pwm: (number | null)[];
  range: [number, number][];
  /** 0-based channels of roll, pitch, throttle, yaw. */
  roles: [number, number, number, number];
}

export type JoyEvent =
  | ({ type: "status" } & JoyStatus)
  | { type: "action"; action: Action; ok: boolean; code: string | null; detail?: string | string[] | null };

export const joy = {
  status: () => invoke<JoyStatus>("joy_status"),
  profile: (key: string) => invoke<Profile>("joy_profile", { key }),
  setProfile: (key: string, profile: Profile) => invoke<void>("joy_set_profile", { key, profile }),
  deleteProfile: (key: string) => invoke<void>("joy_delete_profile", { key }),
  select: (key: string | null) => invoke<void>("joy_select", { key }),
  enable: (armedOk: boolean) => invoke<void>("joy_enable", { armedOk }),
  disable: () => invoke<void>("joy_disable"),
  /** Confirm taking over armed vehicle `sysid` the joystick waits for; refused if it now waits for another. */
  takeOver: (sysid: number) => invoke<void>("joy_take_over", { sysid }),
  /** Feed the on-screen sticks: left x, left y, right x, right y (up +1); null hides them. */
  virtual: (sticks: [number, number, number, number] | null) => invoke<void>("joy_virtual", { sticks }),
  virtualEnable: (armedOk: boolean) => invoke<void>("joy_virtual_enable", { armedOk }),
  /** Live values about 30 times a second until `unsubscribe`. */
  subscribe: (cb: (l: JoyLive) => void) => {
    const ch = new Channel<JoyLive>();
    ch.onmessage = cb;
    return invoke<void>("joy_subscribe", { channel: ch });
  },
  unsubscribe: () => invoke<void>("joy_unsubscribe"),
};

// ---------------------------------------------------------------- status store

interface JoyStore {
  status: JoyStatus | null;
  /** Set when enabling needs confirmation because the vehicle is armed: for a device or the on-screen sticks. */
  confirmArmed: false | "device" | "virtual";
}

export const VIRTUAL_KEY = "virtual";

export const useJoy = create<JoyStore>(() => ({ status: null, confirmArmed: false }));

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });

let bridged = false;

/** What arming would start after a joystick button's action, when the vehicle is disarmed; else null. */
export function joyArmIntent(a: Action, ok: boolean, code: string | null, cmds: VehicleCommands | null | undefined, armed: boolean | null): ArmIntent | null {
  if (armed !== false) return null;
  // The engine doesn't send these while disarmed: it answers `not_armed`.
  if (a.type === "mode") return ok || code === "not_armed" ? waitsForArming(cmds, a.mode) : null;
  if (a.type === "start_mission") return ok || code === "not_armed" ? "mission" : null;
  return null;
}

/** Follow the engine's status and report stops and failed button actions. Call once. */
export async function startJoyBridge() {
  if (bridged || !inTauri) return;
  bridged = true;
  await listen<JoyEvent>("joystick", ({ payload: e }) => {
    const app = useApp.getState();
    if (e.type === "status") {
      const { type: _type, ...status } = e;
      const was = useJoy.getState().status;
      useJoy.setState({ status });
      if (was?.enabled && !status.enabled && status.stopped && status.stopped !== "user" && status.stopped !== "shutdown") {
        app.toast(status.stopped === "button" ? "warn" : "error", t(`joystick.stopped.${status.stopped}`));
      }
      if (!was?.enabled && status.enabled) app.toast("ok", t("joystick.started"));
      const note = handoverNote(was, status);
      if (note) app.toast(note.tone, note.text);
    } else {
      // A button that set TAKEOFF/AUTO/MISSION, or started the mission, on a
      // disarmed vehicle: the same "Needs arming first" dialog as everywhere.
      const intent = joyArmIntent(e.action, e.ok, e.code, app.profile?.commands, app.t ? app.t.armed : null);
      if (intent) openArmFirst({ intent, mode: e.action.type === "mode" ? e.action.mode : undefined });
      else if (!e.ok) app.toast("error", `${actionLabel(e.action)}: ${errorText({ code: e.code ?? "io", detail: e.detail })}`);
    }
  });
  try {
    useJoy.setState({ status: await joy.status() });
  } catch {
    /* not available */
  }
}

/** Why the joystick waits before driving `vehicle`, as a short phrase. */
export function joyWaitText(w: JoyWait, vehicle: number | null | undefined): string {
  const name = vehicle ? vehicleName(vehicle) : t("fleet.vehicle");
  return t(`joystick.wait.${w.code}`, { name, id: w.detail ?? "?", defaultValue: t("joystick.wait.other") });
}

/**
 * What to tell the user when the joystick moved to another vehicle (the active
 * vehicle changed) or, after waiting, started driving it. Null when nothing
 * changed. `armedOf` says whether a fleet vehicle is armed.
 */
export function handoverNote(
  was: JoyStatus | null | undefined,
  now: JoyStatus,
  armedOf: (sysid: number) => boolean = (id) => !!useFleet.getState().vehicles.find((v) => v.sysid === id)?.armed,
): { tone: "ok" | "warn"; text: string } | null {
  if (!was?.enabled || !now.enabled || !now.vehicle) return null;
  const name = vehicleName(now.vehicle);
  if (was.vehicle && was.vehicle !== now.vehicle) {
    // The one it left goes back to its RC transmitter: worth saying when it is flying.
    const left = !was.waiting && armedOf(was.vehicle) ? ` ${t("joystick.handover.left", { name: vehicleName(was.vehicle) })}` : "";
    const text = now.waiting
      ? t("joystick.handover.waiting", { name, why: joyWaitText(now.waiting, now.vehicle) })
      : t("joystick.handover.now", { name });
    return { tone: now.waiting || left ? "warn" : "ok", text: text + left };
  }
  if (was.vehicle === now.vehicle && was.waiting && !now.waiting) return { tone: "ok", text: t("joystick.handover.now", { name }) };
  return null;
}

/** Confirm taking over the armed vehicle the joystick waits for (the one the slide was shown for). */
export async function joyTakeOver(sysid: number) {
  try {
    await joy.takeOver(sysid);
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
}

/**
 * Forget what was set up for a connected device, and give back its defaults.
 * The engine fills those in the next time it looks at the device; until then
 * the profile is empty, without a name.
 */
export async function resetProfile(key: string): Promise<Profile> {
  await joy.deleteProfile(key);
  let p = await joy.profile(key);
  for (let i = 0; !p.name && i < 20; i++) {
    await new Promise((r) => setTimeout(r, 50));
    p = await joy.profile(key);
  }
  return p;
}

/** Enable (the selected device, or the on-screen sticks), or ask for confirmation first when the vehicle is armed. */
export async function joyEnable(armedOk = false, onScreen = false): Promise<boolean> {
  try {
    await (onScreen ? joy.virtualEnable(armedOk) : joy.enable(armedOk));
    useJoy.setState({ confirmArmed: false });
    return true;
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === "armed_needs_confirm") {
      useJoy.setState({ confirmArmed: onScreen ? "virtual" : "device" });
    } else if (code === "sticks_off") {
      const why = joyWaitText({ code }, useApp.getState().t?.sysid);
      useApp.getState().toast("warn", why.charAt(0).toUpperCase() + why.slice(1));
    } else {
      useApp.getState().toast("error", errorText(e));
    }
    return false;
  }
}

export async function joyToggle() {
  if (useJoy.getState().status?.enabled) await joy.disable();
  else await joyEnable();
}

// ---------------------------------------------------------------- pure helpers

/**
 * ArduPilot modes in which the autopilot flies itself: RC override still
 * arrives (the vehicle's RC channels follow the sticks) but the stick input is
 * ignored, or with ArduPlane's stick mixing only nudges it. Seen in the field
 * as "the joystick does nothing" (Plane in GUIDED, RTL or TAKEOFF after Fly to
 * / Return). ArduSub's SURFACE is left out: it still steers forward and sideways.
 */
const AP_SELF_FLYING: Record<"copter" | "plane" | "rover" | "sub", readonly string[]> = {
  copter: ["AUTO", "GUIDED", "GUIDED_NOGPS", "RTL", "SMART_RTL", "AUTO_RTL", "BRAKE", "THROW", "AVOID_ADSB", "FOLLOW", "AUTOROTATE"],
  plane: ["AUTO", "GUIDED", "RTL", "LOITER", "CIRCLE", "TAKEOFF", "AVOID_ADSB", "THERMAL", "QLAND", "QRTL", "LOITER_ALT_QLAND"],
  rover: ["AUTO", "GUIDED", "RTL", "SMART_RTL", "HOLD", "LOITER", "FOLLOW", "DOCK", "CIRCLE"],
  sub: ["AUTO", "GUIDED", "CIRCLE", "MOTOR_DETECT"],
};

/** ArduPlane's VTOL modes (the core's QUADPLANE_HOVER_MODES): known from the name, before Q_ENABLE loads. */
const PLANE_HOVER_MODES: readonly string[] = ["QSTABILIZE", "QHOVER", "QLOITER", "QLAND", "QRTL", "QAUTOTUNE", "QACRO", "LOITER_ALT_QLAND"];

/** Modes to fly with the sticks instead, best first. */
const AP_STICK_MODES: Record<"copter" | "plane" | "planeHover" | "rover" | "sub", readonly string[]> = {
  copter: ["LOITER", "ALT_HOLD", "STABILIZE"],
  plane: ["FBWA", "CRUISE", "MANUAL"],
  planeHover: ["QLOITER", "QHOVER", "QSTABILIZE"],
  rover: ["MANUAL", "STEERING", "ACRO"],
  sub: ["MANUAL", "STABILIZE", "ALT_HOLD"],
};

/** How the sticks are sent (the core's `resolve_output`): Auto is MANUAL_CONTROL for PX4 and ArduSub, RC override otherwise. */
export const joyOutput = (o: OutputMode, fw: string | null | undefined, cls: string | null | undefined): Exclude<OutputMode, "auto"> =>
  o !== "auto" ? o : fw === "px4" || cls === "sub" ? "manual_control" : "rc_override";

/**
 * Whether an ArduPilot vehicle takes RC override and MANUAL_CONTROL from the ground station with
 * system ID `ours`: `id` is its SYSID_MYGCS, and `hi` the end of the range
 * that 4.7 can take (MAV_GCS_SYSID_HI).
 */
export const takesSticksFrom = (ours: number, id: number, hi = 0) => ours === id || (hi >= id && ours >= id && ours <= hi);

/**
 * Whether the vehicle's flight mode ignores the joystick's sticks, and which
 * of its modes would take them. `nudge`: a fixed-wing auto mode with
 * STICK_MIXING on (its default), where the sticks only nudge the autopilot.
 * `stickMixing` is ArduPlane's STICK_MIXING (unknown counts as its default,
 * on). Null when the sticks fly it (or it can't be told: PX4 hands over to
 * Position mode by itself when the sticks move).
 */
export function sticksIgnored(
  p: Pick<VehicleProfile, "kind" | "modes"> | null | undefined,
  mode: string | null | undefined,
  stickMixing?: number,
): { mode: string; use: string[]; nudge: boolean } | null {
  if (!p || !mode || p.kind.firmware !== "ardupilot") return null;
  const cls = p.kind.class === "boat" ? "rover" : p.kind.class;
  if (cls === "other") return null;
  if (!AP_SELF_FLYING[cls].includes(mode)) return null;
  const hover = cls === "plane" && PLANE_HOVER_MODES.includes(mode);
  // STICK_MIXING: 0 off, 1 FBW, 2 direct (old), 3 VTOL yaw only.
  const nudge = cls === "plane" && !hover && (stickMixing === undefined || stickMixing === 1 || stickMixing === 2);
  const offered = new Set(p.modes.map((m) => m.name));
  const use = AP_STICK_MODES[hover ? "planeHover" : cls].filter((m) => offered.has(m));
  return { mode, use, nudge };
}

/** "Axis 3" / "Button 7", with the system's name when it has one. */
export function inputLabel(id: string, p: Pick<Profile, "axes" | "button_ids">, sysLabel?: string): string {
  const dir = id.endsWith("+") ? "+" : id.endsWith("-") ? "−" : "";
  const base = dir ? id.slice(0, -1) : id;
  const isAxis = base.startsWith("a");
  const list = isAxis ? p.axes : p.button_ids;
  const i = list.indexOf(base);
  const n = i >= 0 ? i + 1 : Number(base.slice(1));
  const name = t(isAxis ? "joystick.axisN" : "joystick.buttonN", { n });
  return `${name}${dir}${sysLabel ? ` · ${sysLabel}` : ""}`;
}

/**
 * Detect: which axis moved most from where it was when Detect was pressed.
 * Needs a clear movement (half the travel) so noise never picks an axis.
 */
export function detectAxis(baseline: Record<string, number>, now: InputView[], threshold = 0.5): string | null {
  let best: string | null = null;
  let most = threshold;
  for (const a of now) {
    const d = Math.abs(a.value - (baseline[a.id] ?? a.value));
    if (d > most) {
      most = d;
      best = a.id;
    }
  }
  return best;
}

/** Detect for button bindings: a newly pressed button, or an axis pushed to one end (a hat). */
export function detectButton(baseline: Record<string, number>, buttons: InputView[], axes: InputView[]): string | null {
  for (const b of buttons) if (b.value > 0.5 && (baseline[b.id] ?? 0) <= 0.5) return b.id;
  for (const a of axes) {
    const was = baseline[a.id] ?? 0;
    if (Math.abs(was) < 0.5 && Math.abs(a.value) > 0.8) return `${a.id}${a.value > 0 ? "+" : "-"}`;
  }
  return null;
}

/** Widen each axis' captured travel with the current values. */
export function captureTravel(cal: Record<string, AxisCal>, axes: InputView[]): Record<string, AxisCal> {
  const out = { ...cal };
  for (const a of axes) {
    const c = out[a.id];
    out[a.id] = c ? { ...c, min: Math.min(c.min, a.value), max: Math.max(c.max, a.value) } : { min: a.value, center: a.value, max: a.value };
  }
  return out;
}

/**
 * Finish a calibration: centres from where the axes rest now; axes that barely
 * moved keep their old calibration. An axis resting at one end (a throttle
 * slider) gets its centre at the middle of its travel.
 */
export function finishCal(old: Record<string, AxisCal>, travel: Record<string, AxisCal>, rest: InputView[]): Record<string, AxisCal> {
  const out = { ...old };
  for (const a of rest) {
    const c = travel[a.id];
    if (!c || c.max - c.min < 0.3) continue;
    const span = c.max - c.min;
    const atEnd = a.value - c.min < span * 0.15 || c.max - a.value < span * 0.15;
    out[a.id] = { min: c.min, max: c.max, center: atEnd ? (c.min + c.max) / 2 : a.value };
  }
  return out;
}

export function defaultAction(type: ActionType, modes: string[]): Action {
  switch (type) {
    case "mode":
      return { type, mode: modes.find((m) => m === "LOITER" || m === "POSCTL") ?? modes[0] ?? "" };
    case "relay":
      return { type, relay: 0, on: true };
    case "relay_toggle":
      return { type, relay: 0 };
    case "relay_repeat":
      return { type, relay: 0, count: 3, period_s: 1 };
    case "servo":
      return { type, servo: 9, pwm: 1900 };
    case "servo_hold":
      return { type, servo: 9, pwm: 1900, release_pwm: 1100 };
    case "servo_repeat":
      return { type, servo: 9, pwm: 1900, count: 3, period_s: 1 };
    case "gimbal_mode":
      return { type, mode: 1 };
    default:
      return { type } as Action;
  }
}

/** Hold time an action gets by default (arming and disarming need a deliberate hold). */
export const defaultHold = (type: ActionType) => (type === "arm" || type === "disarm" ? 1000 : 0);

export const ACTION_TYPES: ActionType[] = [
  "none",
  "mode",
  "arm",
  "disarm",
  "rtl",
  "land",
  "start_mission",
  "relay",
  "relay_toggle",
  "relay_repeat",
  "servo",
  "servo_hold",
  "servo_repeat",
  "camera_trigger",
  "video_toggle",
  "zoom_in",
  "zoom_out",
  "gimbal_center",
  "gimbal_nadir",
  "gimbal_retract",
  "gimbal_mode",
  "disable_joystick",
];

export function actionLabel(a: Action): string {
  const base = t(`joystick.action.${a.type}`);
  switch (a.type) {
    case "mode":
      return `${base} ${modeLabelOf(a.mode)}`;
    case "relay":
      // Stored 0-based (the command's instance), shown 1-based like RELAY1.
      return `${base} ${a.relay + 1} ${a.on ? t("joystick.on") : t("joystick.off")}`;
    case "relay_toggle":
    case "relay_repeat":
      return `${base} ${a.relay + 1}`;
    case "servo":
    case "servo_hold":
    case "servo_repeat":
      return `${base} ${a.servo} ${arrow()} ${a.pwm}`;
    default:
      return base;
  }
}

// ---------------------------------------------------------------- on-screen sticks

/** RC transmitter stick modes. Mode 2 (left: throttle and yaw) is the default. */
export type StickMode = 1 | 2 | 3 | 4;
export const STICK_MODES: StickMode[] = [1, 2, 3, 4];

/** The on-screen sticks' axes: left x, left y, right x, right y (up is +1). */
export const VIRTUAL_AXES = ["a0", "a1", "a2", "a3"] as const;
/** The names the core gives them, for when the sticks are not shown. */
export const VIRTUAL_AXIS_LABELS: Record<string, string> = { a0: "LeftStickX", a1: "LeftStickY", a2: "RightStickX", a3: "RightStickY" };

/** Axis for roll, pitch, throttle and yaw in each mode. */
const MODE_AXES: Record<StickMode, [string, string, string, string]> = {
  1: ["a2", "a1", "a3", "a0"],
  2: ["a2", "a3", "a1", "a0"],
  3: ["a0", "a1", "a3", "a2"],
  4: ["a0", "a3", "a1", "a2"],
};

/** 0-based channels of roll, pitch, throttle and yaw, as the core's `roles`. */
export type Roles = readonly [number, number, number, number];
/** Channels 1-4: MANUAL_CONTROL, and RC override on a vehicle with the default RCMAP. */
export const DEFAULT_ROLES: Roles = [0, 1, 2, 3];

/**
 * The channels the core sends roll, pitch, throttle and yaw on, like the
 * engine: with RC override on ArduPilot they follow RCMAP_*; MANUAL_CONTROL
 * (PX4, ArduSub, or chosen) always uses the first four.
 */
export function stickRoles(output: OutputMode, firmware: string | null | undefined, cls: string | null | undefined, rcmap: (number | undefined)[]): Roles {
  if (joyOutput(output, firmware, cls) === "manual_control" || firmware !== "ardupilot") return DEFAULT_ROLES;
  const ch = (v: number | undefined, d: number) => (v !== undefined && v >= 1 && v <= CHANNELS ? Math.round(v) - 1 : d);
  return [ch(rcmap[0], 0), ch(rcmap[1], 1), ch(rcmap[2], 2), ch(rcmap[3], 3)];
}

/** `stickRoles` for the connected vehicle and the profile's output. */
export function useStickRoles(output: OutputMode | undefined): Roles {
  const key = useApp((s) => {
    const fw = s.t?.firmware;
    const rcmap = ["RCMAP_ROLL", "RCMAP_PITCH", "RCMAP_THROTTLE", "RCMAP_YAW"].map((n) => paramValue(s.params, n, fw));
    return stickRoles(output ?? "auto", fw, s.t?.class, rcmap).join(",");
  });
  return useMemo(() => key.split(",").map(Number) as unknown as Roles, [key]);
}

const axisOf = (c: ChannelMap | undefined) => (c?.source.type === "axis" ? c.source.input : null);

/** The stick mode the on-screen profile is in, or null when it was mapped some other way. */
export function stickMode(p: Profile, roles: Roles = DEFAULT_ROLES): StickMode | null {
  const now = roles.map((ch) => axisOf(p.channels[ch]));
  return STICK_MODES.find((m) => MODE_AXES[m].every((a, i) => now[i] === a)) ?? null;
}

/**
 * The profile with roll, pitch, throttle and yaw moved to the sticks of `mode`.
 * Reverse, expo and ranges stay with their channel. Any other channel that was
 * fed by one of the four stick axes loses it, so a stick never drives two.
 */
export function withStickMode(p: Profile, mode: StickMode, roles: Roles = DEFAULT_ROLES): Profile {
  const axes = MODE_AXES[mode];
  const channels = p.channels.map((c, ch) => {
    const role = roles.indexOf(ch);
    if (role >= 0) return { ...c, source: { type: "axis", input: axes[role] } as Source };
    const a = axisOf(c);
    return a && (VIRTUAL_AXES as readonly string[]).includes(a) ? { ...c, source: { type: "none" } as Source } : c;
  });
  return { ...p, channels };
}

export type StickRole = "roll" | "pitch" | "throttle" | "yaw";
const ROLE_NAMES: StickRole[] = ["roll", "pitch", "throttle", "yaw"];

/** What each on-screen stick axis drives: a role, "chN" (1-based) for another channel, or null. */
export function stickAxisUse(p: Profile, axis: string, roles: Roles = DEFAULT_ROLES): StickRole | `ch${number}` | null {
  const ch = p.channels.findIndex((c) => axisOf(c) === axis);
  if (ch < 0) return null;
  const role = roles.indexOf(ch);
  return role >= 0 ? ROLE_NAMES[role] : `ch${ch + 1}`;
}

/** The stick whose up and down is the throttle, if either is. */
export function throttleStick(p: Profile, roles: Roles = DEFAULT_ROLES): "left" | "right" | null {
  const a = axisOf(p.channels[roles[2]]);
  return a === "a1" ? "left" : a === "a3" ? "right" : null;
}
