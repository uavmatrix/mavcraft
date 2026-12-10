// Action buttons: a gadget the user fills with their own command buttons (RTL,
// Land, a flight mode, a servo, an aux function...). Pure rules here; the
// gadget is components/ButtonPanel.tsx.
//
// Safety rules, in order:
// - What a button does comes from the core's profile for the vehicle on the
//   link (`VehicleProfile.commands` and `.modes`), never from a table of our
//   own. A button that has no meaning on this vehicle is off and says why.
// - Anything we can't be sure of (vehicle type unknown, output functions not
//   loaded yet) is off: we never guess.
// - Each action has a lowest confirmation the user can't go below (arming
//   always needs a slide); the user may ask for more.
// - Every send goes through `guard()` (lib/safety.ts), and availability is
//   checked again at the moment of sending.
import type { VehicleProfile } from "./core";
import { DANGER_MODES, SAFE_MODES, type Action as SafetyAction } from "./safety";
import { speedNow, validSpeed } from "./speed";
import { acceptsSetServo, auxAllowed, auxName, isFlightCritical, PWM_MAX, PWM_MIN, RELAY_COUNT, SERVO_COUNT } from "./outputs";

export type ButtonAction =
  | { type: "rtl" }
  | { type: "land" }
  | { type: "hold" }
  | { type: "mission" }
  | { type: "takeoff"; alt: number }
  /** Change speed to `speed` m/s (airspeed or ground speed, per vehicle). */
  | { type: "speed"; speed: number }
  | { type: "arm" }
  | { type: "disarm" }
  | { type: "mode"; mode: string }
  | { type: "servo"; channel: number; pwm: number }
  | { type: "relay"; instance: number; state: "on" | "off" | "toggle" }
  | { type: "aux"; fn: number; position: 0 | 1 | 2 }
  | { type: "camera" };

export type ActionType = ButtonAction["type"];

/** How a press is confirmed: at once, a second click within 3 s, or a slide. */
export type Confirm = "none" | "click" | "slide";
export const CONFIRMS: Confirm[] = ["none", "click", "slide"];
const RANK: Record<Confirm, number> = { none: 0, click: 1, slide: 2 };

export interface ActionButton {
  id: string;
  action: ButtonAction;
  /** Own label; empty uses the action's name. */
  label?: string;
  /** Icon name from ICONS; absent uses the action's own. */
  icon?: string;
  /** A COLORS token or a #rrggbb colour. */
  color?: string;
  /** Asked-for confirmation; never below the action's own minimum. */
  confirm?: Confirm;
  /**
   * Vehicle-specific actions (a mode, servo, relay or aux function) remember
   * the kind of vehicle they were set up on (`kindKey`). On another kind the
   * button is off until the user remaps it: the same mode name or output
   * number can mean something else there.
   */
  for?: string;
}

/** Actions whose meaning depends on the vehicle they were set up for. */
export const SPECIFIC: ReadonlySet<ActionType> = new Set(["mode", "servo", "relay", "aux"]);

/** "ardupilot/plane/vtol": firmware, class and QuadPlane, as a button remembers them. Null while unknown. */
export function kindKey(p: VehicleProfile | null): string | null {
  if (!p) return null;
  const { firmware, class: cls, vtol } = p.kind;
  if (cls === "plane" && vtol === "unknown") return null;
  return `${firmware}/${cls}${cls === "plane" && vtol === "yes" ? "/vtol" : ""}`;
}
const KIND_KEY = /^(ardupilot|px4|generic)\/(copter|plane|rover|boat|sub|other)(\/vtol)?$/;

/** Reasons the user fixes by remapping the button (the rest pass on their own: connect, wait, arm). */
const REMAP: ReadonlySet<string> = new Set(["unbound", "otherVehicle", "notOnVehicle", "modeMissing", "apOnly", "servoInUse", "auxMissing", "badAlt", "badSpeed", "badOutput"]);
export const needsRemap = (av: Avail) => !av.ok && REMAP.has(av.why);

/** The action menu, in groups. */
export const ACTION_GROUPS: { key: string; types: ActionType[] }[] = [
  { key: "flight", types: ["rtl", "land", "hold", "mission", "takeoff", "speed"] },
  { key: "arming", types: ["arm", "disarm"] },
  { key: "mode", types: ["mode"] },
  { key: "outputs", types: ["servo", "relay", "aux"] },
  { key: "payload", types: ["camera"] },
];
export const ACTION_TYPES: ActionType[] = ACTION_GROUPS.flatMap((g) => g.types);

