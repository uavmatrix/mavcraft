// Which drawing the Joystick page shows for a device, and which of the
// device's inputs sits on which part of that drawing. Pure, so it is tested
// without a device. A device we don't recognise gets the plain layout, built
// from the inputs it really reports, never a picture of something else.
import type { AxisCal, InputView, Profile } from "./joystick";

export type Drawing = "gamepad" | "flightstick" | "transmitter" | "plain";
/** What the page shows: a drawing, or the table of every input ("list"). */
export type JoyView = Drawing | "list";
export const JOY_VIEWS: JoyView[] = ["gamepad", "flightstick", "transmitter", "plain", "list"];

// RC transmitters in USB joystick mode (EdgeTX, OpenTX, Ethos and the radios that run them).
const TRANSMITTER =
  /\b(edgetx|opentx|ethos|radiomaster|jumper|frsky|taranis|horus|tx16s?|tx12|tx15|zorro|boxer|literadio|flysky|fs-?i6x?|spektrum|expresslrs|elrs|crossfire|betafpv)\b/i;
// Flight sticks, HOTAS and their throttles.
const FLIGHT_STICK =
  /(hotas|flight ?stick|extreme ?3d|t\.?16000|t\.?flight|\bx5[256]\b|warthog|vkb|gladiator|virpil|\bvpc\b|winwing|saitek|fighterstick|sidewinder|thrustmaster|attack ?3|cyborg|g940)/i;
const GAMEPAD = /(xbox|xinput|gamepad|game ?pad|dualshock|dualsense|playstation|\bps[345]\b|joy-?con|8bitdo|nintendo|switch pro)/i;
const FACE = ["South", "East", "West", "North"];

/** The drawing that fits a device, from its name and the names its inputs report. */
export function detectDrawing(name: string, axes: Pick<InputView, "label">[], buttons: Pick<InputView, "label">[]): Drawing {
  if (TRANSMITTER.test(name)) return "transmitter";
  const labels = new Set(buttons.map((b) => b.label));
  const sticks = new Set(axes.map((a) => a.label));
  // The gamepad drawing places inputs by their gamepad names; a pad read
  // without them (Windows raw HID gives X, Y and unnamed buttons) would come
  // out nearly empty, so it gets the plain layout instead.
  const padNames = FACE.filter((f) => labels.has(f)).length >= 2 || sticks.has("LeftStickX");
  if (FLIGHT_STICK.test(name) && !GAMEPAD.test(name)) return "flightstick";
  if (padNames && (GAMEPAD.test(name) || (FACE.every((f) => labels.has(f)) && sticks.has("LeftStickX") && sticks.has("RightStickX")))) return "gamepad";
  if (FLIGHT_STICK.test(name)) return "flightstick";
  return "plain";
}

type In = Pick<InputView, "id" | "label">;

/** Where a device's inputs sit on a drawing: part name to input id, plus what has no place. */
export interface PartMap {
  parts: Record<string, string>;
  /** Flight stick base buttons, in order. */
  base: string[];
  /** Inputs the drawing has no place for: shown as chips under it. */
  extra: string[];
}

const HAT_X = ["DPadX", "HatX"];
const HAT_Y = ["DPadY", "HatY"];

/** Hat directions as bindable ids: an axis with +/- (up and right are +). */
function hatParts(axes: In[], parts: Record<string, string>, names: [string, string, string, string]) {
  const x = axes.find((a) => HAT_X.includes(a.label));
  const y = axes.find((a) => HAT_Y.includes(a.label));
  if (y) {
    parts[names[0]] ??= `${y.id}+`;
    parts[names[2]] ??= `${y.id}-`;
  }
  if (x) {
    parts[names[1]] ??= `${x.id}+`;
    parts[names[3]] ??= `${x.id}-`;
  }
}

function finish(parts: Record<string, string>, axes: In[], buttons: In[], base: string[] = []): PartMap {
  const used = new Set([...Object.values(parts).map((v) => v.replace(/[+-]$/, "")), ...base]);
  const extra = [...axes, ...buttons].map((i) => i.id).filter((id) => !used.has(id));
  return { parts, base, extra };
}