/** Colour tokens (CSS custom properties) offered as swatches. */
export const COLORS: Record<string, string> = {
  primary: "var(--primary)",
  ok: "var(--ok)",
  info: "#3b9eff",
  violet: "#a274f5",
  warn: "var(--warn)",
  bad: "var(--bad)",
  slate: "var(--muted)",
};
const HEX = /^#[0-9a-f]{6}$/i;
export const isColor = (c: unknown): c is string => typeof c === "string" && (c in COLORS || HEX.test(c));
/** CSS colour for a stored colour; the action's own colour when none is set. */
export const cssColor = (c: string | undefined, a: ButtonAction) => (c && isColor(c) ? (COLORS[c] ?? c) : COLORS[DEFAULT_COLOR[a.type]]);

/** Icon names the picker offers (drawn by ButtonPanel). */
export const ICONS = [
  "home", "landing", "pause", "play", "takeoff", "power", "powerOff", "octagon",
  "navigation", "compass", "crosshair", "target", "flag", "mapPin", "route", "rotate",
  "camera", "video", "lightbulb", "zap", "toggle", "package", "anchor", "parachute",
  "bell", "siren", "shield", "lock", "wind", "fan", "circle", "star", "gauge",
] as const;
export type IconName = (typeof ICONS)[number];
export const isIcon = (v: unknown): v is IconName => (ICONS as readonly string[]).includes(v as string);

export const DEFAULT_ICON: Record<ActionType, IconName> = {
  rtl: "home",
  land: "landing",
  hold: "pause",
  mission: "play",
  takeoff: "takeoff",
  speed: "gauge",
  arm: "power",
  disarm: "powerOff",
  mode: "navigation",
  servo: "rotate",
  relay: "toggle",
  aux: "zap",
  camera: "camera",
};

const DEFAULT_COLOR: Record<ActionType, keyof typeof COLORS> = {
  rtl: "primary",
  land: "warn",
  hold: "info",
  mission: "ok",
  takeoff: "ok",
  speed: "info",
  arm: "bad",
  disarm: "bad",
  mode: "slate",
  servo: "violet",
  relay: "violet",
  aux: "violet",
  camera: "info",
};

/** A fresh action of a type, with sensible parameters. */
export function newAction(type: ActionType, takeoffAlt = 10): ButtonAction {
  switch (type) {
    case "takeoff":
      return { type, alt: takeoffAlt };
    case "speed":
      return { type, speed: 5 };
    case "mode":
      return { type, mode: "LOITER" };
    case "servo":
      return { type, channel: 9, pwm: 1900 };
    case "relay":
      return { type, instance: 0, state: "toggle" };
    case "aux":
      return { type, fn: 0, position: 2 };
    default:
      return { type } as ButtonAction;
  }
}

// ------------------------------------------------------------ vehicle context

/** What the rules need to know about the vehicle on the link. */
export interface ButtonCtx {
  seen: boolean;
  profile: VehicleProfile | null;
  armed: boolean;
  /** Airspeed and ground speed now, m/s (Change speed asks about a big jump). */
  speeds?: { airspeed: number; groundspeed: number } | null;
  /** SERVOn_FUNCTION of output `ch`, or undefined until parameters load. */
  servoFn: (ch: number) => number | undefined;
}

/** Aux functions that can stop motors, arm, cut sensors or bring a vehicle down. */
export const DANGER_AUX: ReadonlySet<number> = new Set([21, 22, 23, 31, 32, 64, 65, 81, 100, 101, 105, 106, 110, 153, 154, 165, 179]);

export type Avail = { ok: true } | { ok: false; why: string; vars?: Record<string, unknown> };
const no = (why: string, vars?: Record<string, unknown>): Avail => ({ ok: false, why, vars });
const OK: Avail = { ok: true };

/**
 * Whether the button can be pressed on this vehicle now; if not, the i18n key
 * (under gadget.btn.why) saying why. `bound` is the button's `for`.
 */
export function availability(a: ButtonAction, c: ButtonCtx, bound?: string): Avail {
  if (!c.seen) return no("noVehicle");
  // Disarm is the one command for every vehicle, even an unknown one.
  if (a.type === "disarm") return c.armed ? OK : no("notArmed");
  const p = c.profile;
  if (!p) return no("loading");
  if (!p.commands.supported) return no("unsupported");
  const cmd = p.commands;
  const ap = p.kind.firmware === "ardupilot";
  if (SPECIFIC.has(a.type)) {
    const now = kindKey(p);
    if (!now) return no("vtolUnknown");
    if (!bound) return no("unbound");
    if (bound !== now) return no("otherVehicle", { was: bound, now });
  }
  switch (a.type) {
    case "arm":
      return c.armed ? no("alreadyArmed") : OK;
    case "rtl":
      return cmd.rtl ? OK : no("notOnVehicle");
    case "land":
      // A plane whose parameters haven't loaded: the core doesn't know yet whether it lands vertically.
      if (p.kind.vtol === "unknown") return no("vtolUnknown");
      return cmd.land ? OK : no("notOnVehicle");
    case "hold":
      return cmd.hold ? OK : no("notOnVehicle");
    case "mission":
      return cmd.mission ? OK : no("notOnVehicle");
    case "takeoff":
      if (p.kind.vtol === "unknown") return no("vtolUnknown");
      if (!cmd.takeoff) return no("notOnVehicle");
      return a.alt > 0 && a.alt <= 1000 ? OK : no("badAlt");
    case "speed":
      if (!cmd.speed) return no("notOnVehicle");
      if (!validSpeed(a.speed)) return no("badSpeed");
      return c.armed ? OK : no("notArmed");
    case "mode":
      return p.modes.some((m) => m.name === a.mode) ? OK : no("modeMissing", { mode: a.mode });
    case "servo": {
      if (!ap) return no("apOnly");
      if (!(a.channel >= 1 && a.channel <= SERVO_COUNT) || !(a.pwm >= PWM_MIN && a.pwm <= PWM_MAX)) return no("badOutput");
      const fn = c.servoFn(a.channel);
      // Until SERVOn_FUNCTION is known we can't tell a gripper from a motor.
      if (fn === undefined) return no("servoUnknown", { n: a.channel });
      return acceptsSetServo(fn) ? OK : no("servoInUse", { n: a.channel });
    }
    case "relay":
      if (!ap) return no("apOnly");
      return a.instance >= 0 && a.instance < RELAY_COUNT ? OK : no("badOutput");
    case "aux":
      if (!cmd.aux_functions || !a.fn || !auxAllowed(p.kind.firmware, p.kind.class, a.fn)) return no("auxMissing", { name: auxName(a.fn) });
      return OK;
    case "camera":
      return OK;
  }
}

/** The lowest confirmation this action needs right now. */
export function minConfirm(a: ButtonAction, c: Pick<ButtonCtx, "armed" | "servoFn">): Confirm {
  switch (a.type) {
    case "arm":
    case "disarm":
      return "slide";
    case "takeoff":
    case "mission":
      return "click";
    case "mode":
      if (DANGER_MODES.has(a.mode)) return "slide";
      return c.armed && !SAFE_MODES.has(a.mode) ? "click" : "none";
    case "servo": {
      const fn = c.servoFn(a.channel);
      if (fn !== undefined && isFlightCritical(fn)) return "slide";
      return c.armed ? "click" : "none";
    }
    case "aux":
      if (DANGER_AUX.has(a.fn)) return "slide";
      return c.armed ? "click" : "none";
    case "relay":
      return c.armed ? "click" : "none";
    default:
      return "none";
  }
}

/** The lowest confirmation the action can ever need (for the editor). */
export function floorConfirm(a: ButtonAction): Confirm {
  return minConfirm(a, { armed: false, servoFn: () => undefined });
}

/** What the press will ask for: the user's choice, raised to the action's minimum. */
export function effectiveConfirm(b: Pick<ActionButton, "action" | "confirm">, c: Pick<ButtonCtx, "armed" | "servoFn">): Confirm {
  const min = minConfirm(b.action, c);
  const want = b.confirm && b.confirm in RANK ? b.confirm : "none";
  return RANK[want] >= RANK[min] ? want : min;
}

export const confirmAtLeast = (c: Confirm, min: Confirm) => RANK[c] >= RANK[min];

/** The safety rule this press falls under (lib/safety.ts asks when it must). */
export function safetyAction(a: ButtonAction, c: ButtonCtx, relayOn = 0): SafetyAction {
  switch (a.type) {
    case "arm":
    case "disarm":
    case "mission":
    case "rtl":
    case "land":
    case "hold":
      return { kind: a.type };
    case "takeoff":
      return { kind: "takeoff", alt: a.alt };
    case "speed":
      return { kind: "speed", to: a.speed, now: speedNow(c.profile?.commands.speed, c.speeds) };
    case "mode":
      return { kind: "mode", mode: a.mode };
    case "servo": {
      const fn = c.servoFn(a.channel);
      return { kind: "output", what: `SERVO${a.channel} ${a.pwm} µs`, critical: fn !== undefined && isFlightCritical(fn) };
    }
    case "relay":
      return { kind: "output", what: `RELAY${a.instance + 1} ${relayTarget(a, relayOn) ? "ON" : "OFF"}`, critical: false };
    case "aux":
      return { kind: "aux", name: auxName(a.fn), danger: DANGER_AUX.has(a.fn) };
    case "camera":
      return { kind: "camera" };
  }
}