const GAMEPAD_BUTTONS: Record<string, string> = {
  South: "a",
  East: "b",
  West: "x",
  North: "y",
  LeftTrigger: "lb",
  RightTrigger: "rb",
  LeftTrigger2: "lt",
  RightTrigger2: "rt",
  Select: "back",
  Start: "start",
  Mode: "guide",
  LeftThumb: "lsb",
  RightThumb: "rsb",
  DPadUp: "du",
  DPadRight: "dr",
  DPadDown: "dd",
  DPadLeft: "dl",
};
const GAMEPAD_AXES: Record<string, string> = { LeftStickX: "lsX", LeftStickY: "lsY", RightStickX: "rsX", RightStickY: "rsY", LeftZ: "lt", RightZ: "rt" };

/** Gamepad: by the names the system gives (South is A on an Xbox pad, Cross on PlayStation). */
function gamepadParts(axes: In[], buttons: In[]): PartMap {
  const parts: Record<string, string> = {};
  // A trigger the system reports as a button wins: it can be bound to an action.
  for (const b of buttons) {
    const p = GAMEPAD_BUTTONS[b.label];
    if (p) parts[p] ??= b.id;
  }
  for (const a of axes) {
    const p = GAMEPAD_AXES[a.label];
    if (p) parts[p] ??= a.id;
  }
  hatParts(axes, parts, ["du", "dr", "dd", "dl"]);
  return finish(parts, axes, buttons);
}

const pick = (axes: In[], taken: Set<string>, labels: string[]) => {
  for (const l of labels) {
    const a = axes.find((x) => x.label === l && !taken.has(x.id));
    if (a) {
      taken.add(a.id);
      return a.id;
    }
  }
  return undefined;
};

/** Flight stick: X/Y on the grip, twist for yaw, a slider or Z as throttle, the first button the trigger. */
function flightStickParts(axes: In[], buttons: In[]): PartMap {
  const parts: Record<string, string> = {};
  const taken = new Set<string>();
  const hats = axes.filter((a) => HAT_X.includes(a.label) || HAT_Y.includes(a.label));
  const plain = axes.filter((a) => !hats.includes(a));
  const set = (part: string, id: string | undefined) => id && (parts[part] = id);
  set("fx", pick(plain, taken, ["X", "LeftStickX"]));
  set("fy", pick(plain, taken, ["Y", "LeftStickY"]));
  set("twist", pick(plain, taken, ["Rz", "RightZ", "Rudder", "RightStickX"]));
  set("throttle", pick(plain, taken, ["Slider", "Throttle", "Z", "LeftZ", "Dial", "Accelerator"]));
  // Unnamed axes (some systems give none) fill the parts in order.
  const free = plain.filter((a) => !taken.has(a.id));
  for (const part of ["fx", "fy", "twist", "throttle"]) if (!parts[part] && free.length) parts[part] = free.shift()!.id;
  hatParts(axes, parts, ["hu", "hr", "hd", "hl"]);
  buttons.slice(0, 6).forEach((b, i) => (parts[i === 0 ? "trigger" : `b${i + 1}`] = b.id));
  return finish(parts, axes, buttons, buttons.slice(6, 18).map((b) => b.id));
}

/**
 * RC transmitter: the radio sends its first channels as axes, usually AETR
 * (aileron = right stick sideways, elevator, throttle, rudder), then pots and
 * sliders; switches arrive as buttons.
 */
function transmitterParts(axes: In[], buttons: In[]): PartMap {
  const parts: Record<string, string> = {};
  const plain = axes.filter((a) => !HAT_X.includes(a.label) && !HAT_Y.includes(a.label));
  ["rsX", "rsY", "lsY", "lsX", "k1", "k2", "sl1", "sl2"].forEach((p, i) => plain[i] && (parts[p] = plain[i].id));
  buttons.slice(0, 8).forEach((b, i) => (parts[`sw${i + 1}`] = b.id));
  return finish(parts, axes, buttons);
}