/** Whether a relay button switches its relay on (a toggle flips the reported state). */
export function relayTarget(a: Extract<ButtonAction, { type: "relay" }>, relayOn: number): boolean {
  if (a.state === "toggle") return (relayOn & (1 << a.instance)) === 0;
  return a.state === "on";
}

/** Whether the button's effect is what the vehicle is doing now (lit buttons). */
export function isActive(a: ButtonAction, p: VehicleProfile | null, mode: string | undefined, armed: boolean, relayOn: number): boolean {
  if (!mode && a.type !== "relay") return false;
  switch (a.type) {
    case "mode":
      return mode === a.mode;
    case "rtl":
      return !!p?.commands.rtl && mode === p.commands.rtl;
    case "hold":
      return !!p?.commands.hold && mode === p.commands.hold;
    case "mission":
      return !!p?.commands.mission && mode === p.commands.mission;
    case "land":
      return p?.commands.land?.type === "mode" && mode === p.commands.land.mode;
    case "arm":
      return armed;
    case "relay":
      return a.state !== "off" && (relayOn & (1 << a.instance)) !== 0;
    default:
      return false;
  }
}

// ------------------------------------------------------------ stored data

/** A button from a file or old settings, or null when it can't be one. Unknown fields are dropped. */
export function cleanButton(x: unknown, id: string): ActionButton | null {
  if (!x || typeof x !== "object") return null;
  const b = x as Record<string, unknown>;
  const a = cleanAction(b.action);
  if (!a) return null;
  return {
    id: typeof b.id === "string" && b.id ? b.id : id,
    action: a,
    ...(typeof b.label === "string" && b.label.trim() ? { label: b.label.slice(0, 40) } : {}),
    ...(isIcon(b.icon) ? { icon: b.icon } : {}),
    ...(isColor(b.color) ? { color: b.color } : {}),
    ...(b.confirm === "click" || b.confirm === "slide" ? { confirm: b.confirm } : {}),
    ...(SPECIFIC.has(a.type) && typeof b.for === "string" && KIND_KEY.test(b.for) ? { for: b.for } : {}),
  };
}

const int = (v: unknown, lo: number, hi: number) => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : null);

function cleanAction(x: unknown): ButtonAction | null {
  if (!x || typeof x !== "object") return null;
  const a = x as Record<string, unknown>;
  switch (a.type) {
    case "rtl":
    case "land":
    case "hold":
    case "mission":
    case "arm":
    case "disarm":
    case "camera":
      return { type: a.type };
    case "takeoff":
      return typeof a.alt === "number" && a.alt > 0 && a.alt <= 1000 ? { type: "takeoff", alt: a.alt } : null;
    case "speed":
      return typeof a.speed === "number" && validSpeed(a.speed) ? { type: "speed", speed: a.speed } : null;
    case "mode":
      return typeof a.mode === "string" && /^[A-Z0-9_]{1,24}$/.test(a.mode) ? { type: "mode", mode: a.mode } : null;
    case "servo": {
      const ch = int(a.channel, 1, SERVO_COUNT);
      const pwm = int(a.pwm, PWM_MIN, PWM_MAX);
      return ch !== null && pwm !== null ? { type: "servo", channel: ch, pwm } : null;
    }
    case "relay": {
      const i = int(a.instance, 0, RELAY_COUNT - 1);
      return i !== null && (a.state === "on" || a.state === "off" || a.state === "toggle") ? { type: "relay", instance: i, state: a.state } : null;
    }
    case "aux": {
      const fn = int(a.fn, 0, 1000);
      const pos = int(a.position, 0, 2) as 0 | 1 | 2 | null;
      return fn !== null && pos !== null ? { type: "aux", fn, position: pos } : null;
    }
    default:
      return null;
  }
}

export const newButtonId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** The panel a new "Control panel" gadget starts with. */
export function starterButtons(): ActionButton[] {
  return (["rtl", "land", "hold", "mission", "arm", "disarm"] as ActionType[]).map((type, i) => ({ id: `${newButtonId()}${i}`, action: newAction(type) }));
}

/** Grid size for `n` buttons in `cols` columns (auto: up to 3 wide). */
export function gridOf(n: number, cols?: number): { cols: number; rows: number } {
  const c = Math.max(1, Math.min(8, cols ?? Math.min(3, Math.max(1, n))));
  return { cols: c, rows: Math.max(1, Math.ceil(n / c)) };
}

/** A panel's size that fits its buttons comfortably. */
export function panelSize(n: number, cols?: number, title = false): { w: number; h: number } {
  const g = gridOf(n, cols);
  return { w: 16 + g.cols * 112 + (g.cols - 1) * 6, h: 16 + (title ? 18 : 0) + g.rows * 46 + (g.rows - 1) * 6 };
}