export function partsFor(d: Drawing, axes: In[], buttons: In[]): PartMap {
  switch (d) {
    case "gamepad":
      return gamepadParts(axes, buttons);
    case "flightstick":
      return flightStickParts(axes, buttons);
    case "transmitter":
      return transmitterParts(axes, buttons);
    default:
      return { parts: {}, base: [], extra: [...axes, ...buttons].map((i) => i.id) };
  }
}

// ---------------------------------------------------------------- what an input does

/** The channel (0-based) an axis drives, or -1. */
export const channelOfAxis = (p: Profile, axis: string) => p.channels.findIndex((c) => c.source.type === "axis" && c.source.input === axis);

/** Channels a button (or hat direction) moves up or down. */
export function channelButtonUses(p: Profile, id: string): { ch: number; dir: "up" | "down" }[] {
  const out: { ch: number; dir: "up" | "down" }[] = [];
  p.channels.forEach((c, ch) => {
    if (c.source.type !== "buttons") return;
    if (c.source.up === id) out.push({ ch, dir: "up" });
    if (c.source.down === id) out.push({ ch, dir: "down" });
  });
  return out;
}

/** Gimbal axis this input moves, if any. */
export function gimbalUse(p: Profile, axis: string): "pitch" | "yaw" | null {
  if (p.gimbal?.pitch === axis) return "pitch";
  if (p.gimbal?.yaw === axis) return "yaw";
  return null;
}

/**
 * Make `axis` drive `target`: a 0-based channel, a gimbal axis, or nothing.
 * Any other channel or gimbal axis it drove lets go of it; the target keeps
 * its reverse, expo and deadzone.
 */
export function setAxisTarget(p: Profile, axis: string, target: number | "pitch" | "yaw" | null): Profile {
  const channels = p.channels.map((c, i) => {
    if (i === target) return { ...c, source: { type: "axis" as const, input: axis } };
    return c.source.type === "axis" && c.source.input === axis ? { ...c, source: { type: "none" as const } } : c;
  });
  const g = p.gimbal;
  let gimbal = g;
  if (g) {
    gimbal = { ...g, pitch: g.pitch === axis ? null : g.pitch, yaw: g.yaw === axis ? null : g.yaw };
  }
  if (target === "pitch" || target === "yaw") {
    gimbal = { ...(gimbal ?? { pitch: null, yaw: null, reverse_pitch: false, reverse_yaw: false, rate: 60, deadzone: 0.08 }), [target]: axis };
  }
  return { ...p, channels, ...(gimbal ? { gimbal } : {}) };
}

/** Pressed: a button past half, or an axis direction past half that way. */
export function inputOn(id: string, values: Record<string, number>): boolean {
  const base = id.replace(/[+-]$/, "");
  const v = values[base] ?? 0;
  return id.endsWith("+") ? v > 0.5 : id.endsWith("-") ? v < -0.5 : v > 0.5;
}

/** The channel shaping the core does (deadzone, expo, reverse), for the curve preview. */
export function shapeValue(v: number, expo: number, deadzone: number, reverse: boolean): number {
  let x = Math.max(-1, Math.min(1, v));
  const dz = Math.max(0, Math.min(0.5, deadzone));
  x = Math.abs(x) <= dz ? 0 : (Math.sign(x) * (Math.abs(x) - dz)) / (1 - dz);
  const e = Math.max(0, Math.min(1, expo));
  x = (1 - e) * x + e * x * x * x;
  return reverse ? -x : x;
}

/** Raw axis value to -1..1 with its calibration, as the core's `mix::normalize` does. */
export function normalizeAxis(raw: number, cal: AxisCal = { min: -1, center: 0, max: 1 }): number {
  const span = raw >= cal.center ? cal.max - cal.center : cal.center - cal.min;
  const v = span <= 1e-6 ? 0 : (raw - cal.center) / span;
  return Math.max(-1, Math.min(1, v));
}
